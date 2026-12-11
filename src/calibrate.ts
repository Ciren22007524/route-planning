import type { reviewActuals } from './actuals.js';
import { comparePlanVersions } from './diff.js';
import { InputError, integer, parseProblem, parseSettings, record, type Problem } from './input.js';
import { readLocks } from './replan.js';
import { findWitness } from './revise.js';
import { calculateSlack } from './slack.js';
import { solve } from './solve.js';

type Plan = ReturnType<typeof solve>;
type Version = { id: string; caseValue: Record<string, unknown>; problem: Problem; plan: Plan; locks: unknown };
type Actuals = ReturnType<typeof reviewActuals>;

function options(value: unknown) {
  const input = record(value, '$.calibration');
  const allowDecrease = input.allowDecrease === undefined ? false : input.allowDecrease;
  if (typeof allowDecrease !== 'boolean') throw new InputError('$.calibration.allowDecrease: expected a boolean');
  return {
    minSamples: integer(input.minSamples === undefined ? 2 : input.minSamples, '$.calibration.minSamples', 1, 100),
    percentile: integer(input.percentile === undefined ? 75 : input.percentile, '$.calibration.percentile', 1, 100),
    allowDecrease,
  };
}

function addSample<K>(samples: Map<K, number[]>, key: K, value: number) {
  const values = samples.get(key);
  if (values) values.push(value);
  else samples.set(key, [value]);
}

function summarize(problem: Problem, plan: Plan) {
  const margins = calculateSlack(problem, plan);
  return {
    servedOrders: plan.totals.servedOrders,
    unassignedOrders: plan.totals.unassignedOrders,
    servedRate: problem.stops.length ? plan.totals.servedOrders / problem.stops.length : null,
    zeroDownstreamSlackStops: margins.routes.flatMap(route =>
      route.stops.filter(stop => stop.downstreamSlackSeconds === 0).map(stop => stop.stopId)),
    returns: plan.routes.map(route => ({ vehicleId: route.vehicleId, returnTime: route.returnTime })),
  };
}

export function calibrate(version: Version, actuals: Actuals, input: unknown = {}) {
  if (actuals.versionId !== version.id) throw new InputError('實績與校正版本不符。');
  const settings = parseSettings(version.plan.solver);
  const calibration = options(input);
  const { problem } = version;
  const nodes = [problem.depotId, ...problem.stops.map(stop => stop.id)];
  const positions = new Map(nodes.map((id, index) => [id, index]));
  const travelSamples = new Map<string, { fromNodeId: string; toNodeId: string; seconds: number[] }>();
  const serviceSamples = new Map<string, number[]>();
  for (const run of actuals.runs) {
    for (const leg of run.legs) {
      const { fromNodeId, toNodeId, actualSeconds } = leg;
      const key = JSON.stringify([fromNodeId, toNodeId]);
      const group = travelSamples.get(key);
      if (group) group.seconds.push(actualSeconds);
      else travelSamples.set(key, { fromNodeId, toNodeId, seconds: [actualSeconds] });
    }
    for (const stop of run.stops) {
      if (stop.actualVehicleId === stop.vehicleId && stop.actualServiceStart !== null && stop.actualDeparture !== null) {
        addSample(serviceSamples, stop.stopId, stop.actualDeparture - stop.actualServiceStart);
      }
    }
  }

  function proposal(seconds: number[], originalSeconds: number) {
    const values = seconds.slice().sort((a, b) => a - b);
    const observedSeconds = values[Math.ceil(values.length * calibration.percentile / 100) - 1];
    let candidateSeconds = originalSeconds;
    let status: 'applied' | 'insufficient_samples' | 'decrease_disabled' | 'unchanged' = 'unchanged';
    if (values.length < calibration.minSamples) status = 'insufficient_samples';
    else if (observedSeconds < originalSeconds && !calibration.allowDecrease) status = 'decrease_disabled';
    else if (observedSeconds !== originalSeconds) {
      status = 'applied';
      candidateSeconds = observedSeconds;
    }
    return { samples: values.length, originalSeconds, observedSeconds, candidateSeconds, status };
  }

  const seconds = problem.travel.map(row => row.slice());
  const travel = [...travelSamples.values()].map(({ fromNodeId, toNodeId, seconds: samples }) => {
    const from = positions.get(fromNodeId)!;
    const to = positions.get(toNodeId)!;
    const change = proposal(samples, seconds[from][to]);
    seconds[from][to] = change.candidateSeconds;
    return { fromNodeId, toNodeId, ...change };
  });
  const service = problem.stops.flatMap(stop => {
    const samples = serviceSamples.get(stop.id);
    return samples ? [{ stopId: stop.id, shipmentId: stop.shipmentId, ...proposal(samples, stop.serviceSeconds) }] : [];
  });
  const serviceByStop = new Map(service.map(item => [item.stopId, item.candidateSeconds]));
  const candidateCase = {
    ...version.caseValue, settings,
    stops: problem.stops.map(stop => ({ ...stop, serviceSeconds: serviceByStop.get(stop.id) ?? stop.serviceSeconds })),
    matrix: { nodeIds: nodes, seconds },
  };

  const locks = readLocks(problem, { locks: version.locks }, true);
  const projected = new Map(version.plan.routes.map(route =>
    [route.vehicleId, route.stops.map(stop => positions.get(stop.stopId)! - 1)] as const));
  function solveWithLocks(inputProblem: Problem) {
    if (!locks.groups.length) return { status: 'feasible' as const, plan: solve(inputProblem, settings) };
    const constrained = { ...inputProblem, locks: locks.rules };
    const witness = findWitness(constrained, inputProblem.vehicles.map(vehicle => projected.get(vehicle.id) ?? []));
    if (!witness.feasible) return { status: witness.reason, plan: null };
    return { status: 'feasible' as const, plan: solve(constrained, settings, { seed: witness.seed, reference: witness.plan }) };
  }

  const next = parseProblem(candidateCase);
  const baseline = solveWithLocks(problem);
  if (!baseline.plan) throw new Error('A verified source plan must be feasible with its recorded locks');
  const candidate = solveWithLocks(next);
  return {
    versionId: version.id,
    calibration, settings, locks: locks.groups,
    travel, service,
    baseline: { plan: baseline.plan, summary: summarize(problem, baseline.plan) },
    candidate: {
      ...candidate, case: candidateCase,
      summary: candidate.plan ? summarize(next, candidate.plan) : null,
    },
    diff: candidate.plan
      ? comparePlanVersions(problem.stops.map((previous, index) => ({ previous, current: next.stops[index] })), baseline.plan, candidate.plan)
      : null,
  };
}
