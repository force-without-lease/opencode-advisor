// Ported from oh-my-pi packages/coding-agent/src/advisor/emission-guard.ts (MIT).
// Drops duplicate, content-free, and over-budget advise() calls before they reach the primary.

export function normalizeAdvisorNote(note: string): string {
  return note
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const NOISE = new Set([
  'stop', 'stop here', 'stop now', 'halt', 'abort',
  'done', 'task done', 'task complete', 'complete', 'finished', 'ok', 'okay', 'ok done',
  'no issue', 'no issues', 'no issue continue', 'no concerns', 'no concern', 'nothing to add',
  'nothing to flag', 'nothing to report', 'no notes', 'no further input', 'no further input needed',
  'no further input required', 'no further watcher input', 'no further watcher input needed',
  'no further advice', 'no further advice needed',
  'lgtm', 'looks good', 'all good', 'agent is on track', 'agent on track', 'on track', 'continue', 'carry on',
]);

const HISTORY_CAPACITY = 4096;
export const MAX_BUDGET_PER_UPDATE = 32;
export const DEFAULT_BUDGET_PER_UPDATE = 4;

export type SuppressionReason = 'empty' | 'noise' | 'duplicate' | 'rate-limit';
export interface Admission {
  accepted: boolean;
  reason?: SuppressionReason;
  /** A still-pending note from the same update that this admission displaced; the caller drops it. */
  displacedKey?: string;
}

export class EmissionGuard {
  #seen = new Map<string, number>();
  #seenOrder: string[] = [];
  #slots: { key: string; rank: number; pending: boolean }[] = [];
  readonly #budget: number;

  constructor(budgetPerUpdate?: number) {
    this.#budget =
      typeof budgetPerUpdate === 'number' && Number.isFinite(budgetPerUpdate)
        ? Math.min(MAX_BUDGET_PER_UPDATE, Math.max(1, Math.trunc(budgetPerUpdate)))
        : DEFAULT_BUDGET_PER_UPDATE;
  }

  reset(): void {
    this.#seen.clear();
    this.#seenOrder.length = 0;
    this.#slots = [];
  }

  beginUpdate(): void {
    this.#slots = [];
  }

  /** A still-pending note re-raised at a strictly higher severity escalates in place, with no new budget. */
  escalatePending(note: string, rank: number): void {
    const key = normalizeAdvisorNote(note);
    if (!key || rank <= (this.#seen.get(key) ?? 0)) return;
    this.#record(key, rank);
    const slot = this.#slots.find((s) => s.key === key);
    if (slot && slot.rank < rank) slot.rank = rank;
  }

  markRouted(note: string): void {
    const slot = this.#slots.find((s) => s.key === normalizeAdvisorNote(note));
    if (slot) slot.pending = false;
  }

  #record(key: string, rank: number): void {
    const isNew = !this.#seen.has(key);
    this.#seen.set(key, rank);
    if (!isNew) return;
    this.#seenOrder.push(key);
    if (this.#seenOrder.length > HISTORY_CAPACITY) {
      const stale = this.#seenOrder.shift();
      if (stale !== undefined) this.#seen.delete(stale);
    }
  }

  admit(note: string, opts: { rank: number; pending: boolean }): Admission {
    const key = normalizeAdvisorNote(note);
    if (!key) return { accepted: false, reason: 'empty' };
    if (NOISE.has(key)) return { accepted: false, reason: 'noise' };
    const { rank } = opts;
    if (rank <= (this.#seen.get(key) ?? 0)) return { accepted: false, reason: 'duplicate' };
    let displacedKey: string | undefined;
    const own = this.#slots.find((s) => s.key === key);
    if (rank >= 3) {
      if (own?.pending) this.#slots.splice(this.#slots.indexOf(own), 1);
    } else if (own) {
      own.rank = rank;
    } else if (this.#slots.length < this.#budget) {
      this.#slots.push({ key, rank, pending: opts.pending });
    } else {
      let min = -1;
      for (let i = 0; i < this.#slots.length; i++) {
        if (!this.#slots[i]!.pending) continue;
        if (min === -1 || this.#slots[i]!.rank < this.#slots[min]!.rank) min = i;
      }
      if (min === -1 || rank <= this.#slots[min]!.rank) return { accepted: false, reason: 'rate-limit' };
      displacedKey = this.#slots[min]!.key;
      this.#slots[min] = { key, rank, pending: opts.pending };
    }
    this.#record(key, rank);
    return displacedKey === undefined ? { accepted: true } : { accepted: true, displacedKey };
  }
}
