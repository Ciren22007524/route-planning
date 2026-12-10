import { createHash } from 'node:crypto';
import { comparePlanVersions } from './diff.js';
import { InputError, record } from './input.js';
import { canonicalJson, prepareVersion, readPayload, text, timestamp } from './version-body.js';
import { matchOrders } from './revise.js';

type Kind = 'plan_version' | 'plan_review';

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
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

function readVersion(value: unknown) {
  const { id, body } = readEnvelope(value, 'plan_version');
  const createdAt = timestamp(body.createdAt, 'version.body.createdAt');
  const previousVersionId = body.previousVersionId === null ? null : hashId(body.previousVersionId, 'version.body.previousVersionId');
  const lockFile = record(body.lockFile, 'version.body.lockFile');
  const contents = readPayload(body.case, body.plan, lockFile);
  return { id, createdAt, previousVersionId, ...contents };
}

export function recordVersion(caseValue: unknown, planValue: unknown, metadata: unknown, parentValue?: unknown) {
  const { body, contents } = prepareVersion(caseValue, planValue, metadata);
  const parent = parentValue === undefined ? undefined : readVersion(parentValue);
  if (parent && (parent.problem.depotId !== contents.problem.depotId || parent.createdAt > body.createdAt)) {
    throw new InputError('parent version: expected the same depot and a creation time at or before the new version');
  }
  const diff = parent
    ? comparePlanVersions(matchOrders(parent.problem, contents.problem).orders, parent.plan, contents.plan)
    : null;
  return envelope({ ...body, previousVersionId: parent?.id ?? null, diff });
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
