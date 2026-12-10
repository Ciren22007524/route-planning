import { strToU8, zipSync } from '../node_modules/fflate/esm/browser.js';
import { exportCsv } from './csv.js';
import { simulateDelays } from './delay.js';
import { InputError, integer, type Problem } from './input.js';
import { canonicalJson, prepareVersion } from './version-body.js';

export type DelayKind = 'departure_delay' | 'service_overrun';

export function quickDelay(problem: Problem, plan: unknown, kind: DelayKind, target: string, minutes: number) {
  const duration = integer(minutes, '延誤分鐘', 1, Math.floor(Number.MAX_SAFE_INTEGER / 60));
  const name = target + (kind === 'departure_delay' ? ' 晚出車 ' : ' 服務超時 ') + duration + ' 分鐘';
  const seconds = duration * 60;
  const event = kind === 'departure_delay' ? { type: kind, vehicleId: target, seconds } : { type: kind, stopId: target, seconds };
  return simulateDelays(problem, plan, { scenarios: [{ name, events: [event] }] }).scenarios[0];
}

export async function buildDelivery(caseValue: unknown, plan: unknown, locks: unknown, createdAt: string) {
  const { body, contents } = prepareVersion(caseValue, plan, { createdAt, locks });
  if (!globalThis.crypto?.subtle) throw new InputError('下載版本需使用 localhost 或 HTTPS。');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(body)));
  const id = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const version = { id, body };
  const data = zipSync({
    'assigned.csv': strToU8(exportCsv(contents.problem, contents.plan, 'assigned')),
    'unassigned.csv': strToU8(exportCsv(contents.problem, contents.plan, 'unassigned')),
    'version.json': strToU8(JSON.stringify(version, null, 2) + '\n'),
  });
  return { id, filename: 'dispatch-' + id.slice(0, 12) + '.zip', data };
}
