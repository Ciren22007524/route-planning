import { createHash } from 'node:crypto';
import { comparePlanVersions } from './diff.js';
import { InputError, record } from './input.js';
import { canonicalJson, prepareVersion, readEnvelopeHeader, readVersionBody, text, timestamp } from './version-body.js';
import { matchOrders } from './revise.js';

type Kind = 'plan_version' | 'plan_review';

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function envelope<T extends object>(body: T) {
  return { id: digest(body), body };
}

function readEnvelope(value: unknown, kind: Kind) {
  const { label, id, body } = readEnvelopeHeader(value, kind);
  if (digest(body) !== id) throw new InputError(label + '.id: digest does not match record contents');
  return { id, body };
}

export function readVersion(value: unknown) {
  const { id, body } = readEnvelope(value, 'plan_version');
  return { id, ...readVersionBody(body) };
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
