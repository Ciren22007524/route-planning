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

export function readReferenceLocks(problem: Problem, original: unknown, value: unknown, allowEmpty = false) {
  const { rules, groups, stops } = readLocks(problem, value, allowEmpty);
  const originalPlan = readValidatedPlan(problem, original, 'reference');
  const originalRoutes = new Map(originalPlan.routes.map(route => [route.vehicleId, route]));
  for (const [i, group] of groups.entries()) {
    const listed = originalRoutes.get(group.vehicleId)!.stops.map(stop => stop.stopId);
    let previous = -1;
    for (const stop of group.stopIds) {
      const position = listed.indexOf(stop);
      if (position < 0 || (group.preserveOrder && position <= previous)) {
        throw new InputError('$.locks[' + i + ']: reference does not satisfy ' +
          (position < 0 ? 'vehicle assignment' : 'relative order') + ' for ' +
          JSON.stringify(group.stopIds) + ' on vehicle ' + JSON.stringify(group.vehicleId) +
          ' (at stop ' + JSON.stringify(stop) + ')');
      }
      previous = position;
    }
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
