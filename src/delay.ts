import { InputError, integer, record, type Problem } from './input.js';
import { readValidatedPlan } from './validate.js';

function addSeconds(base: number, seconds: number, path: string): number {
  if (seconds > Number.MAX_SAFE_INTEGER - base) throw new InputError(path + ': simulated time exceeds safe integer range');
  return base + seconds;
}

export function simulateDelays(problem: Problem, value: unknown, options: unknown) {
  const plan = readValidatedPlan(problem, value);
  const data = record(options, '$');
  if (!Array.isArray(data.scenarios) || data.scenarios.length < 1 || data.scenarios.length > 50) {
    throw new InputError('$.scenarios: expected 1 to 50 scenarios');
  }

  const used = plan.routes.filter(route => route.departure !== null);
  const usedIds = new Set(used.map(route => route.vehicleId));
  const assigned = new Map(used.flatMap(route => route.stops.map(stop => [stop.stopId, route.vehicleId] as const)));
  const windowEnds = new Map(problem.stops.map(stop => [stop.id, stop.windowEnd]));
  const latestReturns = new Map(problem.vehicles.map(vehicle => [vehicle.id, vehicle.latestReturn]));
  const names = new Set<string>();
  const scenarios = data.scenarios.map((entry, index) => {
    const path = '$.scenarios[' + index + ']';
    const row = record(entry, path);
    if (typeof row.name !== 'string' || !row.name.trim() || names.has(row.name)) {
      throw new InputError(path + '.name: expected a unique non-empty name');
    }
    names.add(row.name);
    if (!Array.isArray(row.events) || row.events.length < 1 || row.events.length > 100) {
      throw new InputError(path + '.events: expected 1 to 100 events');
    }

    const departureDelays = new Map<string, number>();
    const serviceOverruns = new Map<string, number>();
    const affected = new Set<string>();
    const events = row.events.map((event, i) => {
      const eventPath = path + '.events[' + i + ']';
      const fields = record(event, eventPath);
      const seconds = integer(fields.seconds, eventPath + '.seconds', 1);
      if (fields.type === 'departure_delay') {
        const vehicleId = fields.vehicleId;
        if (typeof vehicleId !== 'string' || !usedIds.has(vehicleId)) {
          throw new InputError(eventPath + '.vehicleId: expected a vehicle with a planned route');
        }
        departureDelays.set(vehicleId, addSeconds(departureDelays.get(vehicleId) ?? 0, seconds, eventPath + '.seconds'));
        affected.add(vehicleId);
        return { type: fields.type, vehicleId, seconds };
      }
      if (fields.type === 'service_overrun') {
        const stopId = fields.stopId;
        const vehicleId = typeof stopId === 'string' ? assigned.get(stopId) : undefined;
        if (typeof stopId !== 'string' || vehicleId === undefined) {
          throw new InputError(eventPath + '.stopId: expected an assigned stop');
        }
        serviceOverruns.set(stopId, addSeconds(serviceOverruns.get(stopId) ?? 0, seconds, eventPath + '.seconds'));
        affected.add(vehicleId);
        return { type: fields.type, stopId, seconds };
      }
      throw new InputError(eventPath + '.type: expected departure_delay or service_overrun');
    });

    const routes = used.filter(route => affected.has(route.vehicleId)).map(route => {
      const routePath = path + ' (vehicle ' + JSON.stringify(route.vehicleId) + ')';
      const departureDelaySeconds = departureDelays.get(route.vehicleId) ?? 0;
      const departure = addSeconds(route.departure!, departureDelaySeconds, routePath);
      let offset = departureDelaySeconds;
      const stops = route.stops.map(visit => {
        // The unchanged directed leg adds the previous departure delay to the planned arrival.
        const arrival = addSeconds(visit.arrival, offset, routePath);
        const serviceStart = Math.max(visit.serviceStart, arrival);
        const serviceStartDelaySeconds = serviceStart - visit.serviceStart;
        const serviceOverrunSeconds = serviceOverruns.get(visit.stopId) ?? 0;
        offset = addSeconds(serviceStartDelaySeconds, serviceOverrunSeconds, routePath);
        const departure = addSeconds(visit.departure, offset, routePath);
        const windowEnd = windowEnds.get(visit.stopId)!;
        return {
          stopId: visit.stopId, shipmentId: visit.shipmentId, arrival, serviceStart, departure,
          arrivalDelaySeconds: arrival - visit.arrival, serviceStartDelaySeconds, departureDelaySeconds: offset,
          serviceOverrunSeconds, windowEnd, windowLateSeconds: Math.max(0, serviceStart - windowEnd),
        };
      });
      const returnTime = addSeconds(route.returnTime!, offset, routePath);
      const latestReturn = latestReturns.get(route.vehicleId)!;
      return {
        vehicleId: route.vehicleId, departure, departureDelaySeconds, returnTime, latestReturn,
        returnDelaySeconds: offset, returnLateSeconds: Math.max(0, returnTime - latestReturn), stops,
      };
    });
    const lateStops = routes.flatMap(route => route.stops.filter(stop => stop.windowLateSeconds > 0));
    const lateReturns = routes.filter(route => route.returnLateSeconds > 0);
    return {
      name: row.name, events, routes,
      totals: {
        affectedVehicles: routes.length, lateStops: lateStops.length, lateReturns: lateReturns.length,
        maxStopLatenessSeconds: lateStops.reduce((max, stop) => Math.max(max, stop.windowLateSeconds), 0),
        maxReturnLatenessSeconds: lateReturns.reduce((max, route) => Math.max(max, route.returnLateSeconds), 0),
      },
    };
  });
  return { scenarios };
}
