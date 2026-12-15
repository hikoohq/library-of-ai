import type { SessionRecordSourceKind } from "@hikoo-core/ai-law-contracts";

export interface SessionGenerationRecordLike {
  sourceKind: SessionRecordSourceKind;
  recordId?: string;
  predecessorRecordId?: string;
  workspaceId?: string;
  memberId?: string;
  relayThreadId?: string;
  createdAt?: string;
  updatedAt?: string;
  active?: boolean;
}

export interface SessionGenerationGroup<T extends SessionGenerationRecordLike> {
  /** Objective group key: seat:<ws>:<member> | chain:<oldestRecordId> | single:<itemKey> */
  readonly groupKey: string;
  /** Generations ordered from generation 1 (oldest) to generation N (latest). */
  readonly generations: readonly T[];
  /** Default representative item: generations[N - 1]. */
  readonly latest: T;
  /** True if any generation in the group is active. */
  readonly active: boolean;
  /** Latest timestamp across all generations (updatedAt ?? createdAt). */
  readonly sortTimestamp: string;
}

function clean(value?: string | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanPredecessorId(item: SessionGenerationRecordLike): string {
  const pred = clean(item.predecessorRecordId);
  if (!pred) return "";
  const selfId = clean(item.recordId);
  if (selfId && pred === selfId) return "";
  return pred;
}

function parseTimestamp(iso?: string): number | null {
  const s = clean(iso);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function compareOptionalTimeAsc(a?: string, b?: string): number {
  const ta = parseTimestamp(a);
  const tb = parseTimestamp(b);
  if (ta !== null && tb !== null) {
    if (ta !== tb) return ta - tb;
    return clean(a).localeCompare(clean(b));
  }
  if (ta === null && tb === null) return clean(a).localeCompare(clean(b));
  return ta === null ? -1 : 1;
}

function compareTimeAsc<T extends SessionGenerationRecordLike>(
  a: T,
  b: T,
  getKey: (item: T) => string,
): number {
  const primaryA = clean(a.createdAt) || clean(a.updatedAt);
  const primaryB = clean(b.createdAt) || clean(b.updatedAt);
  const byPrimary = compareOptionalTimeAsc(primaryA, primaryB);
  if (byPrimary !== 0) return byPrimary;

  const byUpdated = compareOptionalTimeAsc(a.updatedAt, b.updatedAt);
  if (byUpdated !== 0) return byUpdated;

  const idA = clean(a.recordId) || getKey(a);
  const idB = clean(b.recordId) || getKey(b);
  return idA.localeCompare(idB);
}

function maxTimestamp<T extends SessionGenerationRecordLike>(items: readonly T[]): string {
  let best = "";
  let bestMs: number | null = null;
  for (const item of items) {
    const candidate = clean(item.updatedAt) || clean(item.createdAt);
    if (!candidate) continue;
    const ms = parseTimestamp(candidate);
    if (!best) {
      best = candidate;
      bestMs = ms;
      continue;
    }
    if (ms !== null && bestMs !== null) {
      if (ms > bestMs || (ms === bestMs && candidate > best)) {
        best = candidate;
        bestMs = ms;
      }
    } else if (ms !== null && bestMs === null) {
      best = candidate;
      bestMs = ms;
    } else if (ms === null && bestMs === null && candidate > best) {
      best = candidate;
    }
  }
  return best;
}

function canLinkExplicitEdge(a: SessionGenerationRecordLike, b: SessionGenerationRecordLike): boolean {
  const idA = clean(a.recordId);
  const idB = clean(b.recordId);
  if (!idA || !idB || idA === idB) return false;
  if (a.sourceKind !== b.sourceKind) return false;
  if (a.sourceKind === "relay") {
    const threadA = clean(a.relayThreadId);
    const threadB = clean(b.relayThreadId);
    return Boolean(threadA) && threadA === threadB;
  }
  if (a.sourceKind === "workspace") {
    const wsA = clean(a.workspaceId);
    const wsB = clean(b.workspaceId);
    return Boolean(wsA) && wsA === wsB && clean(a.memberId) === clean(b.memberId);
  }
  if (a.sourceKind === "native") return false;
  return true;
}

function orderGenerations<T extends SessionGenerationRecordLike>(
  groupItems: readonly T[],
  getKey: (item: T) => string,
  allowSeatEdges: boolean,
): T[] {
  const n = groupItems.length;
  if (n <= 1) return [...groupItems];

  const byRecordId = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const recId = clean(groupItems[i].recordId);
    if (recId && !byRecordId.has(recId)) {
      byRecordId.set(recId, i);
    }
  }

  const adj: number[][] = Array.from({ length: n }, () => []);
  const inDegree = new Array<number>(n).fill(0);

  for (let currIdx = 0; currIdx < n; currIdx += 1) {
    const curr = groupItems[currIdx];
    const predId = cleanPredecessorId(curr);
    if (!predId) continue;
    const predIdx = byRecordId.get(predId);
    if (predIdx === undefined || predIdx === currIdx) continue;
    const pred = groupItems[predIdx];
    const edgeAllowed = allowSeatEdges || canLinkExplicitEdge(pred, curr);
    if (!edgeAllowed) continue;
    if (!adj[predIdx].includes(currIdx)) {
      adj[predIdx].push(currIdx);
      inDegree[currIdx] += 1;
    }
  }

  const cmpIdx = (i: number, j: number) => compareTimeAsc(groupItems[i], groupItems[j], getKey);
  const ready: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (inDegree[i] === 0) ready.push(i);
  }

  const visited = new Set<number>();
  const ordered: T[] = [];

  while (ready.length > 0) {
    ready.sort(cmpIdx);
    const next = ready.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);
    ordered.push(groupItems[next]);
    for (const neighbor of adj[next]) {
      inDegree[neighbor] -= 1;
      if (inDegree[neighbor] === 0 && !visited.has(neighbor)) {
        ready.push(neighbor);
      }
    }
  }

  if (ordered.length < n) {
    const remaining: number[] = [];
    for (let i = 0; i < n; i += 1) {
      if (!visited.has(i)) remaining.push(i);
    }
    remaining.sort(cmpIdx);
    for (const idx of remaining) {
      ordered.push(groupItems[idx]);
    }
  }

  return ordered;
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root];
    let cur = x;
    while (this.parent[cur] !== root) {
      const next = this.parent[cur];
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

export function groupSessionGenerations<T extends SessionGenerationRecordLike>(
  items: readonly T[],
  getKey: (item: T) => string,
): SessionGenerationGroup<T>[] {
  if (items.length === 0) return [];

  const seatBuckets = new Map<string, T[]>();
  const nonSeatItems: T[] = [];

  for (const item of items) {
    const wsId = clean(item.workspaceId);
    const memberId = clean(item.memberId);
    if (item.sourceKind === "workspace" && wsId && memberId) {
      const seatKey = `seat:${wsId}:${memberId}`;
      const bucket = seatBuckets.get(seatKey);
      if (bucket) bucket.push(item);
      else seatBuckets.set(seatKey, [item]);
    } else {
      nonSeatItems.push(item);
    }
  }

  const groups: SessionGenerationGroup<T>[] = [];

  for (const [seatKey, bucket] of seatBuckets) {
    const generations = orderGenerations(bucket, getKey, true);
    groups.push({
      groupKey: seatKey,
      generations,
      latest: generations[generations.length - 1],
      active: generations.some((g) => Boolean(g.active)),
      sortTimestamp: maxTimestamp(generations),
    });
  }

  if (nonSeatItems.length > 0) {
    const uf = new UnionFind(nonSeatItems.length);
    const recordIdToIdx = new Map<string, number>();
    for (let i = 0; i < nonSeatItems.length; i += 1) {
      const recId = clean(nonSeatItems[i].recordId);
      if (recId && !recordIdToIdx.has(recId)) {
        recordIdToIdx.set(recId, i);
      }
    }

    for (let bIdx = 0; bIdx < nonSeatItems.length; bIdx += 1) {
      const b = nonSeatItems[bIdx];
      const predId = cleanPredecessorId(b);
      if (!predId) continue;
      const aIdx = recordIdToIdx.get(predId);
      if (aIdx === undefined || aIdx === bIdx) continue;
      if (canLinkExplicitEdge(nonSeatItems[aIdx], b)) {
        uf.union(aIdx, bIdx);
      }
    }

    const components = new Map<number, T[]>();
    for (let i = 0; i < nonSeatItems.length; i += 1) {
      const root = uf.find(i);
      const bucket = components.get(root);
      if (bucket) bucket.push(nonSeatItems[i]);
      else components.set(root, [nonSeatItems[i]]);
    }

    for (const bucket of components.values()) {
      const generations = orderGenerations(bucket, getKey, false);
      const oldest = generations[0];
      const groupKey =
        generations.length >= 2 && clean(oldest.recordId)
          ? `chain:${clean(oldest.recordId)}`
          : `single:${getKey(oldest)}`;
      groups.push({
        groupKey,
        generations,
        latest: generations[generations.length - 1],
        active: generations.some((g) => Boolean(g.active)),
        sortTimestamp: maxTimestamp(generations),
      });
    }
  }

  return groups;
}
