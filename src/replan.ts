import { InputError, record, type Problem, type RouteLocks, type Settings } from './input.js';
import { readValidatedPlan } from './validate.js';
import { evaluateRoute, makePlan, type Route } from './route.js';
import { solve } from './solve.js';

export function readLocks(problem: Problem, value: unknown, allowEmpty = false) {
  const data = record(value, '$');
  if (!Array.isArray(data.locks) || (!allowEmpty && !data.locks.length)) {
    throw new InputError('$.locks: expected ' + (allowEmpty ? 'an array' : 'a non-empty array'));
  }
  const vehicles = new Map(problem.vehicles.map((vehicle, index) => [vehicle.id, index]));
  const stops = new Map(problem.stops.map((stop, index) => [stop.id, index]));
  const rules: RouteLocks = { vehicleByStop: new Map(), groupsByVehicle: new Map() };
  const groups = data.locks.map((entry, index) => {
    const path = '$.locks[' + index + ']';
    const row = record(entry, path);
    const vehicle = typeof row.vehicleId === 'string' ? vehicles.get(row.vehicleId) : undefined;
    if (vehicle === undefined) throw new InputError(path + '.vehicleId: unknown vehicle');
    const vehicleId = problem.vehicles[vehicle].id;
    const preserveOrder = row.preserveOrder === undefined ? false : row.preserveOrder;
    if (typeof preserveOrder !== 'boolean') throw new InputError(path + '.preserveOrder: expected a boolean');
    if (!Array.isArray(row.stopIds) || !row.stopIds.length) throw new InputError(path + '.stopIds: expected a non-empty array');

    const seen = new Set<number>();
    const ordered = row.stopIds.map((id: unknown, i: number) => {
      const stop = typeof id === 'string' ? stops.get(id) : undefined;
      const location = path + '.stopIds[' + i + ']';
      if (stop === undefined) throw new InputError(location + ': unknown stop ' + JSON.stringify(id));
      if (seen.has(stop)) throw new InputError(location + ': duplicate stop ' + JSON.stringify(id));
      seen.add(stop);
      const previous = rules.vehicleByStop.get(stop);
      if (previous !== undefined && previous !== vehicle) {
        throw new InputError(location + ': conflicting vehicles for ' + JSON.stringify(id) + ' (' +
          JSON.stringify(problem.vehicles[previous].id) + ', ' + JSON.stringify(vehicleId) + ')');
      }
      rules.vehicleByStop.set(stop, vehicle);
      return stop;
    });
    const existing = rules.groupsByVehicle.get(vehicle) ?? [];
    existing.push({ stops: ordered, preserveOrder });
    rules.groupsByVehicle.set(vehicle, existing);
    return { vehicleId, stopIds: ordered.map(stop => problem.stops[stop].id), preserveOrder };
  });
  return { rules, groups, stops };
}

type LockViolation = {
  groupIndex: number;
  stopId: string;
  vehicleId: string;
  code: 'unassigned' | 'wrong_vehicle' | 'relative_order';
  actualVehicleId?: string;
  previousStopId?: string;
};

export function checkLocks(plan: ReturnType<typeof solve>, groups: ReturnType<typeof readLocks>['groups']): LockViolation[] {
  const actual = new Map(plan.routes.flatMap(route => route.stops.map((stop, position) =>
    [stop.stopId, { vehicleId: route.vehicleId, position }] as const)));
  const violations: LockViolation[] = [];
  for (const [groupIndex, group] of groups.entries()) {
    let latest: { stopId: string; position: number } | undefined;
    for (const stopId of group.stopIds) {
      const visit = actual.get(stopId);
      const identity = { groupIndex, stopId, vehicleId: group.vehicleId };
      if (!visit) {
        violations.push({ ...identity, code: 'unassigned' });
      } else if (visit.vehicleId !== group.vehicleId) {
        violations.push({ ...identity, code: 'wrong_vehicle', actualVehicleId: visit.vehicleId });
      } else if (group.preserveOrder) {
        if (latest && visit.position <= latest.position) {
          violations.push({ ...identity, code: 'relative_order', previousStopId: latest.stopId });
        } else {
          latest = { stopId, position: visit.position };
        }
      }
    }
  }
  return violations;
}

export function readReferenceLocks(problem: Problem, original: unknown, value: unknown, allowEmpty = false) {
  const { rules, groups, stops } = readLocks(problem, value, allowEmpty);
  const originalPlan = readValidatedPlan(problem, original, 'reference');
  const originalRoutes = new Map(originalPlan.routes.map(route => [route.vehicleId, route]));
  const first = checkLocks(originalPlan, groups)[0];
  if (first) {
    const group = groups[first.groupIndex];
    throw new InputError('$.locks[' + first.groupIndex + ']: reference does not satisfy ' +
      (first.code === 'relative_order' ? 'relative order' : 'vehicle assignment') + ' for ' +
      JSON.stringify(group.stopIds) + ' on vehicle ' + JSON.stringify(group.vehicleId) +
      ' (at stop ' + JSON.stringify(first.stopId) + ')');
  }

  return { rules, groups, stops, originalPlan, originalRoutes };
}

export function replan(problem: Problem, settings: Settings, original: unknown, value: unknown) {
  const { rules, groups, stops, originalRoutes } = readReferenceLocks(problem, original, value);

  const constrained = { ...problem, locks: rules };
  const routes = problem.vehicles.map((vehicle, index) => {
    const order = originalRoutes.get(vehicle.id)!.stops.map(stop => stops.get(stop.stopId)!);
    // A validated reference is a feasibility witness even on non-metric matrices.
    return evaluateRoute(constrained, index, order)!;
  });
  const seedRoutes: Route[] = routes.map((route, index) => {
    const locked = route.order.filter(stop => rules.vehicleByStop.has(stop));
    return evaluateRoute(constrained, index, locked) ?? route;
  });
  const locks = groups.map(({ vehicleId, stopIds, preserveOrder }) => ({ vehicleId, stopIds, preserveOrder }));
  return { locks, plan: solve(constrained, settings, { seed: makePlan(seedRoutes), reference: makePlan(routes) }) };
}
