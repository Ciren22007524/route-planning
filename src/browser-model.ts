import { simulateDelays } from './delay.js';
import type { Problem } from './input.js';
import { calculateSlack } from './slack.js';
import type { solve } from './solve.js';

export type Plan = ReturnType<typeof solve>;
type Delay = ReturnType<typeof simulateDelays>['scenarios'][number];

export type Visit = Plan['routes'][number]['stops'][number] & {
  secondsUntilLate?: number;
  lateSeconds?: number;
};

export type Timeline = {
  label: string;
  totals: Plan['totals'];
  unassigned: Plan['unassigned'];
  routes: {
    vehicleId: string; departure: number | null; returnTime: number | null; returnSlack: number | null;
    returnLate?: number; stops: Visit[];
  }[];
};

export function toTimeline(problem: Problem, plan: Plan, label: string, delay?: Delay): Timeline {
  const slack = new Map(calculateSlack(problem, plan).routes.map(route => [route.vehicleId, route]));
  const affected = new Map(delay?.routes.map(route => [route.vehicleId, route]));
  const routes = plan.routes.map(route => {
    const margins = slack.get(route.vehicleId)!;
    const change = affected.get(route.vehicleId);
    return {
      vehicleId: route.vehicleId,
      departure: change?.departure ?? route.departure,
      returnTime: change?.returnTime ?? route.returnTime,
      returnSlack: change ? Math.max(0, change.latestReturn - change.returnTime) : margins.returnSlackSeconds,
      returnLate: change?.returnLateSeconds,
      stops: route.stops.map((visit, index) => {
        const changed = change?.stops[index];
        return changed ? {
          ...visit, arrival: changed.arrival, serviceStart: changed.serviceStart, departure: changed.departure,
          waitingSeconds: changed.serviceStart - changed.arrival, lateSeconds: changed.windowLateSeconds,
        } : { ...visit, secondsUntilLate: margins.stops[index].downstreamSlackSeconds };
      }),
    };
  });
  return { label, routes, totals: plan.totals, unassigned: plan.unassigned };
}

export function timeScale(views: Timeline[]) {
  let start = Infinity;
  let end = 0;
  for (const view of views) {
    for (const route of view.routes) {
      if (route.departure !== null) start = Math.min(start, route.departure);
      if (route.returnTime !== null) end = Math.max(end, route.returnTime);
    }
  }
  if (!Number.isFinite(start)) start = 0;
  if (end === start) return start > 0 ? { start: start - 1, end } : { start, end: 1 };
  return { start, end };
}
