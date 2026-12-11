import { InputError, type Problem } from './input.js';
import { evaluatePrefix, finishRoute, makePlan, satisfiesLocks, type Route, type Plan } from './route.js';

export const exactStopsLimit = 9;
export const exactVehiclesLimit = 8;

type Assignment = { routes: Route[]; travel: number; served: number };

function enumerateRoutes(problem: Problem, vehicle: number): Map<number, Route> {
  const best = new Map<number, Route>();

  function visit(order: number[], mask: number) {
    const prefix = evaluatePrefix(problem, vehicle, order);
    if (!prefix) return;
    const route = finishRoute(problem, vehicle, prefix);
    const previous = best.get(mask);
    if (route && (!previous || route.travelSeconds < previous.travelSeconds) && satisfiesLocks(problem, vehicle, order)) {
      best.set(mask, route);
    }
    // A late direct return can become feasible after adding a stop on a non-metric matrix.
    for (let stop = 0; stop < problem.stops.length; stop++) {
      const bit = 1 << stop;
      const lockedVehicle = problem.locks?.vehicleByStop.get(stop);
      if (!(mask & bit) && (lockedVehicle === undefined || lockedVehicle === vehicle)) visit([...order, stop], mask | bit);
    }
  }

  visit([], 0);
  return best;
}

export function findExact(problem: Problem): { plan: Plan; feasibleStops: number } | null {
  if (problem.stops.length > exactStopsLimit || problem.vehicles.length > exactVehiclesLimit) {
    throw new InputError('$.settings.algorithm: exact supports at most ' + exactStopsLimit +
      ' stops and ' + exactVehiclesLimit + ' vehicles');
  }

  let feasibleStops = 0;
  let assignments = new Map<number, Assignment>([[0, { routes: [], travel: 0, served: 0 }]]);
  for (let vehicle = 0; vehicle < problem.vehicles.length; vehicle++) {
    const routes = enumerateRoutes(problem, vehicle);
    const next = new Map<number, Assignment>();
    for (const [mask, route] of routes) {
      feasibleStops |= mask;
      for (const [used, partial] of assignments) {
        if (used & mask) continue;
        const combined = used | mask;
        const travel = partial.travel + route.travelSeconds;
        const previous = next.get(combined);
        if (!previous || travel < previous.travel) {
          next.set(combined, {
            travel,
            routes: [...partial.routes, route],
            served: partial.served + route.order.length,
          });
        }
      }
    }
    assignments = next;
  }

  let best: Assignment | undefined;
  for (const candidate of assignments.values()) {
    if (!best || candidate.served > best.served || (candidate.served === best.served && candidate.travel < best.travel)) {
      best = candidate;
    }
  }
  return best ? { plan: makePlan(best.routes), feasibleStops } : null;
}

export function exact(problem: Problem): { plan: Plan; feasibleStops: number } {
  const result = findExact(problem);
  if (!result) throw new InputError('no feasible plan satisfies the route locks');
  return result;
}
