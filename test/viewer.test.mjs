import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { toTimeline, timeScale } from '../dist/browser-model.js';
import { simulateDelays } from '../dist/delay.js';
import { parseCase } from '../dist/input.js';
import { solve } from '../dist/solve.js';
import { createViewerServer } from '../dist/viewer-server.js';

function fixture(path) {
  return JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
}

test('viewer serves the offline workspace and its assets without accepting uploads', async t => {
  const server = createViewerServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  const html = await page.text();
  assert.match(html, /配送時間軸/);
  assert.match(html, /\/modules\/browser\.js/);
  const assets = await Promise.all(['/styles.css', '/modules/browser.js', '/modules/browser-model.js', '/demo.json']
    .map(path => fetch(base + path)));
  for (const response of assets) {
    assert.equal(response.status, 200);
    assert.ok((await response.text()).length > 0);
  }
  assert.equal((await fetch(base + '/modules/cli.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e%2fpackage.json')).status, 404);
  assert.equal((await fetch(base + '/demo.json', { method: 'POST', body: '{}' })).status, 405);
  const head = await fetch(base + '/styles.css', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('comparison scales cover the original plan and delayed routes on the same axis', () => {
  const { problem, settings } = parseCase(fixture('examples/logistics-case.json'));
  const baseline = solve(problem, settings);
  const delayed = simulateDelays(problem, baseline, fixture('examples/dispatch-delays.json')).scenarios[1];
  const initial = toTimeline(problem, baseline, '基準');
  const revised = toTimeline(problem, baseline, delayed.name, delayed);
  assert.equal(revised.routes[0].returnLate, 120);
  assert.equal(revised.routes[0].stops[0].lateSeconds, 300);
  assert.equal(initial.routes[0].stops[0].lateSeconds, undefined);
  assert.deepEqual(timeScale([initial, revised]), {
    start: initial.routes[0].departure, end: revised.routes[0].returnTime,
  });
  assert.deepEqual(timeScale([]), { start: 0, end: 1 });
});
