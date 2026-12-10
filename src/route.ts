import { canServe, type Problem } from './input.js';

export type Visit = {
  stopIndex: number;
  arrival: number;
  serviceStart: number;
  departure: number;
  waitingSeconds: number;
};

export type Route = {
  order: number[];
  visits: Visit[];
  departure: number;
  returnTime: number;
  loadGrams: number;
  travelSeconds: number;
  waitingSeconds: number;
  serviceSeconds: number;
};

export type Plan = { routes: Route[]; served: number; travel: number };
export const comparePlans = (a: Plan, b: Plan) => b.served - a.served || a.travel - b.travel;

export function evaluatePrefix(
  problem: Problem, vehicleIndex: number, order: number[],
  startingTime = problem.vehicles[vehicleIndex].earliestDeparture,
): Omit<Route, 'returnTime'> | null {
  const vehicle = problem.vehicles[vehicleIndex];
  let departure = startingTime;
  let previousNode = 0;
  let loadGrams = 0;
  let travelSeconds = 0;
  let waitingSeconds = 0;
  let serviceSeconds = 0;
  const visits: Visit[] = [];
  for (const stopIndex of order) {
    const stop = problem.stops[stopIndex];
    const nextNode = stopIndex + 1;
    const travel = problem.travel[previousNode][nextNode];
    loadGrams += stop.weightGrams;
    if (!canServe(vehicle, stop) || loadGrams > vehicle.capacityGrams || travel > vehicle.latestReturn - departure) return null;
    const arrival = departure + travel;
    const serviceStart = Math.max(arrival, stop.windowStart);
    if (serviceStart > stop.windowEnd || stop.serviceSeconds > vehicle.latestReturn - serviceStart) return null;
    departure = serviceStart + stop.serviceSeconds;
    const waiting = serviceStart - arrival;
    visits.push({ stopIndex, arrival, serviceStart, departure, waitingSeconds: waiting });
    travelSeconds += travel;
    waitingSeconds += waiting;
    serviceSeconds += stop.serviceSeconds;
    previousNode = nextNode;
  }
  return { order, visits, departure: startingTime, loadGrams, travelSeconds, waitingSeconds, serviceSeconds };
}

export function finishRoute(problem: Problem, vehicleIndex: number, prefix: Omit<Route, 'returnTime'>): Route | null {
  const lastVisit = prefix.visits.at(-1);
  if (!lastVisit) return { ...prefix, returnTime: prefix.departure };
  const travel = problem.travel[lastVisit.stopIndex + 1][0];
  if (travel > problem.vehicles[vehicleIndex].latestReturn - lastVisit.departure) return null;
  return { ...prefix, returnTime: lastVisit.departure + travel, travelSeconds: prefix.travelSeconds + travel };
}

export function satisfiesLocks(problem: Problem, vehicle: number, order: number[]): boolean {
  if (!problem.locks) return true;
  for (const stop of order) {
    const lockedVehicle = problem.locks.vehicleByStop.get(stop);
    if (lockedVehicle !== undefined && lockedVehicle !== vehicle) return false;
  }
  for (const group of problem.locks.groupsByVehicle.get(vehicle) ?? []) {
    let previous = -1;
    for (const stop of group.stops) {
      const position = order.indexOf(stop);
      if (position < 0 || (group.preserveOrder && position <= previous)) return false;
      previous = position;
    }
  }
  return true;
}

export function evaluateRoute(problem: Problem, vehicleIndex: number, order: number[]): Route | null {
  if (!satisfiesLocks(problem, vehicleIndex, order)) return null;
  const prefix = evaluatePrefix(problem, vehicleIndex, order);
  return prefix && finishRoute(problem, vehicleIndex, prefix);
}

export function makePlan(routes: Route[]): Plan {
  return {
    routes,
    served: routes.reduce((total, route) => total + route.order.length, 0),
    travel: routes.reduce((total, route) => total + route.travelSeconds, 0),
  };
}

export function emptyRoutes(problem: Problem): Route[] {
  return problem.vehicles.map((_, index) => evaluateRoute(problem, index, [])!);
}

export function unassigned(problem: Problem, plan: Plan): number[] {
  const assigned = new Set(plan.routes.flatMap(route => route.order));
  return problem.stops.map((_, i) => i).filter(i => !assigned.has(i));
}

export function insert(order: number[], at: number, stop: number): number[] {
  return [...order.slice(0, at), stop, ...order.slice(at)];
}

export function minimizeWaiting(problem: Problem, plan: Plan): Plan {
  const routes = plan.routes.map((route, vehicleIndex) => {
    if (!route.waitingSeconds) return route;
    let latest = problem.vehicles[vehicleIndex].latestReturn;
    let nextNode = 0;
    for (let i = route.order.length - 1; i >= 0; i--) {
      const stopIndex = route.order[i];
      const stop = problem.stops[stopIndex];
      const node = stopIndex + 1;
      latest = Math.min(stop.windowEnd, latest - problem.travel[node][nextNode] - stop.serviceSeconds);
      nextNode = node;
    }
    latest -= problem.travel[0][nextNode];
    // Increasing departure consumes waiting one second at a time until waiting is zero.
    const departure = Math.min(latest, route.departure + route.waitingSeconds);
    const prefix = evaluatePrefix(problem, vehicleIndex, route.order, departure);
    const adjusted = prefix && finishRoute(problem, vehicleIndex, prefix);
    if (!adjusted) throw new Error('Calculated an infeasible departure for vehicle ' + problem.vehicles[vehicleIndex].id);
    return adjusted;
  });
  return makePlan(routes);
}
