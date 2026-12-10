import type { Problem } from './input.js';
import type { solve } from './solve.js';
import { readValidatedPlan } from './validate.js';

type Plan = ReturnType<typeof solve>;

function visits(plan: Plan) {
  return new Map(plan.routes.flatMap(route => route.stops.map((stop, index) => [stop.stopId, {
    vehicleId: route.vehicleId,
    sequence: index + 1,
    arrival: stop.arrival,
    serviceStart: stop.serviceStart,
    departure: stop.departure,
  }] as const)));
}

export function diffPlans(problem: Problem, original: unknown, revised: unknown) {
  const before = readValidatedPlan(problem, original, 'before');
  const after = readValidatedPlan(problem, revised, 'after');
  const oldVisits = visits(before);
  const newVisits = visits(after);
  const changes = problem.stops.flatMap(stop => {
    const from = oldVisits.get(stop.id) ?? null;
    const to = newVisits.get(stop.id) ?? null;
    const fields = [];
    if (from && to) {
      for (const field of ['vehicleId', 'sequence', 'arrival', 'serviceStart', 'departure'] as const) {
        if (from[field] !== to[field]) fields.push(field);
      }
    } else if (from || to) {
      fields.push(to ? 'assigned' : 'unassigned');
    }
    return fields.length ? [{
      stopId: stop.id, shipmentId: stop.shipmentId, fields, before: from, after: to,
      arrivalDeltaSeconds: from && to ? to.arrival - from.arrival : null,
    }] : [];
  });
  return {
    changes,
    totalsDelta: {
      servedOrders: after.totals.servedOrders - before.totals.servedOrders,
      unassignedOrders: after.totals.unassignedOrders - before.totals.unassignedOrders,
      vehiclesUsed: after.totals.vehiclesUsed - before.totals.vehiclesUsed,
      travelSeconds: after.totals.travelSeconds - before.totals.travelSeconds,
      waitingSeconds: after.totals.waitingSeconds - before.totals.waitingSeconds,
    },
  };
}
