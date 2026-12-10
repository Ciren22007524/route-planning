import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { toTimeline, timeScale } from '../dist/browser-model.js';
import { simulateDelays } from '../dist/delay.js';
import { parseCase } from '../dist/input.js';
import { solve } from '../dist/solve.js';
import { createViewerServer } from '../dist/viewer-server.js';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { buildDelivery, deliveryLimitBytes, openDelivery, openVersion, quickDelay } from '../dist/browser-dispatch.js';
import { exportCsv } from '../dist/csv.js';
import { prepareDiagnosis } from '../dist/diagnose.js';
import { recordVersion, verifyRecords } from '../dist/records.js';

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
  const assets = await Promise.all(['/styles.css', '/modules/browser.js', '/modules/browser-model.js', '/modules/browser-dispatch.js', '/node_modules/fflate/esm/browser.js', '/demo.json']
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

test('viewer delivery ZIP contains the selected plan CSVs and a CLI-compatible version record', async () => {
  const input = fixture('examples/eligible-case.json');
  const { problem, settings } = parseCase(input);
  const plan = solve(problem, settings);
  const locks = [{ vehicleId: 'chilled', stopIds: ['cold'] }];
  const createdAt = '2026-12-10T09:00:00.000Z';
  const archive = await buildDelivery(input, plan, locks, createdAt);
  const files = unzipSync(archive.data);
  assert.deepEqual(Object.keys(files).sort(), ['assigned.csv', 'unassigned.csv', 'version.json']);
  assert.equal(strFromU8(files['assigned.csv']), exportCsv(problem, plan, 'assigned'));
  assert.equal(strFromU8(files['unassigned.csv']), exportCsv(problem, plan, 'unassigned'));
  const version = JSON.parse(strFromU8(files['version.json']));
  assert.equal(version.id, recordVersion(input, plan, { createdAt, locks }).id);
  assert.equal(verifyRecords(version).preflightStatus, 'review');
  assert.equal(archive.filename, 'dispatch-' + version.id.slice(0, 12) + '.zip');
  await assert.rejects(buildDelivery(input, plan, [{ vehicleId: 'standard', stopIds: ['cold'] }], createdAt), /violates required lock/);
});

test('delivery from a scenario includes the revised case and all scenario vehicles', async () => {
  const input = fixture('cases/large.json');
  const { scenarios, settings } = prepareDiagnosis({ ...input, scenarios: [
    { name: 'Add van', type: 'add_vehicle', vehicle: { id: 'extra', capacityGrams: 8000, earliestDeparture: 0, latestReturn: 6000 } },
  ] });
  const selected = scenarios[0];
  const plan = solve(selected.problem, settings);
  const result = await buildDelivery(selected.caseValue, plan, undefined, '2026-12-10T09:00:00.000Z');
  const version = JSON.parse(strFromU8(unzipSync(result.data)['version.json']));
  assert.equal(verifyRecords(version).valid, true);
  assert.ok(version.body.case.vehicles.some(vehicle => vehicle.id === 'extra'));
  assert.ok(version.body.plan.routes.some(route => route.vehicleId === 'extra'));
});

test('quick delay converts minutes to the existing scenario events', () => {
  const { problem, settings } = parseCase(fixture('examples/logistics-case.json'));
  const baseline = solve(problem, settings);
  const quick = quickDelay(problem, baseline, 'service_overrun', 'stop-b', 10);
  const existing = simulateDelays(problem, baseline, fixture('examples/dispatch-delays.json')).scenarios[0];
  assert.deepEqual(quick.events, existing.events);
  assert.deepEqual(quick.routes, existing.routes);
  assert.throws(() => quickDelay(problem, baseline, 'departure_delay', 'van-01', 1.5), /延誤分鐘/);
});

test('opening a delivery restores the exact plan, case and lock assignments', async () => {
  const input = fixture('examples/eligible-case.json');
  const { problem, settings } = parseCase(input);
  const plan = solve(problem, settings);
  const locks = [{ vehicleId: 'chilled', stopIds: ['cold'] }];
  const archive = await buildDelivery(input, plan, locks, '2026-12-10T09:00:00.000Z');
  const opened = await openDelivery(archive.data);
  assert.equal(opened.id, archive.id);
  assert.equal(opened.preflightStatus, 'review');
  assert.deepEqual(opened.caseValue, input);
  assert.deepEqual(opened.locks, locks);
  assert.deepEqual(opened.plan, JSON.parse(JSON.stringify(plan)));
  const record = recordVersion(input, plan, { createdAt: '2026-12-10T09:00:00.000Z', locks });
  assert.equal((await openVersion(record)).id, archive.id);
});

test('opening a delivery rejects altered contents, malformed containers, and size violations', async () => {
  const input = fixture('examples/eligible-case.json');
  const { problem, settings } = parseCase(input);
  const plan = solve(problem, settings);
  const archive = await buildDelivery(input, plan, undefined, '2026-12-10T09:00:00.000Z');
  const files = unzipSync(archive.data);
  const modified = JSON.parse(strFromU8(files['version.json']));
  modified.body.createdAt = '2026-12-10T10:00:00.000Z';
  await assert.rejects(openDelivery(zipSync({ ...files, 'version.json': strToU8(JSON.stringify(modified)) })), /版本 ID 不符/);
  await assert.rejects(openDelivery(zipSync({ ...files, 'assigned.csv': strToU8('edited') })), /assigned.csv.*計畫不符/);
  await assert.rejects(openDelivery(zipSync({ ...files, 'unassigned.csv': strToU8('edited') })), /unassigned.csv.*計畫不符/);
  await assert.rejects(openDelivery(zipSync({ 'version.json': files['version.json'] })), /缺少/);
  await assert.rejects(openDelivery(zipSync({ ...files, 'extra.txt': strToU8('extra') })), /多餘或重複/);
  await assert.rejects(openDelivery(Uint8Array.of(0, 1, 2)), /無法讀取/);
  await assert.rejects(openDelivery(new Uint8Array(deliveryLimitBytes + 1)), /32 MiB/);
});
