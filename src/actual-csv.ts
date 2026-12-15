import { InputError } from './input.js';

export const actualsLimitBytes = 8 * 1024 * 1024;

const fields = [
  'version_id', 'run_id', 'record_type', 'vehicle_id', 'shipment_id', 'stop_id',
  'sequence', 'arrival_seconds', 'service_start_seconds', 'departure_seconds', 'return_seconds', 'stop_count',
] as const;
type Field = typeof fields[number];
type Row = { line: number; values: string[] };
type Common = { line: number; runId: string; vehicleId: string; departure: number | null };
export type ActualStop = Common & {
  type: 'stop'; stopId: string; shipmentId: string; sequence: number; arrival: number | null; serviceStart: number | null;
};
export type ActualRoute = Common & { type: 'route'; returnTime: number | null; stopCount: number | null };

export function csvError(line: number, explanation: string): never {
  throw new InputError('CSV 第 ' + line + ' 行：' + explanation);
}

function readRows(source: string): Row[] {
  const rows: Row[] = [];
  let values: string[] = [];
  let cell = '';
  let line = 1;
  let start = 1;
  let state: 'field' | 'unquoted' | 'quoted' | 'closed' = 'field';
  const csv = source.replace(/^\uFEFF/, '');
  function finishCell() {
    values.push(cell);
    cell = '';
    state = 'field';
  }
  function finishRow() {
    finishCell();
    if (values.length > 1 || values[0] !== '') rows.push({ line: start, values });
    values = [];
  }

  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (state === 'quoted') {
      if (char === '"' && csv[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') state = 'closed';
      else {
        cell += char;
        if (char === '\n' || (char === '\r' && csv[i + 1] !== '\n')) line++;
      }
    } else if (char === ',') finishCell();
    else if (char === '\r' || char === '\n') {
      finishRow();
      if (char === '\r' && csv[i + 1] === '\n') i++;
      start = ++line;
    } else if (state === 'field' && char === '"') state = 'quoted';
    else {
      if (state === 'closed' || char === '"') csvError(line, '引號格式錯誤。');
      cell += char;
      state = 'unquoted';
    }
  }
  if (state === 'quoted') csvError(start, '缺少結尾引號。');
  if (values.length || cell || state === 'closed') finishRow();
  return rows;
}

export function parseActuals(source: string, versionId: string): (ActualStop | ActualRoute)[] {
  if (new TextEncoder().encode(source).length > actualsLimitBytes) throw new InputError('實績 CSV 超過 8 MiB 上限。');
  const [header, ...rows] = readRows(source);
  if (!header) csvError(1, '缺少欄位名稱。');
  const positions = new Map(header.values.map((field, i) => [field, i]));
  if (header.values.length !== fields.length || fields.some(field => !positions.has(field))) {
    csvError(header.line, '欄位須各出現一次：' + fields.join(', '));
  }
  if (!rows.length) csvError(header.line, '沒有實績資料。');

  return rows.map(({ line, values }) => {
    if (values.length !== fields.length) csvError(line, '欄位數量不符。');
    const get = (field: Field) => values[positions.get(field)!];
    function number(field: Field, min = 0) {
      const value = get(field).trim();
      if (!value) return null;
      const result = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(result) || result < min) csvError(line, field + ' 數值無效。');
      return result;
    }
    if (get('version_id') !== versionId) csvError(line, 'version_id 與交付版本不符。');
    const runId = get('run_id');
    const vehicleId = get('vehicle_id');
    if (!runId.trim() || !vehicleId.trim()) csvError(line, '需要 run_id 與 vehicle_id。');
    const common = { line, runId, vehicleId, departure: number('departure_seconds') };
    const shipmentId = get('shipment_id');
    const stopId = get('stop_id');
    const sequence = number('sequence', 1);
    const arrival = number('arrival_seconds');
    const serviceStart = number('service_start_seconds');
    const returnTime = number('return_seconds');
    const stopCount = number('stop_count');
    const type = get('record_type');
    if (type === 'route') {
      if (shipmentId || stopId || sequence !== null || arrival !== null || serviceStart !== null) csvError(line, 'route 紀錄含有停靠點欄位。');
      if (common.departure === null && returnTime === null) csvError(line, 'route 至少需要出車或返倉時間。');
      if (common.departure !== null && returnTime !== null && returnTime < common.departure) csvError(line, '返倉早於出車。');
      return { ...common, type, returnTime, stopCount };
    }
    if (type !== 'stop') csvError(line, 'record_type 須為 route 或 stop。');
    if (returnTime !== null || stopCount !== null) csvError(line, 'stop 紀錄含有車輛路線欄位。');
    if ((!shipmentId.trim() && !stopId.trim()) || sequence === null) csvError(line, 'stop 需要 sequence 和 shipment_id 或 stop_id。');
    const observedTimes = [arrival, serviceStart, common.departure].filter(time => time !== null);
    if (!observedTimes.length) csvError(line, 'stop 至少需要一個實績時間。');
    if (observedTimes.some((time, i) => i > 0 && time < observedTimes[i - 1])) csvError(line, '停靠點時間順序不符。');
    return { ...common, type, stopId, shipmentId, sequence, arrival, serviceStart };
  });
}
