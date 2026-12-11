import type { Problem } from './input.js';
import type { solve } from './solve.js';
import { readValidatedPlan } from './validate.js';

export function reportSlack(problem: Problem, value: unknown) {
  return calculateSlack(problem, readValidatedPlan(problem, value));
}

export function calculateSlack(problem: Problem, plan: ReturnType<typeof solve>) {
  const stops = new Map(problem.stops.map((stop, index) => [stop.id, { stop, node: index + 1 }]));
  const vehicles = new Map(problem.vehicles.map(vehicle => [vehicle.id, vehicle]));
  const routes = plan.routes.map(route => {
    const vehicle = vehicles.get(route.vehicleId)!;
    let latest = vehicle.latestReturn;
    let nextNode = 0;
    const visits = route.stops.slice().reverse().map(visit => {
      const { stop, node } = stops.get(visit.stopId)!;
      latest = Math.min(stop.windowEnd, latest - problem.travel[node][nextNode] - stop.serviceSeconds);
      nextNode = node;
      return {
        stopId: visit.stopId,
        shipmentId: visit.shipmentId,
        serviceStart: visit.serviceStart,
        windowEnd: stop.windowEnd,
        latestServiceStart: latest,
        windowSlackSeconds: stop.windowEnd - visit.serviceStart,
        downstreamSlackSeconds: latest - visit.serviceStart,
      };
    }).reverse();
    return {
      vehicleId: route.vehicleId,
      departureSlackSeconds: route.departure === null ? null : latest - problem.travel[0][nextNode] - route.departure,
      returnSlackSeconds: route.returnTime === null ? null : vehicle.latestReturn - route.returnTime,
      stops: visits,
    };
  });
  return {
    routes,
    totals: {
      routesWithZeroDepartureSlack: routes.filter(route => route.departureSlackSeconds === 0).length,
      routesWithZeroReturnSlack: routes.filter(route => route.returnSlackSeconds === 0).length,
      stopsWithZeroDownstreamSlack: routes.reduce((sum, route) =>
        sum + route.stops.filter(stop => stop.downstreamSlackSeconds === 0).length, 0),
    },
  };
}
