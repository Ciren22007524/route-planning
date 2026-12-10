import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { reviewActuals } from '../dist/actuals.js';
import { readVersion } from '../dist/records.js';

const record = JSON.parse(readFileSync('examples/actual-version.json', 'utf8'));
const version = readVersion(record);
const sample = readFileSync('examples/delivery-actuals.csv', 'utf8');
const [header] = sample.split('\n');
function csv(rows) {
  return [header, ...rows.map(row => row.map(value => {
    const text = String(value ?? '');
    return /[,"\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  }).join(','))].join('\r\n');
}
function row(type, vehicleId, fields = [], runId = 'test') {
  const values = [version.id, runId, type, vehicleId, ...fields];
  while (values.length < 12) values.push('');
  return values;
}

test('actuals CLI separates delay from window lateness and finds repeatedly slow directed legs', () => {
  const done = spawnSync(process.execPath, ['dist/cli.js', 'actuals', 'examples/actual-version.json', '-'], {
    encoding: 'utf8', input: sample,
  });
  assert.equal(done.status, 0, done.stderr);
  const report = JSON.parse(done.stdout);
  const [morning, afternoon] = report.runs;
  assert.equal(report.versionId, version.id);
  assert.equal(morning.stops[0].arrivalDeltaSeconds, 240);
  assert.equal(morning.stops[0].windowLateSeconds, 60);
  assert.equal(morning.stops[0].serviceDeltaSeconds, 90);
  assert.equal(morning.routes[0].returnLateSeconds, 0);
  assert.equal(afternoon.routes[0].returnLateSeconds, 100);
  assert.deepEqual(report.repeatedSlowLegs.map(leg => [leg.fromNodeId, leg.toNodeId, leg.maxExtraSeconds, leg.slowerRuns]), [
    ['depot', 'stop-a', 160, ['morning', 'afternoon']],
    ['stop-a', 'stop-b', 120, ['morning', 'afternoon']],
  ]);
});

test('actuals preserves missing observations and ignores unmatched legs after a vehicle or route change', () => {
  const report = reviewActuals(version, csv([
    row('route', 'van-01', ['', '', '', '', '', 720, 2520, 2]),
    row('stop', 'unplanned-van', ['', 'stop-a', 1, 1220, 1220, 1400]),
    row('stop', 'van-01', ['unrecognized, "quoted"', '', 1, 1100, 1100, 1200]),
    row('stop', 'van-01', ['', 'stop-b', 2, 1740]),
  ]));
  const run = report.runs[0];
  assert.equal(run.totals.vehicleChanges, 1);
  assert.equal(run.stops[1].serviceDeltaSeconds, null);
  assert.equal(run.stops[1].windowLateSeconds, null);
  assert.deepEqual(run.legs, []);
  assert.deepEqual(run.unmatched.map(item => item.shipmentId), ['unrecognized, "quoted"']);

  const partial = reviewActuals(version, csv([row('route', 'van-01', ['', '', '', '', '', 720])])).runs[0];
  assert.equal(partial.totals.missingStops, 2);
  assert.equal(partial.totals.missingReturns, 1);
  assert.equal(partial.totals.lateReturns, 0);
  assert.equal(partial.routes[0].actualReturn, null);
});

test('actuals rejects mismatched versions, duplicates, and invalid event chronology', () => {
  const stop = row('stop', 'van-01', ['shipment-demo-012', '', 1, 1220, 1220, 1400]);
  assert.throws(() => reviewActuals(version, csv([stop, stop])), /第 3 行.*重複/);
  assert.throws(() => reviewActuals(version, csv([[...stop.slice(0, 10), 2100, '']])), /含有車輛路線欄位/);
  const earlierReturn = row('route', 'van-01', ['', '', '', '', '', 720, 1350, 1]);
  assert.throws(() => reviewActuals(version, csv([stop, earlierReturn])), /返倉早於/);
  const badVersion = [...stop];
  badVersion[0] = 'mismatched';
  assert.throws(() => reviewActuals(version, csv([badVersion])), /version_id.*不符/);
  assert.throws(() => reviewActuals(version, header + '\n"unterminated'), /缺少結尾引號/);
  assert.equal(reviewActuals(version, '\uFEFF' + csv([stop])).runs.length, 1);
});

test('actuals does not infer depot or return legs from unconfirmed visit positions', () => {
  const report = reviewActuals(version, csv([
    row('route', 'van-01', ['', '', '', '', '', 720, 2600]),
    row('stop', 'van-01', ['shipment-demo-012', '', 2, 1200, 1200, 1380]),
    row('stop', 'van-01', ['shipment-demo-043', '', 4, 1740, 1740, 1860]),
  ]));
  assert.deepEqual(report.runs[0].legs, []);
});
