import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { reviewActuals } from '../dist/actuals.js';
import { calibrate } from '../dist/calibrate.js';
import { parseCase } from '../dist/input.js';
import { recordVersion, readVersion } from '../dist/records.js';
import { solve } from '../dist/solve.js';
import { validatePlan } from '../dist/validate.js';

const fixture = path => readFileSync(new URL('../examples/' + path, import.meta.url), 'utf8');
const source = readVersion(JSON.parse(fixture('actual-version.json')));
const csv = fixture('delivery-actuals.csv');
const header = csv.split('\n')[0];

test('calibration CLI produces sample-based estimates, a valid candidate, and before-and-after return and slack', () => {
  const done = spawnSync(process.execPath, ['dist/cli.js', 'calibrate', 'examples/actual-version.json', '-'], {
    encoding: 'utf8', input: csv,
  });
  assert.equal(done.status, 0, done.stderr);
  const report = JSON.parse(done.stdout);
  const { problem } = parseCase(report.candidate.case);
  assert.deepEqual(report.calibration, { minSamples: 2, percentile: 75, allowDecrease: false });
  assert.deepEqual(report.travel[0], {
    fromNodeId: 'depot', toNodeId: 'stop-a', samples: 2, originalSeconds: 480,
    observedSeconds: 640, candidateSeconds: 640, status: 'applied',
  });
  assert.deepEqual(report.service.map(stop => stop.candidateSeconds), [270, 120]);
  assert.equal(report.baseline.summary.returns[0].returnTime, 2520);
  assert.equal(report.candidate.summary.returns[0].returnTime, 2820);
  assert.equal(report.candidate.summary.servedRate, 1);
  assert.deepEqual(report.candidate.summary.zeroDownstreamSlackStops, []);
  assert.deepEqual(validatePlan(problem, report.candidate.plan), { valid: true, issues: [] });
});

function tightVersion(locks = []) {
  const input = {
    depot: { id: 'D' },
    vehicles: [{ id: 'V', capacityGrams: 10, earliestDeparture: 0, latestReturn: 50 }],
    stops: [{ id: 'S', shipmentId: 's-1', weightGrams: 1, windowStart: 0, windowEnd: 45, serviceSeconds: 5 }],
    matrix: { nodeIds: ['D', 'S'], seconds: [[0, 10], [10, 0]] },
    settings: { algorithm: 'exact' },
  };
  const { problem, settings } = parseCase(input);
  return readVersion(recordVersion(input, solve(problem, settings), { createdAt: '2026-12-10T09:00:00.000Z', locks }));
}

function timedRun(version, arrival, departure, returned, vehicleId = 'V') {
  return reviewActuals(version, [
    header,
    [version.id, 'one', 'route', vehicleId, '', '', '', '', '', 0, returned, 1].join(','),
    [version.id, 'one', 'stop', vehicleId, 's-1', '', 1, arrival, arrival, departure, '', ''].join(','),
  ].join('\n'));
}

test('calibration keeps unsupported changes out and only decreases estimates by explicit choice', () => {
  const version = tightVersion();
  const actuals = timedRun(version, 7, 10, 17);
  const insufficient = calibrate(version, actuals);
  assert.ok(insufficient.travel.every(leg => leg.status === 'insufficient_samples'));
  const conservative = calibrate(version, actuals, { minSamples: 1 });
  assert.equal(conservative.service[0].status, 'decrease_disabled');
  assert.equal(conservative.service[0].candidateSeconds, 5);
  const optedIn = calibrate(version, actuals, { minSamples: 1, allowDecrease: true });
  assert.equal(optedIn.service[0].candidateSeconds, 3);
  assert.deepEqual(optedIn.travel.map(leg => leg.candidateSeconds), [7, 7]);
  assert.equal(optedIn.candidate.summary.returns[0].returnTime, 17);
  assert.deepEqual(version.problem.travel, [[0, 10], [10, 0]]);
  const changedVehicle = calibrate(version, timedRun(version, 7, 10, 17, 'other'), { minSamples: 1 });
  assert.deepEqual(changedVehicle.travel, []);
  assert.deepEqual(changedVehicle.service, []);
});

test('calibration reports reduced coverage and preserves hard lock infeasibility', () => {
  const unlocked = tightVersion();
  const proposed = calibrate(unlocked, timedRun(unlocked, 40, 50, 90), { minSamples: 1 });
  assert.equal(proposed.baseline.summary.servedRate, 1);
  assert.equal(proposed.candidate.summary.servedRate, 0);
  assert.ok(proposed.diff.changes.some(change => change.stopId === 'S' && change.fields.includes('unassigned')));

  const locked = tightVersion([{ vehicleId: 'V', stopIds: ['S'] }]);
  const blocked = calibrate(locked, timedRun(locked, 40, 50, 90), { minSamples: 1 });
  assert.equal(blocked.baseline.summary.servedOrders, 1);
  assert.equal(blocked.candidate.status, 'lock_conflict');
  assert.equal(blocked.candidate.plan, null);
  assert.deepEqual(blocked.locks.map(group => group.stopIds), [['S']]);
  assert.throws(() => calibrate(locked, reviewActuals(source, csv)), /版本不符/);
});
