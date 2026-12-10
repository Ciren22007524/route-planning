import { InputError, integer, optionalIds, parseCase, record, type Stop } from './input.js';
import { solve } from './solve.js';

type Rejection = { index: number; shipmentId?: string; issues: { field: string; message: string }[] };

function strings(value: unknown, path: string): Set<string> {
  if (!Array.isArray(value) || !value.length || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new InputError(path + ': expected a non-empty list of strings');
  }
  return new Set(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function planLogistics(value: unknown) {
  const root = record(value, '$');
  const eligibility = record(root.eligibility, '$.eligibility');
  const statuses = strings(eligibility.statuses, '$.eligibility.statuses');
  const serviceTypes = strings(eligibility.serviceTypes, '$.eligibility.serviceTypes');
  const planning = record(root.planningByShipmentId, '$.planningByShipmentId');
  const depotId = record(root.depot, '$.depot').id;
  if (!nonempty(depotId)) throw new InputError('$.depot.id: expected a non-empty string');

  if (!Array.isArray(root.shipments)) throw new InputError('$.shipments: expected an array');
  const shipments: unknown[] = root.shipments;
  const countById = new Map<string, number>();
  for (const entry of shipments) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const { id } = entry as Record<string, unknown>;
    if (nonempty(id)) countById.set(id, (countById.get(id) ?? 0) + 1);
  }

  const matrix = record(root.matrix, '$.matrix');
  if (!Array.isArray(matrix.nodeIds) || !Array.isArray(matrix.seconds)) {
    throw new InputError('$.matrix: expected nodeIds and seconds arrays');
  }
  const positions = new Map<string, number>();
  const nodes: unknown[] = matrix.nodeIds;
  nodes.forEach((id, index) => {
    if (!nonempty(id) || (id !== depotId && !countById.has(id))) {
      throw new InputError('$.matrix.nodeIds[' + index + ']: expected the depot or a snapshot shipment ID');
    }
    if (positions.has(id)) throw new InputError('$.matrix.nodeIds[' + index + ']: duplicate node ID');
    positions.set(id, index);
  });
  if (!positions.has(depotId)) throw new InputError('$.matrix.nodeIds: missing depot');
  if (matrix.seconds.length !== nodes.length) throw new InputError('$.matrix.seconds: expected one row per node');
  const seconds = matrix.seconds.map((row: unknown, i: number) => {
    if (!Array.isArray(row) || row.length !== nodes.length) {
      throw new InputError('$.matrix.seconds[' + i + ']: expected one entry per node');
    }
    return row.map((time: unknown, j: number) => integer(time, '$.matrix.seconds[' + i + '][' + j + ']'));
  });

  const rejected: Rejection[] = [];
  const stops: Stop[] = [];
  for (const [index, entry] of shipments.entries()) {
    const shipment = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? entry as Record<string, unknown> : {};
    const shipmentId = nonempty(shipment.id) ? shipment.id : undefined;
    const issues: Rejection['issues'] = [];
    const add = (field: string, message: string) => issues.push({ field, message });
    if (shipmentId === undefined) add('id', 'missing or invalid shipment ID');
    else if (shipmentId === depotId || countById.get(shipmentId)! > 1) add('id', 'duplicate shipment ID or depot collision');
    if (typeof shipment.status !== 'string' || !statuses.has(shipment.status)) add('status', 'not in eligible statuses');
    if (typeof shipment.service_type !== 'string' || !serviceTypes.has(shipment.service_type)) {
      add('service_type', 'not in eligible service types');
    }
    if (issues.length || shipmentId === undefined) {
      rejected.push({ index, shipmentId, issues });
      continue;
    }
    const item = Object.hasOwn(planning, shipmentId) ? planning[shipmentId] : undefined;
    const fields = typeof item === 'object' && item !== null && !Array.isArray(item)
      ? item as Record<string, unknown> : {};
    function planningInteger(field: string): number | undefined {
      const data = fields[field];
      if (typeof data === 'number' && Number.isSafeInteger(data) && data >= 0) return data;
      add(field, 'expected a non-negative safe integer in planning data');
      return undefined;
    }
    const weightGrams = planningInteger('weightGrams');
    const windowStart = planningInteger('windowStart');
    const windowEnd = planningInteger('windowEnd');
    const serviceSeconds = planningInteger('serviceSeconds');
    if (windowStart !== undefined && windowEnd !== undefined && windowEnd < windowStart) {
      add('windowEnd', 'must be greater than or equal to windowStart');
    }
    function planningIds(field: string): string[] | undefined {
      try {
        return optionalIds(fields[field], field);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        add(field, error.message);
        return undefined;
      }
    }
    const eligibleVehicleIds = planningIds('eligibleVehicleIds');
    const requiredCapabilities = planningIds('requiredCapabilities');
    if (!positions.has(shipmentId)) add('matrix', 'missing travel-time node');
    if (issues.length || weightGrams === undefined || windowStart === undefined ||
        windowEnd === undefined || serviceSeconds === undefined) {
      rejected.push({ index, shipmentId, issues });
      continue;
    }
    stops.push({ id: shipmentId, shipmentId, weightGrams, windowStart, windowEnd, serviceSeconds, eligibleVehicleIds, requiredCapabilities });
  }

  const nodeIds = [depotId, ...stops.map(stop => stop.id)];
  const indices = nodeIds.map(id => positions.get(id)!);
  const input = {
    depot: { id: depotId }, vehicles: root.vehicles, settings: root.settings, stops,
    matrix: { nodeIds, seconds: indices.map(i => indices.map(j => seconds[i][j])) },
  };
  const { problem, settings } = parseCase(input);
  return { draft: true, rejected, case: { ...input, vehicles: problem.vehicles, settings }, plan: solve(problem, settings) };
}
