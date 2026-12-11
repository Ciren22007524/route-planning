import { strToU8, unzipSync, zipSync } from '../node_modules/fflate/esm/browser.js';
import { exportCsv } from './csv.js';
import { simulateDelays } from './delay.js';
import { InputError, integer, type Problem } from './input.js';
import { canonicalJson, prepareVersion, readEnvelopeHeader, readVersionBody } from './version-body.js';

export type DelayKind = 'departure_delay' | 'service_overrun';

export function quickDelay(problem: Problem, plan: unknown, kind: DelayKind, target: string, minutes: number) {
  const duration = integer(minutes, '延誤分鐘', 1, Math.floor(Number.MAX_SAFE_INTEGER / 60));
  const name = target + (kind === 'departure_delay' ? ' 晚出車 ' : ' 服務超時 ') + duration + ' 分鐘';
  const seconds = duration * 60;
  const event = kind === 'departure_delay' ? { type: kind, vehicleId: target, seconds } : { type: kind, stopId: target, seconds };
  return simulateDelays(problem, plan, { scenarios: [{ name, events: [event] }] }).scenarios[0];
}

export const deliveryLimitBytes = 32 * 1024 * 1024;
const deliveryEntries = ['assigned.csv', 'unassigned.csv', 'version.json'] as const;

export async function recordDigest(body: unknown) {
  if (!globalThis.crypto?.subtle) throw new InputError('版本驗證需使用 localhost 或 HTTPS。');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(body)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function assertSize(bytes: number) {
  if (bytes > deliveryLimitBytes) throw new InputError('交付檔超過 32 MiB 上限。');
}

export async function openVersion(value: unknown) {
  const { id, body } = readEnvelopeHeader(value, 'plan_version');
  if (await recordDigest(body) !== id) throw new InputError('version.json 的內容與版本 ID 不符。');
  return { id, ...readVersionBody(body), recordedDiff: body.diff };
}

export async function openDelivery(data: Uint8Array) {
  assertSize(data.length);
  const expected = new Set<string>(deliveryEntries);
  let total = 0;
  let files: ReturnType<typeof unzipSync>;
  try {
    files = unzipSync(data, { filter: entry => {
      if (!expected.delete(entry.name)) throw new InputError('交付 ZIP 包含多餘或重複的檔案。');
      total += entry.compression === 0 ? entry.size : entry.originalSize;
      assertSize(total);
      return true;
    } });
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('無法讀取交付 ZIP。');
  }
  if (expected.size) throw new InputError('交付 ZIP 缺少 ' + [...expected].join('、') + '。');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  function read(file: typeof deliveryEntries[number]) {
    try {
      return decoder.decode(files[file]);
    } catch {
      throw new InputError(file + ' 需要有效的 UTF-8 內容。');
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(read('version.json')) as unknown;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('version.json 需要有效的 JSON 內容。');
  }
  const version = await openVersion(value);
  for (const mode of ['assigned', 'unassigned'] as const) {
    const name = mode === 'assigned' ? 'assigned.csv' : 'unassigned.csv';
    if (read(name) !== exportCsv(version.problem, version.plan, mode)) {
      throw new InputError(name + ' 與版本中的計畫不符。');
    }
  }
  return { ...version, expandedBytes: total };
}

export async function buildDelivery(caseValue: unknown, plan: unknown, locks: unknown, createdAt: string) {
  const { body, contents } = prepareVersion(caseValue, plan, { createdAt, locks });
  const id = await recordDigest(body);
  const version = { id, body };
  const files = {
    'assigned.csv': strToU8(exportCsv(contents.problem, contents.plan, 'assigned')),
    'unassigned.csv': strToU8(exportCsv(contents.problem, contents.plan, 'unassigned')),
    'version.json': strToU8(JSON.stringify(version, null, 2) + '\n'),
  };
  assertSize(Object.values(files).reduce((sum, file) => sum + file.length, 0));
  const data = zipSync(files);
  assertSize(data.length);
  return { id, filename: 'dispatch-' + id.slice(0, 12) + '.zip', data };
}
