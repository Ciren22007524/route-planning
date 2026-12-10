import { InputError, integer, parseComparison, parseProblem, record, type Settings } from './input.js';
import { exactStopsLimit, exactVehiclesLimit } from './exact.js';
import { seededRandom } from './random.js';
import { benchmark } from './solve.js';

type Generation = { seed: number; stopCount: number; vehicleCount: number };
const defaultComparison: Settings[] = [
  { algorithm: 'greedy' },
  { algorithm: '2-opt', iterations: 30 },
  { algorithm: 'annealing', iterations: 3000, seed: 42, temperature: 300, cooling: 0.999 },
  { algorithm: 'tabu', iterations: 40, tenure: 6 },
];

function parseGeneration(value: unknown): Generation {
  const path = '$.generation';
  const options = record(value, path);
  return {
    seed: integer(options.seed, path + '.seed', 0, 0xffffffff),
    stopCount: integer(options.stopCount, path + '.stopCount', 1, 200),
    vehicleCount: integer(options.vehicleCount, path + '.vehicleCount', 1, 30),
  };
}

function generateCase(options: Generation, comparison: Settings[]) {
  const random = seededRandom(options.seed);
  const pick = (count: number) => Math.floor(random() * count);
  const depot = { id: 'D' };
  const stops = Array.from({ length: options.stopCount }, (_, i) => {
    const windowStart = pick(11) * 300;
    return {
      id: 'S' + (i + 1),
      shipmentId: 'synthetic-' + options.seed + '-' + (i + 1),
      weightGrams: 500 + pick(7) * 250,
      windowStart,
      windowEnd: windowStart + 900 + pick(11) * 180,
      serviceSeconds: 45 + pick(6) * 15,
    };
  });
  const averageLoad = Math.ceil(options.stopCount * 1250 / options.vehicleCount);
  const vehicles = Array.from({ length: options.vehicleCount }, (_, i) => ({
    id: 'van-' + (i + 1),
    capacityGrams: Math.max(1800, averageLoad + (pick(7) - 3) * 250),
    earliestDeparture: pick(5) * 60,
    latestReturn: 4800 + pick(7) * 180,
  }));
  const positions = [{ x: 16, y: 16 }, ...stops.map(() => ({ x: pick(33), y: pick(33) }))];
  const seconds = positions.map((from, i) => positions.map((to, j) => {
    if (i === j) return 0;
    const east = to.x - from.x;
    const north = to.y - from.y;
    return 15 * (Math.abs(east) + Math.abs(north)) + 6 * Math.max(0, east) + 1;
  }));
  return {
    depot, stops, vehicles, settings: comparison[0], comparison,
    matrix: { nodeIds: [depot.id, ...stops.map(stop => stop.id)], seconds },
  };
}

function parseOptions(value: unknown) {
  const root = record(value, '$');
  const generation = parseGeneration(root.generation);
  const comparison = root.comparison === undefined ? defaultComparison : parseComparison(root.comparison);
  const exactIndex = comparison.findIndex(settings => settings.algorithm === 'exact');
  if (exactIndex >= 0 && (generation.stopCount > exactStopsLimit || generation.vehicleCount > exactVehiclesLimit)) {
    throw new InputError('$.comparison[' + exactIndex + ']: generated cases exceed the exact solver size limit');
  }
  return { root, generation, comparison };
}

export function generate(value: unknown) {
  const { generation, comparison } = parseOptions(value);
  return generateCase(generation, comparison);
}

function timings(samples: number[]) {
  const ordered = samples.slice().sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  const median = ordered.length % 2 === 0 ? (ordered[middle - 1] + ordered[middle]) / 2 : ordered[middle];
  return { median, p95: ordered[Math.ceil(ordered.length * 0.95) - 1] };
}

export function batch(value: unknown) {
  const { root, generation, comparison } = parseOptions(value);
  const caseCount = root.caseCount === undefined ? 5 : integer(root.caseCount, '$.caseCount', 1, 100);
  const repeats = root.repeats === undefined ? 3 : integer(root.repeats, '$.repeats', 1, 30);
  if (caseCount * repeats * comparison.length > 3000) {
    throw new InputError('$.comparison: batch supports at most 3000 total solver runs');
  }

  const repeatedSettings = Array.from({ length: repeats }, () => comparison).flat();
  const cases = Array.from({ length: caseCount }, (_, index) => {
    const seed = (generation.seed + index) >>> 0;
    const problem = parseProblem(generateCase({ ...generation, seed }, comparison));
    const result = benchmark(problem, repeatedSettings);
    const runs = comparison.map((_, configuration) => {
      const samples = result.runs.filter((_, position) => position % comparison.length === configuration);
      const first = samples[0];
      return {
        solver: first.solver,
        servedOrders: first.totals.servedOrders,
        travelSeconds: first.totals.travelSeconds,
        unassignedGap: first.unassignedGap,
        travelGapSeconds: first.travelGapSeconds,
        solveMilliseconds: samples.map(sample => sample.totals.solveMilliseconds),
      };
    });
    return { seed, runs };
  });

  const summary = comparison.map((settings, index) => {
    const runs = cases.map(entry => entry.runs[index]);
    const served = runs.reduce((sum, run) => sum + run.servedOrders, 0);
    const travel = runs.reduce((sum, run) => sum + run.travelSeconds, 0);
    return {
      settings,
      servedOrders: served,
      totalOrders: caseCount * generation.stopCount,
      servedRate: served / (caseCount * generation.stopCount),
      travelSeconds: travel,
      solveMilliseconds: timings(runs.flatMap(run => run.solveMilliseconds)),
    };
  });
  return { generation, caseCount, repeats, cases, summary };
}
