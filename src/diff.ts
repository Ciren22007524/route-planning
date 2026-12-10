import type { Problem, Stop } from './input.js';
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
  return comparePlanVersions(problem.stops.map(stop => ({ previous: stop, current: stop })), before, after);
}

export function comparePlanVersions(
  orders: { previous?: Stop; current?: Stop }[], before: Plan, after: Plan,
) {
  const oldVisits = visits(before);
  const newVisits = visits(after);
  const changes = orders.flatMap(({ previous, current }) => {
    const stop = current ?? previous!;
    const from = previous ? oldVisits.get(previous.id) ?? null : null;
    const to = current ? newVisits.get(current.id) ?? null : null;
    const fields: string[] = [];
    if (!previous) fields.push('added');
    else if (!current) fields.push('removed');
    else if (previous.id !== current.id) fields.push('stopId');
    if (from && to) {
      for (const field of ['vehicleId', 'sequence', 'arrival', 'serviceStart', 'departure'] as const) {
        if (from[field] !== to[field]) fields.push(field);
      }
    } else if (from || to) {
      fields.push(to ? 'assigned' : 'unassigned');
    }
    return fields.length ? [{
      stopId: stop.id, shipmentId: stop.shipmentId, fields, before: from, after: to,
      ...(previous && current && previous.id !== current.id ? { previousStopId: previous.id } : {}),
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
