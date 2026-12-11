import { canServe, type Problem, type Settings } from './input.js';
import { exact } from './exact.js';
import { greedy, improve, repair, rebuild } from './heuristics.js';
import { comparePlans, minimizeWaiting, unassigned, type Plan } from './route.js';

function shortestFromDepot(travel: number[][], reverse: boolean): number[] {
  const distances = travel.map((_, i) => i === 0 ? 0 : Infinity);
  const visited = new Set<number>();
  for (let count = 0; count < travel.length; count++) {
    let closest = -1;
    for (let node = 0; node < travel.length; node++) {
      if (!visited.has(node) && (closest < 0 || distances[node] < distances[closest])) closest = node;
    }
    visited.add(closest);
    for (let node = 0; node < travel.length; node++) {
      if (visited.has(node)) continue;
      const edge = reverse ? travel[node][closest] : travel[closest][node];
      distances[node] = Math.min(distances[node], distances[closest] + edge);
    }
  }
  return distances;
}

const reasonMessages = {
  no_vehicle: '案例沒有可用車輛',
  no_eligible_vehicle: '沒有車輛符合此停靠點的承運資格',
  exceeds_vehicle_capacity: '重量超過所有符合承運資格車輛的載重上限',
  time_window_unreachable: '可載運的車輛皆無法在時間窗內開始服務',
  shift_return_unreachable: '可載運的車輛皆無法同時滿足時間窗與返倉期限',
  proven_infeasible: '窮舉證明此停靠點無法出現在任何可行路線',
  not_in_current_plan: '未排入目前方案',
};

function omittedStops(problem: Problem, plan: Plan, feasibleStops?: number) {
  const pending = unassigned(problem, plan);
  if (!pending.length) return [];
  const outbound = shortestFromDepot(problem.travel, false);
  const inbound = shortestFromDepot(problem.travel, true);
  return pending.map(index => {
    const stop = problem.stops[index];
    const eligible = problem.vehicles.filter(vehicle => canServe(vehicle, stop));
    const vehicles = eligible.filter(vehicle => vehicle.capacityGrams >= stop.weightGrams);
    // Relax the route to shortest paths and ignore every other stop's constraints.
    const starts = vehicles
      .filter(vehicle => outbound[index + 1] <= stop.windowEnd - vehicle.earliestDeparture)
      .map(vehicle => ({
        vehicle,
        time: Math.max(stop.windowStart, vehicle.earliestDeparture + outbound[index + 1]),
      }));
    let reason: keyof typeof reasonMessages = 'not_in_current_plan';
    if (!problem.vehicles.length) reason = 'no_vehicle';
    else if (!eligible.length) reason = 'no_eligible_vehicle';
    else if (!vehicles.length) reason = 'exceeds_vehicle_capacity';
    else if (!starts.length) reason = 'time_window_unreachable';
    else if (!starts.some(({ vehicle, time }) => {
      const remaining = vehicle.latestReturn - time;
      return stop.serviceSeconds <= remaining && inbound[index + 1] <= remaining - stop.serviceSeconds;
    })) reason = 'shift_return_unreachable';
    else if (feasibleStops !== undefined && !(feasibleStops & (1 << index))) reason = 'proven_infeasible';
    return { stopId: stop.id, shipmentId: stop.shipmentId, reason, message: reasonMessages[reason] };
  });
}

export function solve(problem: Problem, settings: Settings, replan?: { seed: Plan; reference: Plan }) {
  const started = performance.now();
  let plan: Plan;
  let feasibleStops: number | undefined;
  let iterations = 0;
  let ejection: { proposalsTested: number; ordersAdded: number } | undefined;
  let multiRepairResult: ReturnType<typeof rebuild>['stats'] | undefined;
  let terminationReason: string;
  if (settings.algorithm === 'exact') {
    ({ plan, feasibleStops } = exact(problem));
    terminationReason = 'optimal_proven';
  } else {
    plan = greedy(problem, replan?.seed);
    if (replan && comparePlans(replan.reference, plan) < 0) plan = replan.reference;
    terminationReason = 'no_feasible_insertion';
    if (settings.algorithm !== 'greedy') {
      const result = improve(problem, plan, settings);
      ({ plan, iterations } = result);
      terminationReason = result.reason;
      if (settings.ejectionBudget !== undefined) {
        const repaired = repair(problem, plan, settings.ejectionBudget);
        plan = repaired.plan;
        ejection = { proposalsTested: repaired.proposals, ordersAdded: repaired.ordersAdded };
      }
    }
  }
  if ('multiRepair' in settings && settings.multiRepair) {
    const result = rebuild(problem, plan, settings.multiRepair);
    plan = result.plan;
    multiRepairResult = result.stats;
  }
  if (settings.departurePolicy === 'minimize-waiting') plan = minimizeWaiting(problem, plan);
  const solveMilliseconds = performance.now() - started;
  return {
    depotId: problem.depotId,
    solver: { ...settings, iterationsExecuted: iterations, terminationReason, ejection, multiRepairResult },
    routes: plan.routes.map((route, i) => ({
      vehicleId: problem.vehicles[i].id,
      departure: route.order.length ? route.departure : null,
      returnTime: route.order.length ? route.returnTime : null,
      loadGrams: route.loadGrams,
      travelSeconds: route.travelSeconds,
      waitingSeconds: route.waitingSeconds,
      serviceSeconds: route.serviceSeconds,
      stops: route.visits.map(({ stopIndex, ...times }) => ({
        stopId: problem.stops[stopIndex].id,
        shipmentId: problem.stops[stopIndex].shipmentId,
        ...times,
      })),
    })),
    unassigned: omittedStops(problem, plan, feasibleStops),
    totals: {
      servedOrders: plan.served,
      unassignedOrders: problem.stops.length - plan.served,
      travelSeconds: plan.travel,
      waitingSeconds: plan.routes.reduce((sum, route) => sum + route.waitingSeconds, 0),
      serviceSeconds: plan.routes.reduce((sum, route) => sum + route.serviceSeconds, 0),
      vehiclesUsed: plan.routes.filter(route => route.order.length).length,
      solveMilliseconds,
    },
  };
}

export function benchmark(problem: Problem, configurations: Settings[]) {
  const results = configurations.map(settings => solve(problem, settings));
  const optimum = results.find(result => result.solver.terminationReason === 'optimal_proven');
  return {
    depotId: problem.depotId,
    stopCount: problem.stops.length,
    vehicleCount: problem.vehicles.length,
    optimum: optimum?.totals ?? null,
    runs: results.map(({ solver, totals }) => {
      const unassignedGap = optimum ? totals.unassignedOrders - optimum.totals.unassignedOrders : null;
      const travelGapSeconds = optimum && unassignedGap === 0 ? totals.travelSeconds - optimum.totals.travelSeconds : null;
      const travelGapPercent = optimum && travelGapSeconds !== null && optimum.totals.travelSeconds > 0
        ? 100 * (travelGapSeconds / optimum.totals.travelSeconds)
        : null;
      return { solver, totals, unassignedGap, travelGapSeconds, travelGapPercent };
    }),
  };
}
