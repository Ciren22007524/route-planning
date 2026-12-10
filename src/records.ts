import { createHash } from 'node:crypto';
import { comparePlanVersions } from './diff.js';
import { InputError, parseProblem, parseSettings, record } from './input.js';
import { preflight } from './preflight.js';
import { matchOrders } from './revise.js';
import type { solve } from './solve.js';

type Kind = 'plan_version' | 'plan_review';

function text(value: unknown, path: string) {
  if (typeof value !== 'string' || !value.trim()) throw new InputError(path + ': expected a non-empty string');
  return value;
}

function timestamp(value: unknown, path: string) {
  const time = text(value, path);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) || !Number.isFinite(Date.parse(time)) ||
      new Date(time).toISOString() !== time) {
    throw new InputError(path + ': expected a valid UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)');
  }
  return time;
}

function digest(value: unknown) {
  const canonical = JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item);
  return createHash('sha256').update(canonical).digest('hex');
}

function hashId(value: unknown, path: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new InputError(path + ': expected a SHA-256 digest');
  return value;
}

function envelope<T extends object>(body: T) {
  return { id: digest(body), body };
}

function readEnvelope(value: unknown, kind: Kind) {
  const label = kind === 'plan_version' ? 'version' : 'review';
  const row = record(value, label);
  const id = hashId(row.id, label + '.id');
  const body = record(row.body, label + '.body');
  if (body.kind !== kind || body.schemaVersion !== 1) {
    throw new InputError(label + '.body: unexpected kind or schema version');
  }
  if (digest(body) !== id) throw new InputError(label + '.id: digest does not match record contents');
  return { id, body };
}

function readPayload(caseValue: unknown, planValue: unknown, lockFile: unknown) {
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

function readVersion(value: unknown) {
  const { id, body } = readEnvelope(value, 'plan_version');
  const createdAt = timestamp(body.createdAt, 'version.body.createdAt');
  const previousVersionId = body.previousVersionId === null ? null : hashId(body.previousVersionId, 'version.body.previousVersionId');
  const lockFile = record(body.lockFile, 'version.body.lockFile');
  const contents = readPayload(body.case, body.plan, lockFile);
  return { id, createdAt, previousVersionId, ...contents };
}

export function recordVersion(caseValue: unknown, planValue: unknown, metadata: unknown, parentValue?: unknown) {
  const options = record(metadata, '$');
  const createdAt = timestamp(options.createdAt, '$.createdAt');
  const lockFile = { locks: options.locks === undefined ? [] : options.locks };
  const contents = readPayload(caseValue, planValue, lockFile);
  const parent = parentValue === undefined ? undefined : readVersion(parentValue);
  if (parent && (parent.problem.depotId !== contents.problem.depotId || parent.createdAt > createdAt)) {
    throw new InputError('parent version: expected the same depot and a creation time at or before the new version');
  }
  const diff = parent
    ? comparePlanVersions(matchOrders(parent.problem, contents.problem).orders, parent.plan, contents.plan)
    : null;
  return envelope({
    kind: 'plan_version', schemaVersion: 1, createdAt, previousVersionId: parent?.id ?? null,
    case: caseValue, plan: planValue, lockFile, diff,
  });
}

function reviewFields(row: Record<string, unknown>, createdAt: string) {
  const reviewedAt = timestamp(row.reviewedAt, '$.reviewedAt');
  if (reviewedAt < createdAt) throw new InputError('$.reviewedAt: cannot precede version creation');
  const reviewer = text(row.reviewer, '$.reviewer');
  const decision = row.decision;
  if (decision !== 'approved' && decision !== 'rejected') throw new InputError('$.decision: expected approved or rejected');
  const note = row.note === undefined ? undefined : text(row.note, '$.note');
  return { reviewedAt, reviewer, decision, note };
}

export function recordReview(value: unknown, options: unknown) {
  const version = readVersion(value);
  const review = reviewFields(record(options, '$'), version.createdAt);
  return envelope({ kind: 'plan_review', schemaVersion: 1, versionId: version.id, ...review });
}

export function verifyRecords(value: unknown, reviewValue?: unknown) {
  const version = readVersion(value);
  let review = null;
  if (reviewValue !== undefined) {
    const { id, body } = readEnvelope(reviewValue, 'plan_review');
    if (body.versionId !== version.id) throw new InputError('review.body.versionId: review refers to another version');
    review = { id, ...reviewFields(body, version.createdAt) };
  }
  return { valid: true, versionId: version.id, previousVersionId: version.previousVersionId, preflightStatus: version.preflightStatus, review };
}
