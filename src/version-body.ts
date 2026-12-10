import { InputError, parseProblem, parseSettings, record } from './input.js';
import { preflight } from './preflight.js';
import type { solve } from './solve.js';

export function text(value: unknown, path: string) {
  if (typeof value !== 'string' || !value.trim()) throw new InputError(path + ': expected a non-empty string');
  return value;
}

export function timestamp(value: unknown, path: string) {
  const time = text(value, path);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) || !Number.isFinite(Date.parse(time)) ||
      new Date(time).toISOString() !== time) {
    throw new InputError(path + ': expected a valid UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)');
  }
  return time;
}

export function readPayload(caseValue: unknown, planValue: unknown, lockFile: unknown) {
  const problem = parseProblem(caseValue);
  const checks = preflight(problem, planValue, lockFile);
  if (!checks.validation.valid) {
    const issue = checks.validation.issues[0];
    throw new InputError('plan ' + issue.path + ': ' + issue.message);
  }
  if (checks.locks.issues.length) {
    const issue = checks.locks.issues[0];
    throw new InputError('plan violates required lock for ' + JSON.stringify(issue.stopId) + ': ' + issue.code);
  }
  const plan = planValue as ReturnType<typeof solve>;
  parseSettings(plan.solver);
  return { problem, plan, preflightStatus: checks.status };
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item);
}

export function prepareVersion(caseValue: unknown, planValue: unknown, metadata: unknown) {
  const options = record(metadata, '$');
  const createdAt = timestamp(options.createdAt, '$.createdAt');
  const lockFile = { locks: options.locks === undefined ? [] : options.locks };
  const contents = readPayload(caseValue, planValue, lockFile);
  const body = {
    kind: 'plan_version', schemaVersion: 1, createdAt, previousVersionId: null,
    case: caseValue, plan: planValue, lockFile, diff: null,
  };
  return { body, contents };
}
