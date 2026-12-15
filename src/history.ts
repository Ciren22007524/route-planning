import { deliveryLimitBytes, openDelivery, openVersion, recordDigest } from './browser-dispatch.js';
import { comparePlanVersions } from './diff.js';
import { InputError, record } from './input.js';
import { matchOrders } from './revise.js';
import { canonicalJson, hashId, readEnvelopeHeader, reviewFields } from './version-body.js';

type Version = Awaited<ReturnType<typeof openVersion>>;
type Review = { id: string; versionId: string; source: string } & ReturnType<typeof reviewFields>;
export type HistoryFile = { name: string; size: number; read: () => Promise<Uint8Array> };

export async function inspectHistory(files: HistoryFile[]) {
  if (files.length < 1 || files.length > 50) throw new InputError('請選擇 1 至 50 份交付檔或核准紀錄。');
  const invalid: { source: string; message: string }[] = [];
  const duplicates: { id: string; source: string }[] = [];
  const versions = new Map<string, { data: Version; source: string }>();
  const reviews = new Map<string, Review>();
  const limit = deliveryLimitBytes * 2;
  let consumed = 0;
  for (const file of files) {
    try {
      if (file.size > deliveryLimitBytes) throw new InputError('單一檔案超過 32 MiB 上限。');
      if (consumed + file.size > limit) throw new InputError('本次已達 64 MiB 的讀取上限。');
      const bytes = await file.read();
      if (bytes.length > deliveryLimitBytes) throw new InputError('單一檔案超過 32 MiB 上限。');
      consumed += bytes.length;
      if (consumed > limit) throw new InputError('本次已達 64 MiB 的讀取上限。');
      let version: Version;
      if (file.name.toLowerCase().endsWith('.zip')) {
        const archive = await openDelivery(bytes);
        consumed += Math.max(0, archive.expandedBytes - bytes.length);
        if (consumed > limit) throw new InputError('本次已達 64 MiB 的讀取上限。');
        version = archive;
      } else {
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const body = record(record(value, '$').body, '$.body');
        if (body.kind === 'plan_review') {
          const { id } = readEnvelopeHeader(value, 'plan_review');
          if (await recordDigest(body) !== id) throw new InputError('核准紀錄內容與 ID 不符。');
          const item = { id, source: file.name, versionId: hashId(body.versionId, '$.body.versionId'), ...reviewFields(body) };
          if (reviews.has(item.id)) duplicates.push({ id: item.id, source: file.name });
          else reviews.set(item.id, item);
          continue;
        }
        version = await openVersion(value);
      }
      if (versions.has(version.id)) duplicates.push({ id: version.id, source: file.name });
      else versions.set(version.id, { data: version, source: file.name });
    } catch (error) {
      invalid.push({ source: file.name, message: error instanceof Error ? error.message : String(error) });
    }
  }

  function chronological<T extends { id: string }>(items: T[], time: (item: T) => string) {
    return items.sort((a, b) => time(a).localeCompare(time(b)) || a.id.localeCompare(b.id));
  }
  const branches = new Map<string, string[]>();
  const timeline = chronological([...versions.values()].map(({ data, source }) => ({ ...data, source })), item => item.createdAt)
    .map(item => {
      const parent = item.previousVersionId === null ? undefined : versions.get(item.previousVersionId)?.data;
      let parentStatus: 'root' | 'missing' | 'linked' | 'inconsistent' = 'root';
      let changes: ReturnType<typeof comparePlanVersions> | null = null;
      let recordedDiffMatches: boolean | null = item.previousVersionId === null ? item.recordedDiff === null : null;
      if (item.previousVersionId !== null) {
        if (!parent) parentStatus = 'missing';
        else if (parent.problem.depotId !== item.problem.depotId || parent.createdAt > item.createdAt) parentStatus = 'inconsistent';
        else {
          parentStatus = 'linked';
          changes = comparePlanVersions(matchOrders(parent.problem, item.problem).orders, parent.plan, item.plan);
          recordedDiffMatches = canonicalJson(changes) === canonicalJson(item.recordedDiff);
        }
        if (parentStatus !== 'inconsistent') {
          const children = branches.get(item.previousVersionId) ?? [];
          children.push(item.id);
          branches.set(item.previousVersionId, children);
        }
      }
      return {
        id: item.id, source: item.source, createdAt: item.createdAt, depotId: item.problem.depotId,
        previousVersionId: item.previousVersionId, parentStatus, recordedDiffMatches, changes,
        servedOrders: item.plan.totals.servedOrders, unassignedOrders: item.plan.totals.unassignedOrders,
      };
    });
  const decisions = chronological([...reviews.values()], item => item.reviewedAt).map(item => {
    const version = versions.get(item.versionId)?.data;
    const status: 'missing_version' | 'before_version' | 'linked' = !version ? 'missing_version' : item.reviewedAt < version.createdAt ? 'before_version' : 'linked';
    return { ...item, status };
  });
  const forks = [...branches].filter(([, children]) => children.length > 1).map(([parentId, childIds]) =>
    ({ parentId, parentAvailable: versions.has(parentId), childIds }));
  // Keep a loaded parent before its children even when creation timestamps are equal.
  const timelineById = new Map(timeline.map(item => [item.id, item]));
  const ordered: typeof timeline = [];
  const emitted = new Set<string>();
  function append(item: typeof timeline[number]) {
    if (emitted.has(item.id)) return;
    emitted.add(item.id);
    const parent = item.parentStatus === 'linked' && item.previousVersionId ? timelineById.get(item.previousVersionId) : undefined;
    if (parent) append(parent);
    ordered.push(item);
  }
  timeline.forEach(append);
  return { report: { versions: ordered, reviews: decisions, forks, invalid, duplicates }, versions };
}
