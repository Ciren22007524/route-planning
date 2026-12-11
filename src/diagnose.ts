import { InputError, integer, parseCase, parseProblem, record } from './input.js';
import { solve } from './solve.js';

type Result = ReturnType<typeof solve>;

function summary(result: Result, stopCount: number) {
  const { servedOrders, unassignedOrders, travelSeconds } = result.totals;
  return {
    servedOrders, unassignedOrders, travelSeconds,
    servedRate: stopCount ? servedOrders / stopCount : null,
    unassigned: result.unassigned.map(stop => ({
      ...stop,
      evidence: stop.reason === 'not_in_current_plan' ? 'observed_in_run' : 'proven_infeasible',
    })),
  };
}

export function prepareDiagnosis(value: unknown) {
  const root = record(value, '$');
  const { problem, settings } = parseCase(root);
  if (!Array.isArray(root.scenarios) || root.scenarios.length < 1 || root.scenarios.length > 50) {
    throw new InputError('$.scenarios: expected 1 to 50 scenarios');
  }
  const names = new Set<string>();
  const scenarios = root.scenarios.map((entry, index) => {
    const path = '$.scenarios[' + index + ']';
    const row = record(entry, path);
    if (typeof row.name !== 'string' || !row.name.trim() || names.has(row.name)) {
      throw new InputError(path + '.name: expected a unique non-empty name');
    }
    names.add(row.name);
    const vehicles = problem.vehicles.slice();
    const stops = problem.stops.slice();
    if (row.type === 'add_vehicle') {
      vehicles.push(record(row.vehicle, path + '.vehicle') as typeof vehicles[number]);
    } else if (row.type === 'extend_shift') {
      const index = vehicles.findIndex(vehicle => vehicle.id === row.vehicleId);
      if (index < 0) throw new InputError(path + '.vehicleId: unknown vehicle');
      const vehicle = vehicles[index];
      const seconds = integer(row.seconds, path + '.seconds', 1, Number.MAX_SAFE_INTEGER - vehicle.latestReturn);
      vehicles[index] = { ...vehicle, latestReturn: vehicle.latestReturn + seconds };
    } else if (row.type === 'widen_window') {
      const index = stops.findIndex(stop => stop.id === row.stopId);
      if (index < 0) throw new InputError(path + '.stopId: unknown stop');
      const stop = stops[index];
      const windowStart = integer(row.windowStart, path + '.windowStart', 0, stop.windowStart);
      const windowEnd = integer(row.windowEnd, path + '.windowEnd', stop.windowEnd);
      if (windowStart === stop.windowStart && windowEnd === stop.windowEnd) {
        throw new InputError(path + ': expected a wider window');
      }
      stops[index] = { ...stop, windowStart, windowEnd };
    } else {
      throw new InputError(path + '.type: expected add_vehicle, extend_shift, or widen_window');
    }
    try {
      const caseValue = { ...root, vehicles, stops };
      return { name: row.name, type: row.type, caseValue, problem: parseProblem(caseValue) };
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      const addedVehiclePath = '$.vehicles[' + problem.vehicles.length + ']';
      const location = error.message.startsWith(addedVehiclePath)
        ? error.message.replace(addedVehiclePath, path + '.vehicle')
        : path + ' (' + error.message + ')';
      throw new InputError(location);
    }
  });

  return { problem, settings, scenarios };
}

export function diagnose(value: unknown) {
  const { problem, settings, scenarios } = prepareDiagnosis(value);
  const baseline = summary(solve(problem, settings), problem.stops.length);
  const baselinePending = new Set(baseline.unassigned.map(stop => stop.stopId));
  return {
    settings,
    baseline,
    scenarios: scenarios.map(scenario => {
      const result = summary(solve(scenario.problem, settings), problem.stops.length);
      const pending = new Set(result.unassigned.map(stop => stop.stopId));
      return {
        name: scenario.name,
        type: scenario.type,
        ...result,
        servedOrdersDelta: result.servedOrders - baseline.servedOrders,
        newlyAssigned: [...baselinePending].filter(stopId => !pending.has(stopId)),
        newlyUnassigned: [...pending].filter(stopId => !baselinePending.has(stopId)),
      };
    }),
  };
}
