import { InputError, type Problem } from './input.js';
import type { solve } from './solve.js';
import { validatePlan } from './validate.js';

function cell(value: string | number | null | undefined): string {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  // Escape spreadsheet formulas in externally supplied identifiers and messages.
  const safe = /^[\t\r\n]|^\s*[=+@\-＝＋＠－]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function exportCsv(problem: Problem, value: unknown, mode: 'assigned' | 'unassigned'): string {
  const report = validatePlan(problem, value);
  if (!report.valid) {
    const first = report.issues[0];
    throw new InputError(first.path + ': ' + first.message);
  }
  const plan = value as ReturnType<typeof solve>;
  const rows: (string | number | null | undefined)[][] = [];
  if (mode === 'assigned') {
    rows.push(['vehicle_id', 'sequence', 'stop_id', 'shipment_id', 'arrival_seconds', 'service_start_seconds',
      'departure_seconds', 'stop_weight_grams', 'vehicle_load_grams']);
    const weights = new Map(problem.stops.map(stop => [stop.id, stop.weightGrams]));
    for (const route of plan.routes) {
      route.stops.forEach((stop, index) => rows.push([
        route.vehicleId, index + 1, stop.stopId, stop.shipmentId, stop.arrival, stop.serviceStart,
        stop.departure, weights.get(stop.stopId), route.loadGrams,
      ]));
    }
  } else {
    rows.push(['stop_id', 'shipment_id', 'reason', 'message']);
    plan.unassigned.forEach((stop, index) => {
      if (typeof stop.reason !== 'string' || typeof stop.message !== 'string') {
        throw new InputError('$.unassigned[' + index + ']: expected string reason and message');
      }
      rows.push([stop.stopId, stop.shipmentId, stop.reason, stop.message]);
    });
  }
  const header = rows.shift()!;
  return [header.join(','), ...rows.map(row => row.map(cell).join(','))].join('\r\n') + '\r\n';
}
