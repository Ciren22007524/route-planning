export type Vehicle = {
  id: string; capacityGrams: number; earliestDeparture: number; latestReturn: number;
  capabilities?: string[];
};
export type Stop = {
  id: string;
  shipmentId?: string;
  weightGrams: number;
  windowStart: number;
  windowEnd: number;
  serviceSeconds: number;
  eligibleVehicleIds?: string[];
  requiredCapabilities?: string[];
};
export type RouteLocks = {
  vehicleByStop: Map<number, number>;
  groupsByVehicle: Map<number, { stops: number[]; preserveOrder: boolean }[]>;
};
export type Problem = {
  depotId: string;
  vehicles: Vehicle[];
  stops: Stop[];
  // Index 0 is the depot. Index i + 1 is stops[i].
  travel: number[][];
  locks?: RouteLocks;
};

export const algorithms = ['greedy', '2-opt', 'annealing', 'tabu', 'exact'] as const;
export type Algorithm = typeof algorithms[number];
export type DeparturePolicy = 'earliest' | 'minimize-waiting';
export type MultiRepairSettings = { iterations: number; removeCount: number; seed: number };
type SearchOptions = { iterations: number; ejectionBudget?: number; multiRepair?: MultiRepairSettings };
export type Settings = { departurePolicy?: DeparturePolicy } & (
  | { algorithm: 'greedy' }
  | { algorithm: 'exact' }
  | (SearchOptions & { algorithm: '2-opt' })
  | (SearchOptions & { algorithm: 'annealing'; seed: number; temperature: number; cooling: number })
  | (SearchOptions & { algorithm: 'tabu'; tenure: number })
);

export class InputError extends Error {}

function fail(path: string, message: string): never {
  throw new InputError(path + ': ' + message);
}

export function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'expected an object');
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'expected an array');
  return value;
}

function id(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(path, 'expected a non-empty string');
  return value;
}

export function integer(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(path, 'expected an integer in [' + min + ', ' + max + ']');
  }
  return value;
}

function unique(seen: Set<string>, value: string, path: string): void {
  if (seen.has(value)) fail(path, 'duplicate ID ' + JSON.stringify(value));
  seen.add(value);
}

export function optionalIds(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  const seen = new Set<string>();
  return array(value, path).map((entry, i) => {
    const location = path + '[' + i + ']';
    const key = id(entry, location);
    unique(seen, key, location);
    return key;
  });
}

export function canServe(vehicle: Vehicle, stop: Stop): boolean {
  return (!stop.eligibleVehicleIds || stop.eligibleVehicleIds.includes(vehicle.id)) &&
    (!stop.requiredCapabilities || stop.requiredCapabilities.every(capability => vehicle.capabilities?.includes(capability)));
}

function interval(start: number, end: number, path: string): void {
  if (end < start) fail(path, 'must be greater than or equal to the start');
}

export function parseProblem(value: unknown): Problem {
  const root = record(value, '$');
  const depotId = id(record(root.depot, '$.depot').id, '$.depot.id');
  const vehicleIds = new Set<string>();
  const vehicles = array(root.vehicles, '$.vehicles').map((item, i) => {
    const path = '$.vehicles[' + i + ']';
    const row = record(item, path);
    const vehicleId = id(row.id, path + '.id');
    unique(vehicleIds, vehicleId, path + '.id');
    const capacityGrams = integer(row.capacityGrams, path + '.capacityGrams');
    const earliestDeparture = integer(row.earliestDeparture, path + '.earliestDeparture');
    const latestReturn = integer(row.latestReturn, path + '.latestReturn');
    interval(earliestDeparture, latestReturn, path + '.latestReturn');
    const capabilities = optionalIds(row.capabilities, path + '.capabilities');
    return { id: vehicleId, capacityGrams, earliestDeparture, latestReturn, capabilities };
  });
  const nodes = new Set([depotId]);
  const shipmentIds = new Set<string>();
  const stops = array(root.stops, '$.stops').map((item, i) => {
    const path = '$.stops[' + i + ']';
    const row = record(item, path);
    const stopId = id(row.id, path + '.id');
    unique(nodes, stopId, path + '.id');
    const weightGrams = integer(row.weightGrams, path + '.weightGrams');
    const windowStart = integer(row.windowStart, path + '.windowStart');
    const windowEnd = integer(row.windowEnd, path + '.windowEnd');
    interval(windowStart, windowEnd, path + '.windowEnd');
    const serviceSeconds = integer(row.serviceSeconds, path + '.serviceSeconds');
    const shipmentId = row.shipmentId === undefined ? undefined : id(row.shipmentId, path + '.shipmentId');
    if (shipmentId !== undefined) unique(shipmentIds, shipmentId, path + '.shipmentId');
    const eligibleVehicleIds = optionalIds(row.eligibleVehicleIds, path + '.eligibleVehicleIds');
    const requiredCapabilities = optionalIds(row.requiredCapabilities, path + '.requiredCapabilities');
    return { id: stopId, weightGrams, windowStart, windowEnd, serviceSeconds, shipmentId, eligibleVehicleIds, requiredCapabilities };
  });

  const matrix = record(root.matrix, '$.matrix');
  const positions = new Map<string, number>();
  array(matrix.nodeIds, '$.matrix.nodeIds').forEach((item, i) => {
    const path = '$.matrix.nodeIds[' + i + ']';
    const node = id(item, path);
    if (!nodes.has(node)) fail(path, 'unknown node ' + JSON.stringify(node));
    if (positions.has(node)) fail(path, 'duplicate node ' + JSON.stringify(node));
    positions.set(node, i);
  });
  const order = Array.from(nodes, node => positions.get(node) ??
    fail('$.matrix.nodeIds', 'missing node ' + JSON.stringify(node)));
  const rows = array(matrix.seconds, '$.matrix.seconds');
  if (rows.length !== nodes.size) fail('$.matrix.seconds', 'expected ' + nodes.size + ' rows');
  let maxTravel = 0;
  const seconds = rows.map((item, i) => {
    const path = '$.matrix.seconds[' + i + ']';
    const row = array(item, path);
    if (row.length !== nodes.size) fail(path, 'expected ' + nodes.size + ' columns');
    return row.map((entry, j) => {
      const time = integer(entry, path + '[' + j + ']');
      maxTravel = Math.max(maxTravel, time);
      return time;
    });
  });

  // Bound sums used in scoring and reporting so integer comparisons stay exact.
  const travelBound = maxTravel * (stops.length + Math.min(stops.length, vehicles.length));
  if (!Number.isSafeInteger(travelBound)) fail('$.matrix.seconds', 'total travel bound exceeds safe integer range');
  const sum = (values: number[]) => values.reduce((total, value) => total + BigInt(value), 0n);
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  if (sum(stops.map(stop => stop.weightGrams)) > limit) fail('$.stops', 'total weight exceeds safe integer range');
  if (sum(stops.map(stop => stop.serviceSeconds)) > limit) fail('$.stops', 'total service exceeds safe integer range');
  if (sum(vehicles.map(v => v.latestReturn - v.earliestDeparture)) > limit) {
    fail('$.vehicles', 'total shift duration exceeds safe integer range');
  }
  return { depotId, vehicles, stops, travel: order.map(i => order.map(j => seconds[i][j])) };
}

export function parseSettings(value: unknown): Settings {
  const path = '$.settings';
  const row = record(value, path);
  const algorithm = row.algorithm as Algorithm;
  if (!algorithms.includes(algorithm)) fail(path + '.algorithm', 'expected ' + algorithms.join(', '));
  const departurePolicy = row.departurePolicy;
  if (departurePolicy !== undefined && departurePolicy !== 'earliest' && departurePolicy !== 'minimize-waiting') {
    fail(path + '.departurePolicy', 'expected earliest or minimize-waiting');
  }
  const departure: { departurePolicy?: DeparturePolicy } = departurePolicy === undefined ? {} : { departurePolicy };
  if (algorithm === 'greedy' || algorithm === 'exact') {
    if (row.multiRepair !== undefined) fail(path + '.multiRepair', 'expected a heuristic improvement algorithm');
    return { algorithm, ...departure };
  }
  const search: SearchOptions = { iterations: integer(row.iterations, path + '.iterations', 0, 1_000_000) };
  if (row.ejectionBudget !== undefined) {
    search.ejectionBudget = integer(row.ejectionBudget, path + '.ejectionBudget', 0, 1_000_000);
  }
  if (row.multiRepair !== undefined) {
    const repairPath = path + '.multiRepair';
    const repair = record(row.multiRepair, repairPath);
    search.multiRepair = {
      iterations: integer(repair.iterations, repairPath + '.iterations', 0, 1000),
      removeCount: integer(repair.removeCount, repairPath + '.removeCount', 2, 30),
      seed: integer(repair.seed, repairPath + '.seed', 0, 0xffffffff),
    };
  }
  if (algorithm === '2-opt') return { algorithm, ...departure, ...search };
  if (algorithm === 'tabu') return { algorithm, ...departure, ...search, tenure: integer(row.tenure, path + '.tenure', 1, 1_000_000) };
  const seed = integer(row.seed, path + '.seed', 0, 0xffffffff);
  const { temperature, cooling } = row;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature <= 0) {
    fail(path + '.temperature', 'expected a positive finite number');
  }
  if (typeof cooling !== 'number' || cooling <= 0 || cooling > 1 || !Number.isFinite(cooling)) {
    fail(path + '.cooling', 'expected a number in (0, 1]');
  }
  return { algorithm, ...departure, ...search, seed, temperature, cooling };
}

export function parseCase(value: unknown) {
  const root = record(value, '$');
  return { problem: parseProblem(root), settings: parseSettings(root.settings) };
}

export function parseComparison(value: unknown): Settings[] {
  const entries = array(value, '$.comparison');
  if (!entries.length) fail('$.comparison', 'expected at least one solver configuration');
  return entries.map((entry, i) => {
    try {
      return parseSettings(entry);
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      throw new InputError(error.message.replace('$.settings', '$.comparison[' + i + ']'));
    }
  });
}
