import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseCase } from '../dist/input.js';
import { solve } from '../dist/solve.js';
import { exportCsv } from '../dist/csv.js';
import { validatePlan } from '../dist/validate.js';
import { diffPlans } from '../dist/diff.js';
import { replan } from '../dist/replan.js';
import { revise } from '../dist/revise.js';
import { reportSlack } from '../dist/slack.js';
import { preflight } from '../dist/preflight.js';
import { simulateDelays } from '../dist/delay.js';
import { recordVersion, recordReview, verifyRecords } from '../dist/records.js';

const small = JSON.parse(readFileSync(new URL('../cases/small.json', import.meta.url), 'utf8'));
const large = JSON.parse(readFileSync(new URL('../cases/large.json', import.meta.url), 'utf8'));

function run(command, input) {
  return spawnSync(process.execPath, ['dist/cli.js', command, '-'], { input: JSON.stringify(input), encoding: 'utf8' });
}

function fixture(stops, seconds, vehicleOverrides = {}) {
  return {
    depot: { id: 'D' },
    vehicles: [{ id: 'V', capacityGrams: 1000, earliestDeparture: 0, latestReturn: 30, ...vehicleOverrides }],
    stops: stops.map((stop, i) => ({
      id: String(i + 1), weightGrams: 500, windowStart: 0, windowEnd: 20, serviceSeconds: 2, ...stop,
    })),
    matrix: { nodeIds: ['D', ...stops.map((_, i) => String(i + 1))], seconds },
    settings: { algorithm: 'greedy' },
  };
}

function plan(input, settings = input.settings) {
  const parsed = parseCase({ ...input, settings });
  return solve(parsed.problem, parsed.settings);
}

function checkRoutes(input, result) {
  const expected = input.stops.map(stop => stop.id).sort();
  const seen = result.unassigned.map(stop => stop.stopId);
  const totals = { servedOrders: 0, travelSeconds: 0, waitingSeconds: 0, serviceSeconds: 0, vehiclesUsed: 0 };
  const travel = (from, to) => input.matrix.seconds[input.matrix.nodeIds.indexOf(from)][input.matrix.nodeIds.indexOf(to)];
  assert.deepEqual(result.routes.map(route => route.vehicleId), input.vehicles.map(vehicle => vehicle.id));
  for (const route of result.routes) {
    const vehicle = input.vehicles.find(item => item.id === route.vehicleId);
    const depot = input.depot.id;
    let previousNode = depot;
    let time = route.departure;
    let load = 0;
    let driving = 0;
    let waiting = 0;
    let service = 0;
    if (route.stops.length) {
      assert.equal(time, vehicle.earliestDeparture);
      totals.vehiclesUsed++;
      for (const visit of route.stops) {
        const stop = input.stops.find(item => item.id === visit.stopId);
        seen.push(stop.id);
        assert.equal(visit.shipmentId, stop.shipmentId);
        load += stop.weightGrams;
        const leg = travel(previousNode, stop.id);
        driving += leg;
        assert.equal(visit.arrival, time + leg);
        assert.equal(visit.serviceStart, Math.max(stop.windowStart, visit.arrival));
        assert.ok(visit.serviceStart <= stop.windowEnd);
        assert.equal(visit.departure, visit.serviceStart + stop.serviceSeconds);
        assert.equal(visit.waitingSeconds, visit.serviceStart - visit.arrival);
        waiting += visit.waitingSeconds;
        service += stop.serviceSeconds;
        time = visit.departure;
        previousNode = stop.id;
      }
      const home = travel(previousNode, depot);
      driving += home;
      assert.equal(route.returnTime, time + home);
      assert.ok(route.returnTime <= vehicle.latestReturn);
    } else {
      assert.equal(route.departure, null);
      assert.equal(route.returnTime, null);
    }
    assert.equal(route.loadGrams, load);
    assert.ok(load <= vehicle.capacityGrams);
    assert.equal(route.travelSeconds, driving);
    assert.equal(route.waitingSeconds, waiting);
    assert.equal(route.serviceSeconds, service);
    totals.servedOrders += route.stops.length;
    totals.travelSeconds += driving;
    totals.waitingSeconds += waiting;
    totals.serviceSeconds += service;
  }
  assert.deepEqual(seen.sort(), expected);
  assert.equal(result.totals.unassignedOrders, result.unassigned.length);
  for (const [key, value] of Object.entries(totals)) assert.equal(result.totals[key], value);
  assert.ok(result.totals.solveMilliseconds >= 0);
}

test('CLI reads a case and produces JSON with exact capacity, waiting, and directed legs', () => {
  const input = fixture([{ windowStart: 8, windowEnd: 8 }, {}], [[0, 3, 10], [7, 0, 4], [6, 11, 0]]);
  // Supply matrix rows and columns in an order different from the stop list.
  input.matrix = { nodeIds: ['2', 'D', '1'], seconds: [[0, 6, 11], [10, 0, 3], [4, 7, 0]] };
  const done = run('solve', input);
  assert.equal(done.status, 0, done.stderr);
  const result = JSON.parse(done.stdout);
  checkRoutes(input, result);
  assert.equal(result.routes[0].loadGrams, 1000);
  assert.equal(result.routes[0].returnTime, 22);
  assert.equal(result.totals.waitingSeconds, 5);
  assert.equal(result.totals.travelSeconds, 13);
});

test('unassigned reasons prove unreachable windows, late returns, and overweight stops', () => {
  const input = fixture([{ windowEnd: 1 }, {}, { weightGrams: 1001 }],
    [[0, 5, 5, 5], [15, 0, 10, 10], [15, 10, 0, 10], [15, 10, 10, 0]], { latestReturn: 20 });
  const result = plan(input);
  checkRoutes(input, result);
  assert.deepEqual(result.unassigned.map(stop => stop.reason),
    ['time_window_unreachable', 'shift_return_unreachable', 'exceeds_vehicle_capacity']);
});

test('exact allows a later stop to supply a faster return on a non-metric matrix', () => {
  const input = fixture([{}, {}], [[0, 1, 50], [50, 0, 1], [1, 50, 0]], { latestReturn: 7 });
  const baseline = plan(input);
  assert.equal(baseline.totals.servedOrders, 0);
  assert.deepEqual(baseline.unassigned.map(stop => stop.message), ['未排入目前方案', '未排入目前方案']);
  const optimum = plan(input, { algorithm: 'exact' });
  checkRoutes(input, optimum);
  assert.equal(optimum.totals.servedOrders, 2);
  assert.equal(optimum.totals.travelSeconds, 3);
  input.comparison = [input.settings, { algorithm: 'exact' }];
  const done = run('benchmark', input);
  assert.equal(done.status, 0, done.stderr);
  const comparison = JSON.parse(done.stdout);
  assert.equal(comparison.runs[0].unassignedGap, 2);
  assert.equal(comparison.runs[0].travelGapSeconds, null);
});

test('exact can distinguish an impossible stop from a feasible stop left out by contention', () => {
  const input = fixture([{}, {}], [[0, 1, 1], [1, 0, 1], [1, 1, 0]], { capacityGrams: 500 });
  assert.equal(plan(input, { algorithm: 'exact' }).unassigned[0].reason, 'not_in_current_plan');
  input.stops[0].windowEnd = 0;
  input.matrix.seconds[0][1] = 50;
  input.matrix.seconds[0][2] = 0;
  input.matrix.seconds[2][1] = 0;
  assert.equal(plan(input, { algorithm: 'exact' }).unassigned[0].reason, 'proven_infeasible');
});

test('empty routes and empty fleet have zero travel', () => {
  const input = fixture([{}], [[99, 1], [1, 0]]);
  input.vehicles = [];
  const result = plan(input, { algorithm: 'exact' });
  checkRoutes(input, result);
  assert.equal(result.unassigned[0].reason, 'no_vehicle');
  input.stops = [];
  input.matrix = { nodeIds: ['D'], seconds: [[99]] };
  input.vehicles = fixture([], [[99]]).vehicles;
  checkRoutes(input, plan(input));
  assert.equal(plan(input).totals.travelSeconds, 0);
});

test('small benchmark reaches the known optimum and improves on greedy', () => {
  const done = run('benchmark', small);
  assert.equal(done.status, 0, done.stderr);
  const result = JSON.parse(done.stdout);
  assert.equal(result.optimum.servedOrders, 6);
  assert.equal(result.optimum.travelSeconds, 102);
  assert.deepEqual(result.runs.map(row => row.travelGapSeconds), [18, 0, 0, 0, 0]);
  assert.deepEqual(result.runs.map(row => row.unassignedGap), [0, 0, 0, 0, 0]);
});

test('every solver returns feasible and repeatable plans with fixed budgets', () => {
  const withoutTime = result => {
    const { solveMilliseconds, ...totals } = result.totals;
    return { ...result, totals };
  };
  for (const input of [small, large]) {
    for (const settings of input.comparison) {
      const result = plan(input, settings);
      checkRoutes(input, result);
      assert.deepEqual(withoutTime(result), withoutTime(plan(input, settings)));
    }
  }
  const done = run('benchmark', large);
  assert.equal(done.status, 0, done.stderr);
  const comparison = JSON.parse(done.stdout);
  assert.equal(comparison.optimum, null);
  assert.ok(comparison.runs.every(row => row.unassignedGap === null && row.travelGapSeconds === null));
});

test('CLI identifies invalid fields and leaves stdout empty', () => {
  const examples = [
    [input => { input.stops[1].id = input.stops[0].id; }, '$.stops[1].id'],
    [input => { input.vehicles[1].id = input.vehicles[0].id; }, '$.vehicles[1].id'],
    [input => { input.stops[1].shipmentId = input.stops[0].shipmentId; }, '$.stops[1].shipmentId'],
    [input => { input.matrix.nodeIds.pop(); }, '$.matrix.nodeIds'],
    [input => { input.matrix.seconds[0].pop(); }, '$.matrix.seconds[0]'],
    [input => { input.matrix.seconds[0][1] = -1; }, '$.matrix.seconds[0][1]'],
    [input => { delete input.stops[0].weightGrams; }, '$.stops[0].weightGrams'],
    [input => { input.stops[0].windowStart = 500; }, '$.stops[0].windowEnd'],
    [input => { input.vehicles[0].latestReturn = -1; }, '$.vehicles[0].latestReturn'],
    [input => { input.settings = { algorithm: 'annealing', iterations: 8 }; }, '$.settings.seed'],
  ];
  for (const [mutate, path] of examples) {
    const input = structuredClone(small);
    mutate(input);
    const done = run('solve', input);
    assert.equal(done.status, 2, done.stderr);
    assert.equal(done.stdout, '');
    assert.ok(done.stderr.startsWith(path + ':'), done.stderr);
  }
  const oversized = run('solve', { ...large, settings: { algorithm: 'exact' } });
  assert.equal(oversized.status, 2);
  assert.match(oversized.stderr, /at most 9 stops and 8 vehicles/);
});

test('bounded ejection repair admits the remaining stop in the large annealing case', () => {
  const settings = large.comparison.find(row => row.algorithm === 'annealing' && row.ejectionBudget);
  const baseline = plan(large, { ...settings, ejectionBudget: 0 });
  const repaired = plan(large, settings);
  checkRoutes(large, repaired);
  assert.equal(baseline.totals.servedOrders, 23);
  assert.deepEqual(baseline.solver.ejection, { proposalsTested: 0, ordersAdded: 0 });
  assert.equal(repaired.totals.servedOrders, 24);
  assert.equal(repaired.solver.ejection.ordersAdded, 1);
  assert.ok(repaired.solver.ejection.proposalsTested <= settings.ejectionBudget);
  assert.ok(repaired.totals.travelSeconds > baseline.totals.travelSeconds);
});

function validate(inputFile, result) {
  return spawnSync(process.execPath, ['dist/cli.js', 'validate', inputFile, '-'], {
    input: JSON.stringify(result), encoding: 'utf8',
  });
}

test('validate accepts real plans and reports independent errors for tampered plans', () => {
  const result = plan(small);
  const good = validate('cases/small.json', result);
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout), { valid: true, issues: [] });
  const [first, second] = result.routes;
  first.stops[0].arrival++;
  first.stops[0].serviceStart = 170;
  first.returnTime = 210;
  first.stops.push(...second.stops.splice(0, 1));
  const omitted = second.stops.pop();
  result.unassigned.push({ stopId: first.stops[0].stopId, shipmentId: 'unexpected' });
  result.totals.travelSeconds = 0;
  const bad = validate('cases/small.json', result);
  assert.equal(bad.status, 1, bad.stderr);
  const report = JSON.parse(bad.stdout);
  assert.equal(report.valid, false);
  for (const path of ['$.routes[0].stops[0].arrival', '$.routes[0].stops[0].serviceStart',
    '$.routes[0].returnTime', '$.routes[0].loadGrams', '$.unassigned[0].stopId',
    '$.unassigned[0].shipmentId', '$.totals.travelSeconds']) {
    assert.ok(report.issues.some(issue => issue.path === path), path);
  }
  assert.ok(report.issues.some(issue => issue.message.includes('missing stop ' + JSON.stringify(omitted.stopId))));
});

test('generate and batch reproduce case seeds, quality and percentile summaries', () => {
  const options = {
    generation: { seed: 4294967295, stopCount: 6, vehicleCount: 2 },
    comparison: [{ algorithm: 'greedy' }, { algorithm: 'exact' }],
    caseCount: 2,
    repeats: 3,
  };
  const generated = run('generate', options);
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(generated.stdout, run('generate', options).stdout);
  const input = JSON.parse(generated.stdout);
  assert.equal(input.stops.length, 6);
  assert.equal(input.vehicles.length, 2);
  checkRoutes(input, plan(input));

  const done = run('batch', options);
  assert.equal(done.status, 0, done.stderr);
  const { cases, summary } = JSON.parse(done.stdout);
  assert.deepEqual(cases.map(entry => entry.seed), [4294967295, 0]);
  const greedy = plan(input).totals;
  assert.equal(cases[0].runs[0].servedOrders, greedy.servedOrders);
  assert.equal(cases[0].runs[0].travelSeconds, greedy.travelSeconds);
  assert.ok(cases.every(entry => entry.runs[1].unassignedGap === 0 && entry.runs[1].travelGapSeconds === 0));
  assert.equal(summary[0].totalOrders, 12);
  for (const [i, entry] of summary.entries()) {
    const samples = cases.flatMap(item => {
      assert.equal(item.runs[i].solveMilliseconds.length, options.repeats);
      return item.runs[i].solveMilliseconds;
    }).sort((a, b) => a - b);
    assert.equal(entry.solveMilliseconds.median, (samples[2] + samples[3]) / 2);
    assert.equal(entry.solveMilliseconds.p95, samples[5]);
    assert.equal(entry.servedRate, entry.servedOrders / entry.totalOrders);
  }
});

test('later departure removes all removable wait without changing assignments or travel', () => {
  const input = JSON.parse(readFileSync(new URL('../examples/logistics-case.json', import.meta.url), 'utf8'));
  const early = plan(input, { ...input.settings, departurePolicy: 'earliest' });
  const late = plan(input);
  const schedule = late.routes[0];
  assert.ok(early.totals.waitingSeconds > 0);
  assert.equal(schedule.departure, early.routes[0].departure + early.totals.waitingSeconds);
  assert.equal(schedule.returnTime, early.routes[0].returnTime);
  assert.deepEqual(schedule.stops.map(stop => stop.stopId), early.routes[0].stops.map(stop => stop.stopId));
  assert.equal(late.totals.servedOrders, early.totals.servedOrders);
  assert.equal(late.totals.travelSeconds, early.totals.travelSeconds);
  assert.equal(late.totals.waitingSeconds, 0);
  assert.equal(validate('examples/logistics-case.json', late).status, 0);
});

test('waiting reduction is capped by the latest feasible departure for the route', () => {
  const input = fixture([{ windowStart: 8, windowEnd: 12 }, { windowStart: 20, windowEnd: 25 }],
    [[0, 3, 9], [6, 0, 2], [5, 8, 0]]);
  const early = plan(input, { algorithm: 'exact' });
  const late = plan(input, { algorithm: 'exact', departurePolicy: 'minimize-waiting' });
  assert.equal(early.totals.waitingSeconds, 13);
  assert.equal(late.totals.waitingSeconds, 4);
  assert.equal(late.routes[0].departure, 9);
  assert.equal(late.routes[0].stops[0].serviceStart, 12);
  assert.equal(late.routes[0].stops[1].serviceStart, 20);
  assert.equal(late.routes[0].returnTime, early.routes[0].returnTime);
});

test('diagnose evaluates independent scenarios and distinguishes proof from observation', () => {
  const input = JSON.parse(readFileSync(new URL('../examples/diagnose-case.json', import.meta.url), 'utf8'));
  const done = run('diagnose', input);
  assert.equal(done.status, 0, done.stderr);
  const report = JSON.parse(done.stdout);
  assert.equal(report.baseline.servedRate, 0);
  assert.deepEqual(report.baseline.unassigned.map(item => item.reason), [
    'shift_return_unreachable', 'time_window_unreachable', 'exceeds_vehicle_capacity',
  ]);
  assert.ok(report.baseline.unassigned.every(item => item.evidence === 'proven_infeasible'));
  assert.deepEqual(report.scenarios.map(item => item.newlyAssigned), [['C'], ['A'], ['B']]);
  assert.ok(report.scenarios.every(item => item.servedOrdersDelta === 1 && item.newlyUnassigned.length === 0));

  const observed = structuredClone(large);
  observed.scenarios = [{ name: 'extra time', type: 'extend_shift', vehicleId: 'van-1', seconds: 30 }];
  const trial = run('diagnose', observed);
  assert.equal(trial.status, 0, trial.stderr);
  assert.equal(JSON.parse(trial.stdout).baseline.unassigned[0].evidence, 'observed_in_run');
  input.scenarios[2].windowStart = 1;
  assert.match(run('diagnose', input).stderr, /scenarios\[2\]\.windowStart/);
});

test('csv validates plans and protects spreadsheet cells in both export modes', () => {
  const input = fixture([
    { shipmentId: '=SUM(1,2)"' },
    { shipmentId: '@unassigned', weightGrams: 2000 },
  ], [[0, 1, 1], [1, 0, 1], [1, 1, 0]]);
  const { problem } = parseCase(input);
  const result = plan(input);
  const csv = exportCsv(problem, result, 'assigned');
  assert.match(csv, /"'=SUM\(1,2\)"""/);
  assert.match(csv, /,1,3,500,500\r\n$/);
  assert.match(exportCsv(problem, result, 'unassigned'), /"'@unassigned","exceeds_vehicle_capacity"/);
  result.totals.travelSeconds = 10;
  assert.throws(() => exportCsv(problem, result, 'assigned'), /totals\.travelSeconds/);
});

test('logistics draft projects directed matrix and returns per-shipment validation issues', () => {
  const input = JSON.parse(readFileSync(new URL('../examples/logistics-snapshot.json', import.meta.url), 'utf8'));
  input.shipments[0].recipient = { name: 'not needed', address: 'not needed' };
  input.planningByShipmentId['shipment-demo-043'].windowEnd = 100;
  input.shipments.push({ id: 'shipment-extra', status: 'READY_TO_SHIP', service_type: 'HOME_DELIVERY', scheduled_pickup_at: '2026-12-10T12:00:00+08:00' });
  const done = run('logistics-draft', input);
  assert.equal(done.status, 0, done.stderr);
  const result = JSON.parse(done.stdout);
  assert.equal(result.draft, true);
  assert.deepEqual(result.case.matrix.seconds, [[0, 480], [540, 0]]);
  assert.equal(result.plan.totals.travelSeconds, 1020);
  assert.equal(result.plan.routes[0].stops[0].shipmentId, 'shipment-demo-012');
  assert.deepEqual(result.rejected.map(item => item.issues.map(issue => issue.field)), [
    ['weightGrams', 'windowEnd'], ['status'], ['weightGrams', 'windowStart', 'windowEnd', 'serviceSeconds', 'matrix'],
  ]);
  assert.equal(done.stdout.includes('not needed'), false);
  assert.deepEqual(validatePlan(parseCase(result.case).problem, result.plan), { valid: true, issues: [] });
});

test('diff reports dispatch changes by stop and ignores solver timing differences', () => {
  const baseline = plan(small, { algorithm: 'greedy' });
  const revised = plan(small, { algorithm: 'exact' });
  const problem = parseCase(small).problem;
  const report = diffPlans(problem, baseline, revised);
  assert.equal(report.totalsDelta.travelSeconds, -18);
  assert.equal(report.totalsDelta.servedOrders, 0);
  assert.ok(report.changes.some(change => change.fields.includes('vehicleId')));
  assert.ok(report.changes.some(change => change.fields.includes('sequence')));
  assert.ok(report.changes.some(change => change.fields.includes('arrival') &&
    change.arrivalDeltaSeconds === change.after.arrival - change.before.arrival));
  assert.deepEqual(diffPlans(problem, baseline, { ...baseline, totals: { ...baseline.totals, solveMilliseconds: 901 } }).changes, []);
  assert.throws(() => diffPlans(problem, baseline, { ...revised, routes: [] }), /after \$\.routes/);

  const ordinary = plan(large);
  const repaired = plan(large, large.comparison.at(-1));
  const assignments = diffPlans(parseCase(large).problem, ordinary, repaired);
  assert.ok(assignments.changes.some(change => change.fields.includes('assigned') && change.before === null));
  assert.ok(diffPlans(parseCase(large).problem, repaired, ordinary).changes
    .some(change => change.fields.includes('unassigned') && change.after === null));
});

test('replan maintains confirmed vehicles and relative order across all solver modes', () => {
  const baseline = plan(small, { algorithm: 'greedy' });
  const [first, second] = baseline.routes;
  const locked = first.stops.slice(0, 2).map(stop => stop.stopId);
  const single = second.stops[0].stopId;
  const request = { locks: [
    { vehicleId: first.vehicleId, stopIds: locked, preserveOrder: true },
    { vehicleId: second.vehicleId, stopIds: [single] },
  ] };
  const { problem } = parseCase(small);
  for (const config of small.comparison) {
    const settings = config.algorithm === 'tabu'
      ? { ...config, multiRepair: { iterations: 20, removeCount: 3, seed: 7 } }
      : config;
    const { locks, plan: result } = replan(problem, settings, baseline, request);
    checkRoutes(small, result);
    assert.equal(locks[1].preserveOrder, false);
    const stops = result.routes[0].stops.map(stop => stop.stopId);
    assert.deepEqual(stops.filter(stopId => locked.includes(stopId)), locked);
    assert.ok(result.routes[1].stops.some(stop => stop.stopId === single));
    assert.ok(result.totals.travelSeconds <= baseline.totals.travelSeconds);
  }
  assert.throws(() => replan(problem, small.settings, baseline, {
    locks: [...request.locks, { vehicleId: second.vehicleId, stopIds: [locked[0]] }],
  }), /conflicting vehicles/);
  assert.throws(() => replan(problem, small.settings, baseline, {
    locks: [{ ...request.locks[0], stopIds: locked.slice().reverse() }],
  }), /relative order/);
  assert.throws(() => replan(problem, small.settings, baseline, {
    locks: [{ vehicleId: second.vehicleId, stopIds: [locked[0]] }],
  }), /vehicle assignment/);
});

test('a locked stop can keep a required connector on a directed non-metric route', () => {
  const input = fixture([{}, {}], [[0, 1, 50], [50, 0, 1], [1, 50, 0]], { latestReturn: 7 });
  const baseline = plan(input, { algorithm: 'exact' });
  const { problem, settings } = parseCase(input);
  const { plan: result } = replan(problem, settings, baseline, { locks: [{ vehicleId: 'V', stopIds: ['1'] }] });
  assert.deepEqual(result.routes[0].stops.map(stop => stop.stopId), ['1', '2']);
  checkRoutes(input, result);
});

test('multi-stop reconstruction is bounded, reproducible, and improves the 24-order fixture', () => {
  const settings = large.comparison.at(-1);
  const baseline = plan(large, { algorithm: '2-opt', iterations: settings.iterations });
  const result = plan(large, settings);
  assert.equal(baseline.totals.servedOrders, 23);
  assert.equal(result.totals.servedOrders, 24);
  assert.equal(result.totals.travelSeconds, 8885);
  assert.equal(result.solver.multiRepairResult.attempts, 120);
  assert.equal(result.solver.multiRepairResult.ordersAdded, 1);
  assert.ok(result.solver.multiRepairResult.feasibleRebuilds <= 120);
  assert.deepEqual(result.routes, plan(large, settings).routes);
  checkRoutes(large, result);
  const invalid = run('solve', { ...large, settings: { ...settings, multiRepair: { ...settings.multiRepair, removeCount: 1 } } });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /settings\.multiRepair\.removeCount/);
});

test('revise keeps surviving commitments across new orders, cancellations and vehicle replacement', () => {
  const baseline = plan(small);
  const locks = JSON.parse(readFileSync(new URL('../examples/revision-locks.json', import.meta.url), 'utf8'));
  const next = JSON.parse(readFileSync(new URL('../examples/revision-next.json', import.meta.url), 'utf8'));
  const current = parseCase(next);
  const result = revise(parseCase(small).problem, current.problem, current.settings, baseline, locks);

  assert.deepEqual(result.vehicles, { added: ['van-3'], removed: ['van-2'] });
  assert.deepEqual(result.commitments.map(item => [item.stopId, item.status, item.reason]), [
    ['G', 'kept', undefined], ['B', 'kept', undefined], ['E', 'released', 'stop_removed'], ['F', 'released', 'vehicle_removed'],
  ]);
  assert.deepEqual(result.locks, [{ vehicleId: 'van-1', stopIds: ['G', 'B-relabel'], preserveOrder: true }]);
  const van = result.plan.routes.find(route => route.vehicleId === 'van-1').stops.map(stop => stop.stopId);
  assert.ok(van.indexOf('G') < van.indexOf('B-relabel'));
  assert.ok(result.diff.changes.find(change => change.stopId === 'H').fields.includes('added'));
  assert.ok(result.diff.changes.find(change => change.stopId === 'E').fields.includes('removed'));
  assert.equal(result.diff.changes.find(change => change.stopId === 'B-relabel').previousStopId, 'B');
  assert.equal(result.plan.totals.servedOrders, 6);
  checkRoutes(next, result.plan);
});

test('revise reports proven conflicts and does not transfer a lock to a replacement shipment', () => {
  const original = fixture([{ shipmentId: 'old-A' }, {}], [[0, 0, 0], [0, 0, 1], [0, 2, 0]]);
  const previous = parseCase(original).problem;
  const baseline = plan(original, { algorithm: 'exact' });
  assert.deepEqual(baseline.routes[0].stops.map(stop => stop.stopId), ['1', '2']);
  const next = structuredClone(original);
  next.stops[0].windowStart = 10;
  next.stops[1].windowEnd = 0;
  const locks = { locks: [{ vehicleId: 'V', stopIds: ['1', '2'], preserveOrder: true }] };
  let current = parseCase(next);
  const conflict = revise(previous, current.problem, current.settings, baseline, locks);
  assert.equal(conflict.commitments[0].status, 'kept');
  assert.equal(conflict.commitments[1].reason, 'lock_conflict');
  assert.deepEqual(conflict.plan.routes[0].stops.map(stop => stop.stopId), ['2', '1']);

  next.stops[0].shipmentId = 'new-A';
  current = parseCase(next);
  const changed = revise(previous, current.problem, current.settings, baseline, locks);
  assert.equal(changed.commitments[0].reason, 'shipment_changed');
  assert.deepEqual(changed.diff.changes.filter(change => change.stopId === '1').map(change => change.fields[0]), ['removed', 'added']);
});

test('revise can prove a changed directed route feasible by adding a new connector', () => {
  const original = fixture([{}], [[0, 1], [1, 0]]);
  const next = fixture([{}, {}], [[0, 50, 1], [1, 0, 50], [50, 1, 0]]);
  const current = parseCase(next);
  const result = revise(parseCase(original).problem, current.problem, current.settings, plan(original), {
    locks: [{ vehicleId: 'V', stopIds: ['1'] }],
  });
  assert.equal(result.commitments[0].status, 'kept');
  assert.deepEqual(result.plan.routes[0].stops.map(stop => stop.stopId), ['2', '1']);
  checkRoutes(next, result.plan);
});

test('slack distinguishes local window margin from downstream and return constraints', () => {
  const input = fixture([{ windowStart: 8 }, { windowStart: 15, windowEnd: 15 }],
    [[0, 3, 12], [12, 0, 5], [4, 11, 0]], { latestReturn: 25 });
  input.vehicles.push({ ...input.vehicles[0], id: 'unused', capacityGrams: 0 });
  const { problem } = parseCase(input);
  const result = plan(input, { algorithm: 'exact' });
  const report = reportSlack(problem, result);
  assert.equal(report.routes[0].departureSlackSeconds, 5);
  assert.equal(report.routes[0].returnSlackSeconds, 4);
  assert.deepEqual(report.routes[0].stops.map(stop => [stop.windowSlackSeconds, stop.downstreamSlackSeconds]), [[12, 0], [0, 0]]);
  assert.deepEqual(report.routes[1], { vehicleId: 'unused', departureSlackSeconds: null, returnSlackSeconds: null, stops: [] });
  assert.equal(report.totals.stopsWithZeroDownstreamSlack, 2);
  const edited = structuredClone(result);
  edited.routes[0].returnTime = 99;
  assert.throws(() => reportSlack(problem, edited), /returnTime/);
});

test('slack identifies a route pinned by the return deadline after the final service', () => {
  const input = fixture([{}], [[0, 3], [4, 0]], { latestReturn: 9 });
  const { problem } = parseCase(input);
  const report = reportSlack(problem, plan(input));
  assert.equal(report.routes[0].stops[0].windowSlackSeconds, 17);
  assert.equal(report.routes[0].stops[0].downstreamSlackSeconds, 0);
  assert.equal(report.totals.routesWithZeroDepartureSlack, 1);
  assert.equal(report.totals.routesWithZeroReturnSlack, 1);
});

test('large revisions try alternative orders and label unconfirmed release explicitly', () => {
  const original = fixture([{}, {}], [[0, 0, 0], [0, 0, 1], [0, 2, 0]]);
  const previous = parseCase(original).problem;
  const baseline = plan(original, { algorithm: 'exact' });
  const next = fixture(Array.from({ length: 10 }, (_, i) => i >= 2 ? { weightGrams: 2000 } : {}),
    Array.from({ length: 11 }, (_, from) => Array.from({ length: 11 }, (_, to) =>
      from < 3 && to < 3 ? original.matrix.seconds[from][to] : 1)));
  next.stops[0].windowStart = 10;
  next.stops[1].windowEnd = 0;
  const locks = { locks: [{ vehicleId: 'V', stopIds: ['1', '2'] }] };
  const current = parseCase(next);
  const swapped = revise(previous, current.problem, current.settings, baseline, locks);
  assert.ok(swapped.commitments.every(item => item.status === 'kept'));
  assert.deepEqual(swapped.plan.routes[0].stops.map(stop => stop.stopId), ['2', '1']);

  next.matrix.seconds[0][2] = 5;
  const blocked = parseCase(next);
  const report = revise(previous, blocked.problem, blocked.settings, baseline, locks);
  assert.equal(report.commitments[1].reason, 'feasibility_unconfirmed');
});

test('preflight lists every applicable lock violation and keeps review warnings visible', () => {
  const input = fixture([{ windowStart: 8 }, { windowStart: 15, windowEnd: 15 }, { weightGrams: 2000 }],
    [[0, 3, 12, 12], [12, 0, 5, 12], [4, 11, 0, 12], [12, 12, 12, 0]], { latestReturn: 21 });
  input.vehicles.push({ ...input.vehicles[0], id: 'unused', capacityGrams: 0 });
  const { problem } = parseCase(input);
  const result = plan(input, { algorithm: 'exact' });
  const report = preflight(problem, result);
  assert.equal(report.status, 'review');
  assert.deepEqual(report.review.zeroReturnSlackVehicles, ['V']);
  assert.ok(report.review.zeroDownstreamSlackStops.some(stop => stop.stopId === '1'));
  assert.deepEqual(report.review.unassigned.map(stop => stop.stopId), ['3']);
  const locked = preflight(problem, result, { locks: [
    { vehicleId: 'V', stopIds: ['2', '1', '3'], preserveOrder: true },
  ] });
  assert.equal(locked.status, 'blocked');
  assert.deepEqual(locked.locks.issues.map(issue => [issue.code, issue.stopId]), [
    ['relative_order', '1'], ['unassigned', '3'],
  ]);
  assert.deepEqual(locked.review, report.review);
  const moved = preflight(problem, result, { locks: [{ vehicleId: 'unused', stopIds: ['2'] }] });
  assert.deepEqual(moved.locks.issues.map(issue => [issue.code, issue.actualVehicleId]), [['wrong_vehicle', 'V']]);
});

test('preflight CLI distinguishes passed checks, invalid plans, and invalid lock files', () => {
  const input = 'examples/logistics-case.json';
  const stored = 'examples/logistics-plan.json';
  function check(args, payload) {
    return spawnSync(process.execPath, ['dist/cli.js', 'preflight', ...args], {
      input: JSON.stringify(payload), encoding: 'utf8',
    });
  }
  const good = check([input, stored, 'examples/route-locks.json']);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).status, 'clear');
  const invalid = check([input, '-', 'examples/route-locks.json'], {});
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).locks.checked, false);
  assert.equal(JSON.parse(invalid.stdout).review, null);
  const malformed = check([input, stored, '-'], { locks: [{ vehicleId: 'missing', stopIds: ['stop-a'] }] });
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /locks\[0\]\.vehicleId/);
});

test('delay scenarios absorb waiting, accumulate repeated events, and distinguish lateness from delay', () => {
  const input = fixture([{ windowStart: 8 }, { windowStart: 15, windowEnd: 15 }],
    [[0, 3, 12], [12, 0, 5], [4, 11, 0]], { latestReturn: 25 });
  const { problem } = parseCase(input);
  const result = plan(input, { algorithm: 'exact' });
  const departure = seconds => ({ type: 'departure_delay', vehicleId: 'V', seconds });
  const service = (stopId, seconds) => ({ type: 'service_overrun', stopId, seconds });
  const report = simulateDelays(problem, result, { scenarios: [
    { name: 'absorbed', events: [departure(5)] },
    { name: 'exact return deadline', events: [departure(6), service('1', 1), service('1', 2)] },
    { name: 'late return', events: [service('1', 6), service('2', 2)] },
  ] });
  const [absorbed, exact, late] = report.scenarios;
  assert.deepEqual(absorbed.routes[0].stops.map(stop => [stop.arrivalDelaySeconds, stop.serviceStartDelaySeconds]), [[5, 0], [0, 0]]);
  assert.equal(absorbed.routes[0].returnDelaySeconds, 0);
  assert.equal(exact.routes[0].stops[0].serviceOverrunSeconds, 3);
  assert.equal(exact.routes[0].stops[1].windowLateSeconds, 4);
  assert.equal(exact.routes[0].returnDelaySeconds, 4);
  assert.equal(exact.routes[0].returnLateSeconds, 0);
  assert.deepEqual(late.totals, {
    affectedVehicles: 1, lateStops: 1, lateReturns: 1, maxStopLatenessSeconds: 6, maxReturnLatenessSeconds: 4,
  });
  assert.equal(late.routes[0].departureDelaySeconds, 0);
  assert.ok(report.scenarios.every(scenario => scenario.routes[0].stops.map(stop => stop.stopId).join(',') === '1,2'));
});

test('delay validation rejects idle routes, unassigned stops, and overflowing timestamps', () => {
  const input = fixture([{}, { weightGrams: 2000 }], [[0, 3, 12], [12, 0, 5], [4, 11, 0]]);
  input.vehicles.push({ ...input.vehicles[0], id: 'idle', capacityGrams: 0 });
  const { problem } = parseCase(input);
  const result = plan(input);
  const simulate = event => simulateDelays(problem, result, { scenarios: [{ name: 'test', events: [event] }] });
  assert.throws(() => simulate({ type: 'departure_delay', vehicleId: 'idle', seconds: 1 }), /events\[0\]\.vehicleId/);
  assert.throws(() => simulate({ type: 'service_overrun', stopId: '2', seconds: 1 }), /events\[0\]\.stopId/);
  assert.throws(() => simulate({ type: 'departure_delay', vehicleId: 'V', seconds: Number.MAX_SAFE_INTEGER }), /safe integer range/);
});

test('all solver modes enforce vehicle allowlists and capabilities', () => {
  const input = JSON.parse(readFileSync(new URL('../examples/eligible-case.json', import.meta.url), 'utf8'));
  for (const settings of small.comparison) {
    const result = plan(input, settings);
    checkRoutes(input, result);
    assert.deepEqual(result.routes.map(route => route.stops.map(stop => stop.stopId)), [['standard-only'], ['cold']]);
    assert.equal(result.unassigned[0].reason, 'no_eligible_vehicle');
    assert.equal(result.unassigned[0].stopId, 'frozen');
  }
  input.stops[0].eligibleVehicleIds = ['standard'];
  assert.equal(plan(input).unassigned.find(stop => stop.stopId === 'cold').reason, 'no_eligible_vehicle');
  input.stops[0].eligibleVehicleIds = ['standard', 'standard'];
  const invalid = run('solve', input);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /stops\[0\]\.eligibleVehicleIds\[1\]/);
});

test('eligibility applies to plan validation and changed lock commitments', () => {
  const input = fixture([{}], [[0, 3], [4, 0]]);
  input.vehicles.push({ ...input.vehicles[0], id: 'qualified', capabilities: ['chilled'] });
  const baseline = plan(input);
  assert.equal(baseline.routes[0].stops[0].stopId, '1');
  const previous = parseCase(input).problem;
  input.stops[0].requiredCapabilities = ['chilled'];
  const { problem, settings } = parseCase(input);
  const report = preflight(problem, baseline);
  assert.equal(report.status, 'blocked');
  assert.match(report.validation.issues[0].message, /eligibility/);
  const revised = revise(previous, problem, settings, baseline, { locks: [{ vehicleId: 'V', stopIds: ['1'] }] });
  assert.equal(revised.commitments[0].reason, 'lock_conflict');
  assert.equal(revised.plan.routes[1].stops[0].stopId, '1');
});

test('logistics draft carries eligibility constraints and reports malformed lists per shipment', () => {
  const input = JSON.parse(readFileSync(new URL('../examples/logistics-snapshot.json', import.meta.url), 'utf8'));
  const item = input.planningByShipmentId['shipment-demo-012'];
  item.requiredCapabilities = ['cold'];
  let result = JSON.parse(run('logistics-draft', input).stdout);
  assert.equal(result.plan.unassigned[0].reason, 'no_eligible_vehicle');
  assert.deepEqual(result.case.stops[0].requiredCapabilities, ['cold']);
  item.requiredCapabilities = ['cold', 'cold'];
  result = JSON.parse(run('logistics-draft', input).stdout);
  assert.equal(result.case.stops.length, 0);
  assert.equal(result.rejected[0].issues[0].field, 'requiredCapabilities');
});

test('version and review records link predecessors and detect edits or cross-version approval', () => {
  const initial = plan(small, { algorithm: 'greedy' });
  const first = recordVersion(small, initial, { createdAt: '2026-12-10T09:00:00.000Z' });
  const reversedKeys = Object.fromEntries(Object.entries(small).reverse());
  assert.equal(recordVersion(reversedKeys, initial, { createdAt: '2026-12-10T09:00:00.000Z' }).id, first.id);
  const updated = plan(small, { algorithm: 'exact' });
  const second = recordVersion(small, updated, { createdAt: '2026-12-10T09:01:00.000Z' }, first);
  assert.equal(second.body.previousVersionId, first.id);
  assert.equal(second.body.diff.totalsDelta.travelSeconds, -18);
  const review = recordReview(second, {
    reviewedAt: '2026-12-10T09:02:00.000Z', reviewer: 'dispatch-test', decision: 'approved',
  });
  const checked = verifyRecords(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(review)));
  assert.equal(checked.valid, true);
  assert.equal(checked.review.decision, 'approved');
  assert.throws(() => verifyRecords(first, review), /another version/);
  const altered = structuredClone(second);
  altered.body.plan.routes[0].returnTime++;
  assert.throws(() => verifyRecords(altered), /digest does not match/);
  const editedReview = structuredClone(review);
  editedReview.body.reviewer = 'someone else';
  assert.throws(() => verifyRecords(second, editedReview), /digest does not match/);
  assert.throws(() => recordReview(second, {
    reviewedAt: '2026-12-10T08:59:00.000Z', reviewer: 'dispatch-test', decision: 'approved',
  }), /cannot precede/);
  const unavailable = updated.routes.find(route => !route.stops.some(stop => stop.stopId === 'A')).vehicleId;
  assert.throws(() => recordVersion(small, updated, {
    createdAt: '2026-12-10T09:01:00.000Z', locks: [{ vehicleId: unavailable, stopIds: ['A'] }],
  }), /violates required lock/);
});
