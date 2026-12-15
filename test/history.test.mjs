import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDelivery, recordDigest } from '../dist/browser-dispatch.js';
import { inspectHistory } from '../dist/history.js';
import { parseCase } from '../dist/input.js';
import { recordReview, recordVersion } from '../dist/records.js';
import { solve } from '../dist/solve.js';

const source = JSON.parse(readFileSync('cases/small.json', 'utf8'));
const { problem } = parseCase(source);
const greedy = solve(problem, { algorithm: 'greedy' });
const exact = solve(problem, { algorithm: 'exact' });
const date = '2026-12-11T09:00:00.000Z';
const childDate = '2026-12-11T10:00:00.000Z';
const root = recordVersion(source, greedy, { createdAt: date });
const left = recordVersion(source, exact, { createdAt: childDate }, root);
const right = recordVersion(source, greedy, { createdAt: childDate }, root);
const approval = recordReview(left, { reviewedAt: childDate, reviewer: 'dispatch-demo', decision: 'approved' });

function file(name, content) {
  const bytes = content instanceof Uint8Array ? content : new TextEncoder().encode(JSON.stringify(content));
  return { name, size: bytes.length, read: async () => bytes };
}

test('history links versions and approvals, recomputes changed stops and reports forks', async () => {
  // The ZIP and the root JSON have the same version and are deduplicated by content.
  const archive = await buildDelivery(source, greedy, undefined, date);
  const { report, versions } = await inspectHistory([
    file('approval.json', approval), file('right.json', right), file('left.json', left),
    file(archive.filename, archive.data), file('root-copy.json', root),
  ]);
  assert.equal(report.versions[0].id, root.id);
  assert.deepEqual(report.forks, [{
    parentId: root.id, parentAvailable: true,
    childIds: [left.id, right.id].sort((a, b) => a.localeCompare(b)),
  }]);
  const changed = report.versions.find(version => version.id === left.id);
  assert.equal(changed.parentStatus, 'linked');
  assert.equal(changed.recordedDiffMatches, true);
  assert.equal(changed.changes.totalsDelta.travelSeconds, -18);
  assert.equal(report.reviews[0].status, 'linked');
  assert.equal(report.reviews[0].versionId, left.id);
  assert.equal(report.duplicates[0].id, root.id);
  assert.deepEqual(report.invalid, []);
  assert.deepEqual(versions.get(root.id).data.plan.routes, greedy.routes);
});

test('history keeps valid sources when parents, review targets or files are missing', async () => {
  const { report } = await inspectHistory([
    file('right.json', right), file('approval.json', approval), file('broken.json', Uint8Array.of(0)),
  ]);
  assert.equal(report.versions[0].parentStatus, 'missing');
  assert.equal(report.versions[0].changes, null);
  assert.equal(report.reviews[0].status, 'missing_version');
  assert.equal(report.invalid[0].source, 'broken.json');

  const { report: missing } = await inspectHistory([file('right.json', right), file('left.json', left)]);
  assert.equal(missing.forks[0].parentAvailable, false);
  assert.equal(missing.versions.filter(version => version.parentStatus === 'missing').length, 2);
});

test('history separates content integrity from invalid parent or review relationships', async () => {
  const altered = { ...left.body, diff: { fabricated: true } };
  const version = { id: await recordDigest(altered), body: altered };
  const invalidDate = { ...approval.body, reviewedAt: date };
  const previousReview = { id: await recordDigest(invalidDate), body: invalidDate };
  const { report } = await inspectHistory([
    file('root.json', root), file('left.json', left), file('altered.json', version), file('early.json', previousReview),
  ]);
  assert.equal(report.versions.find(item => item.id === version.id).recordedDiffMatches, false);
  assert.equal(report.reviews[0].status, 'before_version');
});

test('history CLI reports file errors without discarding good inputs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'route-history-test-'));
  try {
    const rootFile = join(directory, 'root.json');
    const leftFile = join(directory, 'left.json');
    writeFileSync(rootFile, JSON.stringify(root));
    writeFileSync(leftFile, JSON.stringify(left));
    const call = (...files) => spawnSync(process.execPath, ['dist/cli.js', 'history', ...files], { encoding: 'utf8' });
    const success = call(leftFile, rootFile);
    assert.equal(success.status, 0, success.stderr);
    assert.equal(JSON.parse(success.stdout).versions[1].parentStatus, 'linked');
    const result = call(rootFile, join(directory, 'missing.json'));
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).versions.length, 1);
    assert.equal(JSON.parse(result.stdout).invalid.length, 1);
  } finally {
    rmSync(directory, { recursive: true });
  }
});
