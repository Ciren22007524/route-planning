import type { Problem } from './input.js';
import { checkLocks, readLocks } from './replan.js';
import { calculateSlack } from './slack.js';
import type { solve } from './solve.js';
import { validatePlan } from './validate.js';

export function preflight(problem: Problem, value: unknown, lockFile?: unknown) {
  const groups = lockFile === undefined ? [] : readLocks(problem, lockFile, true).groups;
  const validation = validatePlan(problem, value);
  if (!validation.valid) {
    return {
      status: 'blocked',
      validation,
      locks: { requestedGroups: groups.length, checked: false, issues: [] },
      review: null,
    };
  }

  const plan = value as ReturnType<typeof solve>;
  const lockIssues = checkLocks(plan, groups);
  const slack = calculateSlack(problem, plan);
  const review = {
    unassigned: plan.unassigned.map(stop => ({
      stopId: stop.stopId,
      shipmentId: stop.shipmentId,
      reason: typeof stop.reason === 'string' ? stop.reason : undefined,
    })),
    zeroDepartureSlackVehicles: slack.routes.filter(route => route.departureSlackSeconds === 0).map(route => route.vehicleId),
    zeroReturnSlackVehicles: slack.routes.filter(route => route.returnSlackSeconds === 0).map(route => route.vehicleId),
    zeroDownstreamSlackStops: slack.routes.flatMap(route =>
      route.stops.filter(stop => stop.downstreamSlackSeconds === 0).map(stop => ({
        vehicleId: route.vehicleId, stopId: stop.stopId, shipmentId: stop.shipmentId,
      }))),
  };
  const needsReview = Object.values(review).some(items => items.length > 0);
  const status = lockIssues.length ? 'blocked' : needsReview ? 'review' : 'clear';
  return { status, validation, locks: { requestedGroups: groups.length, checked: true, issues: lockIssues }, review };
}
