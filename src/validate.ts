import { canServe, InputError, type Problem } from './input.js';
import type { solve } from './solve.js';

type Issue = { path: string; message: string };
type Row = Record<string, unknown>;

export function validatePlan(problem: Problem, value: unknown) {
  const issues: Issue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  function row(value: unknown, path: string): Row {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Row;
    add(path, 'expected an object');
    return {};
  }
  function list(value: unknown, path: string): unknown[] {
    if (Array.isArray(value)) return value;
    add(path, 'expected an array');
    return [];
  }
  function equal(actual: unknown, expected: unknown, path: string) {
    if (actual !== expected) add(path, 'expected ' + (expected === undefined ? 'an omitted field' : JSON.stringify(expected)));
  }
  function second(value: unknown, path: string): number | undefined {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
    add(path, 'expected a non-negative safe integer');
    return undefined;
  }

  const root = row(value, '$');
  equal(root.depotId, problem.depotId, '$.depotId');
  const vehicles = new Map(problem.vehicles.map(vehicle => [vehicle.id, vehicle]));
  const stops = new Map(problem.stops.map((stop, index) => [stop.id, { stop, node: index + 1 }]));
  const knownVehicles = new Set<string>();
  const knownStops = new Set<string>();
  const totals = { servedOrders: 0, unassignedOrders: 0, vehiclesUsed: 0, travelSeconds: 0, waitingSeconds: 0, serviceSeconds: 0 };

  function claimStop(record: Row, path: string) {
    const match = typeof record.stopId === 'string' ? stops.get(record.stopId) : undefined;
    if (!match) {
      add(path + '.stopId', 'unknown stop ID');
      return undefined;
    }
    if (knownStops.has(match.stop.id)) add(path + '.stopId', 'stop already listed');
    knownStops.add(match.stop.id);
    equal(record.shipmentId, match.stop.shipmentId, path + '.shipmentId');
    return match;
  }

  for (const [i, entry] of list(root.routes, '$.routes').entries()) {
    const path = '$.routes[' + i + ']';
    const route = row(entry, path);
    const vehicle = typeof route.vehicleId === 'string' ? vehicles.get(route.vehicleId) : undefined;
    if (!vehicle) add(path + '.vehicleId', 'unknown vehicle ID');
    else {
      if (knownVehicles.has(vehicle.id)) add(path + '.vehicleId', 'vehicle already listed');
      knownVehicles.add(vehicle.id);
    }
    const visits = list(route.stops, path + '.stops');
    let clock: number | undefined;
    if (visits.length) {
      totals.vehiclesUsed++;
      clock = second(route.departure, path + '.departure');
      if (vehicle && clock !== undefined && (clock < vehicle.earliestDeparture || clock > vehicle.latestReturn)) {
        add(path + '.departure', 'outside vehicle shift');
      }
    } else {
      equal(route.departure, null, path + '.departure');
      equal(route.returnTime, null, path + '.returnTime');
    }
    let previous: number | undefined = 0;
    let loadGrams = 0;
    let travelSeconds = 0;
    let waitingSeconds = 0;
    let serviceSeconds = 0;
    for (const [j, entry] of visits.entries()) {
      const visitPath = path + '.stops[' + j + ']';
      const visit = row(entry, visitPath);
      const match = claimStop(visit, visitPath);
      const arrival = second(visit.arrival, visitPath + '.arrival');
      const start = second(visit.serviceStart, visitPath + '.serviceStart');
      const departure = second(visit.departure, visitPath + '.departure');
      const waiting = second(visit.waitingSeconds, visitPath + '.waitingSeconds');
      if (match) {
        if (vehicle && !canServe(vehicle, match.stop)) {
          add(visitPath + '.stopId', 'vehicle does not meet this stop’s eligibility requirements');
        }
        loadGrams += match.stop.weightGrams;
        serviceSeconds += match.stop.serviceSeconds;
        if (previous !== undefined) {
          const leg = problem.travel[previous][match.node];
          travelSeconds += leg;
          if (arrival !== undefined && clock !== undefined && arrival - clock !== leg) {
            add(visitPath + '.arrival', 'does not match previous departure and directed travel time');
          }
        }
        if (start !== undefined && (start < match.stop.windowStart || start > match.stop.windowEnd)) {
          add(visitPath + '.serviceStart', 'outside stop time window');
        }
        if (departure !== undefined && start !== undefined && departure - start !== match.stop.serviceSeconds) {
          add(visitPath + '.departure', 'does not match service duration');
        }
      }
      if (start !== undefined && arrival !== undefined) {
        if (start < arrival) add(visitPath + '.serviceStart', 'before arrival');
        if (waiting !== undefined && waiting !== start - arrival) add(visitPath + '.waitingSeconds', 'does not match the schedule');
        waitingSeconds += Math.max(0, start - arrival);
      }
      clock = departure;
      previous = match?.node;
    }
    if (visits.length) {
      const returned = second(route.returnTime, path + '.returnTime');
      if (previous !== undefined) {
        const home = problem.travel[previous][0];
        travelSeconds += home;
        if (returned !== undefined && clock !== undefined && returned - clock !== home) {
          add(path + '.returnTime', 'does not match final departure and return travel time');
        }
      }
      if (vehicle && returned !== undefined && returned > vehicle.latestReturn) add(path + '.returnTime', 'after vehicle shift');
    }
    if (vehicle && loadGrams > vehicle.capacityGrams) add(path + '.loadGrams', 'exceeds vehicle capacity');
    for (const [key, expected] of Object.entries({ loadGrams, travelSeconds, waitingSeconds, serviceSeconds })) {
      equal(route[key], expected, path + '.' + key);
    }
    totals.servedOrders += visits.length;
    totals.travelSeconds += travelSeconds;
    totals.waitingSeconds += waitingSeconds;
    totals.serviceSeconds += serviceSeconds;
  }
  for (const id of vehicles.keys()) {
    if (!knownVehicles.has(id)) add('$.routes', 'missing vehicle ' + JSON.stringify(id));
  }
  const pending = list(root.unassigned, '$.unassigned');
  totals.unassignedOrders = pending.length;
  for (const [i, entry] of pending.entries()) {
    const path = '$.unassigned[' + i + ']';
    claimStop(row(entry, path), path);
  }
  for (const id of stops.keys()) {
    if (!knownStops.has(id)) add('$.unassigned', 'missing stop ' + JSON.stringify(id));
  }
  const inputTotals = row(root.totals, '$.totals');
  for (const [key, expected] of Object.entries(totals)) equal(inputTotals[key], expected, '$.totals.' + key);
  return { valid: issues.length === 0, issues };
}

export function readValidatedPlan(problem: Problem, value: unknown, label?: string): ReturnType<typeof solve> {
  const report = validatePlan(problem, value);
  if (!report.valid) {
    const first = report.issues[0];
    throw new InputError((label ? label + ' ' : '') + first.path + ': ' + first.message);
  }
  return value as ReturnType<typeof solve>;
}
