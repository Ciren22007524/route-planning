import { seededRandom } from './random.js';
import type { MultiRepairSettings, Problem, Settings } from './input.js';
import { comparePlans, emptyRoutes, evaluateRoute, insert, makePlan, unassigned, type Plan, type Route } from './route.js';

type Change = { vehicle: number; order: number[] };
type Move = Change[];

function applyMove(problem: Problem, plan: Plan, move: Move): Plan | null {
  const routes = plan.routes.slice();
  for (const change of move) {
    const route = evaluateRoute(problem, change.vehicle, change.order);
    if (!route) return null;
    routes[change.vehicle] = route;
  }
  return makePlan(routes);
}

function* insertions(plan: Plan, pending: number[], vehicle: number): Generator<Move> {
  const { order } = plan.routes[vehicle];
  for (const stop of pending) {
    for (let at = 0; at <= order.length; at++) {
      yield [{ vehicle, order: insert(order, at, stop) }];
    }
  }
}

function* reversals(plan: Plan, vehicle: number): Generator<Move> {
  const { order } = plan.routes[vehicle];
  for (let start = 0; start < order.length; start++) {
    for (let end = start + 2; end <= order.length; end++) {
      yield [{ vehicle, order: [...order.slice(0, start), ...order.slice(start, end).reverse(), ...order.slice(end)] }];
    }
  }
}

function* relocations(plan: Plan, source: number, target: number): Generator<Move> {
  const from = plan.routes[source].order;
  const to = plan.routes[target].order;
  for (let i = 0; i < from.length; i++) {
    const shortened = [...from.slice(0, i), ...from.slice(i + 1)];
    for (let at = 0; at <= to.length; at++) {
      yield [{ vehicle: source, order: shortened }, { vehicle: target, order: insert(to, at, from[i]) }];
    }
  }
}

function* exchanges(plan: Plan, left: number, right: number): Generator<Move> {
  const first = plan.routes[left].order;
  const second = plan.routes[right].order;
  for (let i = 0; i < first.length; i++) {
    for (let j = 0; j < second.length; j++) {
      const firstOrder = first.slice();
      const secondOrder = second.slice();
      firstOrder[i] = second[j];
      secondOrder[j] = first[i];
      yield [{ vehicle: left, order: firstOrder }, { vehicle: right, order: secondOrder }];
    }
  }
}

function* moves(plan: Plan, pending: number[]): Generator<Move> {
  for (let left = 0; left < plan.routes.length; left++) {
    yield* insertions(plan, pending, left);
    yield* reversals(plan, left);
    for (let right = left + 1; right < plan.routes.length; right++) {
      yield* relocations(plan, left, right);
      yield* relocations(plan, right, left);
      yield* exchanges(plan, left, right);
    }
  }
}

type Insertion = { stop: number; route: Route; travelDelta: number };

function bestInsertion(problem: Problem, vehicle: number, route: Route, pending: number[]): Insertion | null {
  const available = problem.vehicles[vehicle].capacityGrams - route.loadGrams;
  let best: Insertion | null = null;
  for (const stop of pending) {
    if (problem.stops[stop].weightGrams > available) continue;
    for (let at = 0; at <= route.order.length; at++) {
      const candidate = evaluateRoute(problem, vehicle, insert(route.order, at, stop));
      if (!candidate) continue;
      const travelDelta = candidate.travelSeconds - route.travelSeconds;
      if (!best || travelDelta < best.travelDelta) best = { stop, route: candidate, travelDelta };
    }
  }
  return best;
}

export function greedy(problem: Problem, initial?: Plan): Plan {
  const routes = initial ? initial.routes.slice() : emptyRoutes(problem);
  const pending = initial ? unassigned(problem, initial) : problem.stops.map((_, index) => index);
  const cached = routes.map<Insertion | null | undefined>(() => undefined);
  while (pending.length) {
    let best: Insertion | null = null;
    let chosen = -1;
    for (const [vehicle, route] of routes.entries()) {
      if (cached[vehicle] === undefined) cached[vehicle] = bestInsertion(problem, vehicle, route, pending);
      const candidate = cached[vehicle];
      if (candidate && (!best || candidate.travelDelta < best.travelDelta)) {
        best = candidate;
        chosen = vehicle;
      }
    }
    if (!best) break;

    routes[chosen] = best.route;
    pending.splice(pending.indexOf(best.stop), 1);
    // On other routes, a winning insertion stays valid unless its stop just left the pool.
    for (const [vehicle, candidate] of cached.entries()) {
      if (vehicle === chosen || candidate?.stop === best.stop) cached[vehicle] = undefined;
    }
  }
  return makePlan(routes);
}

type ImprovementSettings = Exclude<Settings, { algorithm: 'greedy' | 'exact' }>;
type SearchResult = { plan: Plan; iterations: number; reason: 'iteration_limit' | 'local_optimum' | 'no_admissible_neighbor' };

function sampleMove(plan: Plan, pending: number[], random: () => number): Move | undefined {
  const count = plan.routes.length;
  if (!count) return undefined;
  const first = Math.floor(random() * count);
  const second = Math.floor(random() * count);
  const kinds = [
    () => insertions(plan, pending, first),
    () => reversals(plan, first),
    () => first === second ? reversals(plan, first) : relocations(plan, first, second),
    () => first === second ? insertions(plan, pending, first) : exchanges(plan, first, second),
  ];
  const group = kinds[Math.floor(random() * kinds.length)]();
  let selected: Move | undefined;
  let seen = 0;
  for (const move of group) {
    if (random() < 1 / ++seen) selected = move;
  }
  return selected;
}

function anneal(problem: Problem, initial: Plan, settings: Extract<Settings, { algorithm: 'annealing' }>): SearchResult {
  const random = seededRandom(settings.seed);
  let current = initial;
  let best = initial;
  let pending = unassigned(problem, current);
  let temperature = settings.temperature;
  for (let iteration = 0; iteration < settings.iterations; iteration++) {
    const move = sampleMove(current, pending, random);
    const candidate = move && applyMove(problem, current, move);
    if (candidate) {
      const comparison = comparePlans(candidate, current);
      // Every insertion improves the primary objective. Other moves preserve the served count.
      if (comparison <= 0 || random() < Math.exp(-(candidate.travel - current.travel) / temperature)) {
        if (candidate.served !== current.served) pending = unassigned(problem, candidate);
        current = candidate;
        if (comparePlans(current, best) < 0) best = current;
      }
    }
    temperature = Math.max(Number.MIN_VALUE, temperature * settings.cooling);
  }
  return { plan: best, iterations: settings.iterations, reason: 'iteration_limit' };
}

function signature(plan: Plan): string {
  return JSON.stringify(plan.routes.map(route => route.order));
}

export function improve(problem: Problem, initial: Plan, settings: ImprovementSettings): SearchResult {
  if (settings.algorithm === 'annealing') return anneal(problem, initial, settings);
  let current = initial;
  let best = initial;
  let pending = unassigned(problem, current);
  const tabu = new Map<string, number>();
  for (let iteration = 0; iteration < settings.iterations; iteration++) {
    for (const [key, expires] of tabu) {
      if (expires > iteration) break;
      tabu.delete(key);
    }
    let next: Plan | null = null;
    for (const move of moves(current, pending)) {
      const candidate = applyMove(problem, current, move);
      if (!candidate || (next && comparePlans(candidate, next) >= 0)) continue;
      if (settings.algorithm === '2-opt' && comparePlans(candidate, current) >= 0) continue;
      if (settings.algorithm === 'tabu' && tabu.has(signature(candidate)) && comparePlans(candidate, best) >= 0) continue;
      next = candidate;
    }
    if (!next) {
      return { plan: best, iterations: iteration + 1,
        reason: settings.algorithm === '2-opt' ? 'local_optimum' : 'no_admissible_neighbor' };
    }
    if (settings.algorithm === 'tabu') {
      const key = signature(current);
      tabu.delete(key);
      tabu.set(key, iteration + settings.tenure + 1);
    }
    if (next.served !== current.served) pending = unassigned(problem, next);
    current = next;
    if (comparePlans(current, best) < 0) best = current;
  }
  return { plan: best, iterations: settings.iterations, reason: 'iteration_limit' };
}

export function repair(problem: Problem, initial: Plan, budget: number) {
  let plan = initial;
  let proposals = 0;
  while (proposals < budget) {
    let best: Plan | undefined;
    search: for (const pending of unassigned(problem, plan)) {
      for (const [source, route] of plan.routes.entries()) {
        for (const [position, displaced] of route.order.entries()) {
          const shortened = route.order.filter((_, i) => i !== position);
          for (let at = 0; at <= shortened.length; at++) {
            const replacement = insert(shortened, at, pending);
            // Only evaluate the final orders. A temporary removal can break a directed route.
            for (const [target, targetRoute] of plan.routes.entries()) {
              const destination = target === source ? replacement : targetRoute.order;
              for (let to = 0; to <= destination.length; to++) {
                if (proposals === budget) break search;
                proposals++;
                const relocated = insert(destination, to, displaced);
                const move = target === source
                  ? [{ vehicle: source, order: relocated }]
                  : [{ vehicle: source, order: replacement }, { vehicle: target, order: relocated }];
                const candidate = applyMove(problem, plan, move);
                if (candidate && (!best || comparePlans(candidate, best) < 0)) best = candidate;
              }
            }
          }
        }
      }
    }
    if (!best) break;
    plan = best;
  }
  return { plan, proposals, ordersAdded: plan.served - initial.served };
}


export function rebuild(problem: Problem, initial: Plan, settings: MultiRepairSettings) {
  const random = seededRandom(settings.seed);
  let plan = initial;
  let attempts = 0;
  let feasibleRebuilds = 0;
  let improvements = 0;
  while (attempts < settings.iterations) {
    const available = plan.routes.flatMap(route => route.order).filter(stop => !problem.locks?.vehicleByStop.has(stop));
    const count = Math.min(settings.removeCount, available.length);
    if (count < 2) break;
    attempts++;
    // Sample without replacement using the first steps of a Fisher–Yates shuffle.
    for (let i = 0; i < count; i++) {
      const selected = i + Math.floor(random() * (available.length - i));
      [available[i], available[selected]] = [available[selected], available[i]];
    }
    const removed = new Set(available.slice(0, count));
    const routes: Route[] = [];
    for (const [vehicle, route] of plan.routes.entries()) {
      const kept = route.order.filter(stop => !removed.has(stop));
      const reduced = kept.length === route.order.length ? route : evaluateRoute(problem, vehicle, kept);
      if (!reduced) break;
      routes.push(reduced);
    }
    // Directed shortcuts may invalidate a reduced route.
    if (routes.length !== plan.routes.length) continue;
    feasibleRebuilds++;
    const candidate = greedy(problem, makePlan(routes));
    if (comparePlans(candidate, plan) < 0) {
      plan = candidate;
      improvements++;
    }
  }
  return { plan, stats: { attempts, feasibleRebuilds, improvements, ordersAdded: plan.served - initial.served } };
}
