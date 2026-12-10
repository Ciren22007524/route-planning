import { csvError, parseActuals, type ActualRoute, type ActualStop } from './actual-csv.js';
import type { Problem } from './input.js';
import type { solve } from './solve.js';

type Plan = ReturnType<typeof solve>;
type Version = { id: string; problem: Problem; plan: Plan };
type Observation = ActualStop & { matchedId?: string };
type Run = { routes: Map<string, ActualRoute>; stops: Map<string, Map<number, Observation>>; identities: Set<string> };

function delta(actual: number | null, planned: number | null) {
  return actual === null || planned === null ? null : actual - planned;
}
function late(actual: number | null, deadline: number | undefined) {
  return actual === null || deadline === undefined ? null : Math.max(0, actual - deadline);
}

export function reviewActuals(version: Version, csv: string) {
  const { problem, plan } = version;
  const knownStops = new Map(problem.stops.map(stop => [stop.id, stop]));
  const shipments = new Map(problem.stops.flatMap(stop => stop.shipmentId === undefined ? [] : [[stop.shipmentId, stop] as const]));
  const vehicles = new Map(problem.vehicles.map(vehicle => [vehicle.id, vehicle]));
  const plannedRoutes = new Map(plan.routes.map(route => [route.vehicleId, route]));
  const plannedStops = new Map(plan.routes.flatMap(route => route.stops.map((stop, index) =>
    [stop.stopId, { stop, route, index }] as const)));
  const runs = new Map<string, Run>();
  for (const row of parseActuals(csv, version.id)) {
    let run = runs.get(row.runId);
    if (!run) {
      if (runs.size >= 100) csvError(row.line, '一份報告最多可包含 100 個批次。');
      run = { routes: new Map(), stops: new Map(), identities: new Set() };
      runs.set(row.runId, run);
    }
    if (row.type === 'route') {
      if (run.routes.has(row.vehicleId)) csvError(row.line, '此批次的車輛路線重複。');
      run.routes.set(row.vehicleId, row);
      continue;
    }
    const byShipment = row.shipmentId ? shipments.get(row.shipmentId) : undefined;
    const byStop = row.stopId ? knownStops.get(row.stopId) : undefined;
    if (row.shipmentId && row.stopId && byShipment !== byStop) csvError(row.line, 'shipment_id 與 stop_id 對應不同。');
    const matchedId = (byShipment ?? byStop)?.id;
    const identity = JSON.stringify(matchedId !== undefined ? ['matched', matchedId]
      : row.shipmentId ? ['shipment', row.shipmentId] : ['stop', row.stopId]);
    if (run.identities.has(identity)) csvError(row.line, '此批次的託運單或停靠點重複。');
    run.identities.add(identity);
    let sequence = run.stops.get(row.vehicleId);
    if (!sequence) {
      sequence = new Map();
      run.stops.set(row.vehicleId, sequence);
    }
    if (sequence.has(row.sequence)) csvError(row.line, '此批次同一車輛的停靠序號重複。');
    sequence.set(row.sequence, { ...row, matchedId });
  }

  const legTotals = new Map<string, {
    fromNodeId: string; toNodeId: string; samples: number; slowerRuns: string[]; maxExtraSeconds: number;
  }>();
  const reports = [...runs].map(([runId, run]) => {
    const observations = [...run.stops.values()].flatMap(rows => [...rows.values()]);
    const observedStops = new Map(observations.flatMap(row => row.matchedId !== undefined ? [[row.matchedId, row] as const] : []));
    const routeIds = new Set([
      ...plan.routes.filter(route => route.departure !== null).map(route => route.vehicleId),
      ...run.routes.keys(), ...run.stops.keys(),
    ]);
    const legs: {
      vehicleId: string; fromNodeId: string; toNodeId: string; plannedSeconds: number; actualSeconds: number; deltaSeconds: number;
    }[] = [];
    function leg(vehicleId: string, fromNodeId: string, toNodeId: string, plannedSeconds: number, start: number | null, end: number | null) {
      if (start === null || end === null) return;
      const actualSeconds = end - start;
      const delay = actualSeconds - plannedSeconds;
      legs.push({ vehicleId, fromNodeId, toNodeId, plannedSeconds, actualSeconds, deltaSeconds: delay });
      const key = JSON.stringify([fromNodeId, toNodeId]);
      const total = legTotals.get(key) ?? { fromNodeId, toNodeId, samples: 0, slowerRuns: [], maxExtraSeconds: 0 };
      total.samples++;
      if (delay > 0 && total.slowerRuns.at(-1) !== runId) total.slowerRuns.push(runId);
      total.maxExtraSeconds = Math.max(total.maxExtraSeconds, delay);
      legTotals.set(key, total);
    }
    const routes = [...routeIds].map(vehicleId => {
      const route = plannedRoutes.get(vehicleId);
      const vehicle = vehicles.get(vehicleId);
      const actual = run.routes.get(vehicleId);
      const sequence = run.stops.get(vehicleId);
      const departure = actual?.departure ?? null;
      const returnTime = actual?.returnTime ?? null;
      let lastTime = departure;
      const visits = [...(sequence?.values() ?? [])].sort((a, b) => a.sequence - b.sequence);
      for (const row of visits) {
        if (actual?.stopCount != null && row.sequence > actual.stopCount) csvError(row.line, '實績序號超過 route 的 stop_count。');
        const firstTime = (row.arrival ?? row.serviceStart ?? row.departure)!;
        if (lastTime !== null && firstTime < lastTime) csvError(row.line, '時間早於此車上一個已記錄的事件。');
        lastTime = row.departure ?? row.serviceStart ?? row.arrival;
        const scheduled = row.matchedId === undefined ? undefined : plannedStops.get(row.matchedId);
        if (!scheduled || scheduled.route.vehicleId !== vehicleId) continue;
        const previous = scheduled.route.stops[scheduled.index - 1];
        const actualPrevious = sequence?.get(row.sequence - 1);
        if (!previous && row.sequence === 1) {
          leg(vehicleId, problem.depotId, scheduled.stop.stopId, scheduled.stop.arrival - route!.departure!, departure, row.arrival);
        } else if (previous && actualPrevious?.matchedId === previous.stopId) {
          leg(vehicleId, previous.stopId, scheduled.stop.stopId, scheduled.stop.arrival - previous.departure,
            actualPrevious.departure, row.arrival);
        }
      }
      if (actual && returnTime !== null && lastTime !== null && returnTime < lastTime) csvError(actual.line, '返倉早於此車上一個已記錄的事件。');
      const lastPlanned = route?.stops.at(-1);
      const final = visits.at(-1);
      if (lastPlanned && final?.matchedId === lastPlanned.stopId && final.sequence === actual?.stopCount) {
        leg(vehicleId, lastPlanned.stopId, problem.depotId, route!.returnTime! - lastPlanned.departure, final.departure, returnTime);
      }
      return {
        vehicleId, plannedDeparture: route?.departure ?? null, actualDeparture: departure,
        plannedReturn: route?.returnTime ?? null, actualReturn: returnTime,
        departureDeltaSeconds: delta(departure, route?.departure ?? null),
        returnDeltaSeconds: delta(returnTime, route?.returnTime ?? null),
        returnLateSeconds: late(returnTime, vehicle?.latestReturn),
      };
    });
    const stops = [...plannedStops].map(([stopId, { stop, route }]) => {
      const observed = observedStops.get(stopId);
      const arrival = observed?.arrival ?? null;
      const start = observed?.serviceStart ?? null;
      const departure = observed?.departure ?? null;
      const service = start === null || departure === null ? null : departure - start;
      return {
        stopId, shipmentId: stop.shipmentId, vehicleId: route.vehicleId, actualVehicleId: observed?.vehicleId ?? null,
        observed: Boolean(observed),
        plannedArrival: stop.arrival, actualArrival: arrival,
        plannedServiceStart: stop.serviceStart, actualServiceStart: start,
        plannedDeparture: stop.departure, actualDeparture: departure,
        arrivalDeltaSeconds: delta(arrival, stop.arrival),
        serviceDeltaSeconds: delta(service, stop.departure - stop.serviceStart),
        windowLateSeconds: late(start, knownStops.get(stopId)?.windowEnd),
      };
    });
    const unmatched = observations.filter(row => row.matchedId === undefined || !plannedStops.has(row.matchedId))
      .map(row => ({
        line: row.line, vehicleId: row.vehicleId, shipmentId: row.shipmentId || null, stopId: row.matchedId ?? (row.stopId || null),
        reason: row.matchedId === undefined ? 'unknown_stop' : 'not_in_plan',
      }));
    return {
      runId, stops, routes, legs, unmatched,
      totals: {
        missingStops: stops.filter(stop => !stop.observed).length,
        missingReturns: routes.filter(route => route.plannedReturn !== null && route.actualReturn === null).length,
        arrivalsAfterPlan: stops.filter(stop => (stop.arrivalDeltaSeconds ?? 0) > 0).length,
        lateWindows: stops.filter(stop => (stop.windowLateSeconds ?? 0) > 0).length,
        serviceOverruns: stops.filter(stop => (stop.serviceDeltaSeconds ?? 0) > 0).length,
        lateReturns: routes.filter(route => (route.returnLateSeconds ?? 0) > 0).length,
        vehicleChanges: stops.filter(stop => stop.actualVehicleId !== null && stop.actualVehicleId !== stop.vehicleId).length,
      },
    };
  });

  return { versionId: version.id, runs: reports, repeatedSlowLegs: [...legTotals.values()].filter(leg => leg.slowerRuns.length >= 2) };
}
