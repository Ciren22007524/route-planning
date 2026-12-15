import { exactStopsLimit, exactVehiclesLimit, findExact } from './exact.js';
import { canServe, InputError, type Problem, type Settings, type Stop } from './input.js';
import { comparePlanVersions } from './diff.js';
import { readLocks, readReferenceLocks } from './replan.js';
import { evaluateRoute, insert, makePlan, type Plan } from './route.js';
import { solve } from './solve.js';

type LockGroup = ReturnType<typeof readLocks>['groups'][number];
type Failure = 'stop_removed' | 'shipment_changed' | 'vehicle_removed' | 'lock_conflict' | 'feasibility_unconfirmed';
type Witness =
  | { feasible: true; plan: Plan; seed: Plan }
  | { feasible: false; reason: 'lock_conflict' | 'feasibility_unconfirmed' };

export function matchOrders(previous: Problem, next: Problem) {
  const nextByStop = new Map(next.stops.map(stop => [stop.id, stop]));
  const nextByShipment = new Map(next.stops.flatMap(stop => stop.shipmentId === undefined ? [] : [[stop.shipmentId, stop] as const]));
  const currentByPrevious = new Map<string, Stop>();
  const matched = new Set<string>();
  const orders: { previous?: Stop; current?: Stop }[] = previous.stops.map(stop => {
    const byId = nextByStop.get(stop.id);
    const current = stop.shipmentId === undefined
      ? byId?.shipmentId === undefined ? byId : undefined
      : nextByShipment.get(stop.shipmentId);
    if (current) {
      currentByPrevious.set(stop.id, current);
      matched.add(current.id);
    }
    return { previous: stop, current };
  });
  for (const current of next.stops) {
    if (!matched.has(current.id)) orders.push({ current });
  }
  return { orders, currentByPrevious, nextByStop };
}

export function findWitness(problem: Problem, projected: number[][]): Witness {
  const routes = problem.vehicles.map((_, vehicle) => evaluateRoute(problem, vehicle, projected[vehicle]));
  const reduced = projected.map((order, vehicle) =>
    evaluateRoute(problem, vehicle, order.filter(stop => problem.locks?.vehicleByStop.has(stop))));
  const available = routes.map((route, index) => route ?? reduced[index]);
  if (available.every(route => route !== null)) {
    return { feasible: true, plan: makePlan(available), seed: makePlan(reduced.map((route, index) => route ?? available[index])) };
  }

  for (const [vehicle, groups] of problem.locks?.groupsByVehicle ?? []) {
    const required = new Set(groups.flatMap(group => group.stops));
    const weight = [...required].reduce((sum, stop) => sum + problem.stops[stop].weightGrams, 0);
    const assignedVehicle = problem.vehicles[vehicle];
    if (weight > assignedVehicle.capacityGrams || [...required].some(stop => !canServe(assignedVehicle, problem.stops[stop]))) {
      return { feasible: false, reason: 'lock_conflict' };
    }
  }
  if (problem.stops.length <= exactStopsLimit && problem.vehicles.length <= exactVehiclesLimit) {
    const result = findExact(problem);
    if (result) return { feasible: true, plan: result.plan, seed: result.plan };
    return { feasible: false, reason: 'lock_conflict' };
  }
  const reserved = new Set(projected.flat());
  const connectors = problem.stops.map((_, i) => i).filter(stop => !reserved.has(stop));
  for (const [vehicle, route] of available.entries()) {
    if (route) continue;
    const required = projected[vehicle].filter(stop => problem.locks?.vehicleByStop.has(stop));
    const alternative = tryRoute(problem, vehicle, required, connectors.filter(stop => !reserved.has(stop)));
    if (!alternative) return { feasible: false, reason: 'feasibility_unconfirmed' };
    available[vehicle] = alternative;
    for (const stop of alternative.order) reserved.add(stop);
  }
  const plan = makePlan(available.filter(route => route !== null));
  return { feasible: true, plan, seed: plan };
}

function tryRoute(problem: Problem, vehicle: number, required: number[], connectors: number[]) {
  let remaining = 512;
  for (const stop of connectors) {
    for (let position = 0; position <= required.length; position++) {
      const route = evaluateRoute(problem, vehicle, insert(required, position, stop));
      if (route) return route;
      if (--remaining === 0) break;
    }
    if (remaining === 0) break;
  }
  remaining = 512;
  for (let left = 0; left < required.length; left++) {
    for (let right = left + 1; right < required.length; right++) {
      const order = required.slice();
      [order[left], order[right]] = [order[right], order[left]];
      const route = evaluateRoute(problem, vehicle, order);
      if (route) return route;
      if (--remaining === 0) return null;
    }
  }
  return null;
}

export function revise(previous: Problem, next: Problem, settings: Settings, oldPlan: unknown, lockFile: unknown) {
  if (previous.depotId !== next.depotId) throw new InputError('next case $.depot.id: expected the reference depot ID');
  const { groups, originalPlan, originalRoutes } = readReferenceLocks(previous, oldPlan, lockFile, true);
  const { orders, currentByPrevious, nextByStop } = matchOrders(previous, next);
  const nextVehicles = new Set(next.vehicles.map(vehicle => vehicle.id));
  const oldVehicles = new Set(previous.vehicles.map(vehicle => vehicle.id));
  const positions = new Map(next.stops.map((stop, index) => [stop.id, index]));
  const projected = next.vehicles.map(vehicle => (originalRoutes.get(vehicle.id)?.stops ?? []).flatMap(visit => {
    const current = currentByPrevious.get(visit.stopId);
    return current ? [positions.get(current.id)!] : [];
  }));

  const commitments = new Map<string, { vehicleId: string; nextStopId?: string; reason?: Failure }>();
  for (const group of groups) {
    for (const id of group.stopIds) {
      if (commitments.has(id)) continue;
      const current = currentByPrevious.get(id);
      const reason = !current ? (nextByStop.has(id) ? 'shipment_changed' : 'stop_removed')
        : !nextVehicles.has(group.vehicleId) ? 'vehicle_removed' : undefined;
      commitments.set(id, { vehicleId: group.vehicleId, nextStopId: current?.id, reason });
    }
  }

  function check(kept: Set<string>) {
    const locks: LockGroup[] = groups.flatMap(group => {
      const stopIds = group.stopIds.filter(id => kept.has(id)).map(id => currentByPrevious.get(id)!.id);
      return stopIds.length ? [{ ...group, stopIds }] : [];
    });
    const problem = { ...next, locks: readLocks(next, { locks }, true).rules };
    return { problem, locks, witness: findWitness(problem, projected) };
  }

  const eligible = [...commitments].filter(([, commitment]) => !commitment.reason);
  let selected = check(new Set(eligible.map(([id]) => id)));
  if (!selected.witness.feasible) {
    // Try all locks first, then give priority to earlier entries in the supplied lock file.
    const kept = new Set<string>();
    selected = check(kept);
    for (const [id, commitment] of eligible) {
      kept.add(id);
      const candidate = check(kept);
      if (candidate.witness.feasible) selected = candidate;
      else {
        commitment.reason = candidate.witness.reason;
        kept.delete(id);
      }
    }
  }

  if (!selected.witness.feasible) throw new Error('A revision without locks must have a feasible empty plan');
  const plan = solve(selected.problem, settings, {
    seed: selected.witness.seed,
    reference: selected.witness.plan,
  });
  return {
    locks: selected.locks,
    commitments: [...commitments].map(([stopId, { reason, ...details }]) => ({
      stopId, ...details, status: reason ? 'released' : 'kept', reason,
    })),
    vehicles: {
      added: next.vehicles.filter(vehicle => !oldVehicles.has(vehicle.id)).map(vehicle => vehicle.id),
      removed: previous.vehicles.filter(vehicle => !nextVehicles.has(vehicle.id)).map(vehicle => vehicle.id),
    },
    diff: comparePlanVersions(orders, originalPlan, plan),
    plan,
  };
}
