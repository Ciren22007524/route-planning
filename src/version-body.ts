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


export function hashId(value: unknown, path: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new InputError(path + ': expected a SHA-256 digest');
  return value;
}

export function readEnvelopeHeader(value: unknown, kind: 'plan_version' | 'plan_review') {
  const label = kind === 'plan_version' ? 'version' : 'review';
  const row = record(value, label);
  const id = hashId(row.id, label + '.id');
  const body = record(row.body, label + '.body');
  if (body.kind !== kind || body.schemaVersion !== 1) {
    throw new InputError(label + '.body: unexpected kind or schema version');
  }
  return { id, body, label };
}

export function readVersionBody(body: Record<string, unknown>) {
  const createdAt = timestamp(body.createdAt, 'version.body.createdAt');
  const previousVersionId = body.previousVersionId === null ? null : hashId(body.previousVersionId, 'version.body.previousVersionId');
  const lockFile = record(body.lockFile, 'version.body.lockFile');
  const locks = lockFile.locks;
  const caseValue = record(body.case, 'version.body.case');
  const contents = readPayload(caseValue, body.plan, lockFile);
  return { createdAt, previousVersionId, caseValue, locks, ...contents };
}

export function reviewFields(row: Record<string, unknown>, createdAt?: string) {
  const reviewedAt = timestamp(row.reviewedAt, '$.reviewedAt');
  if (createdAt !== undefined && reviewedAt < createdAt) throw new InputError('$.reviewedAt: cannot precede version creation');
  const reviewer = text(row.reviewer, '$.reviewer');
  const decision = row.decision;
  if (decision !== 'approved' && decision !== 'rejected') throw new InputError('$.decision: expected approved or rejected');
  const note = row.note === undefined ? undefined : text(row.note, '$.note');
  return { reviewedAt, reviewer, decision, note };
}
