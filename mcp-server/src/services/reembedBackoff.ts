/**
 * RE-EMBED PER-ROW BACKOFF.
 *
 * The self-heal worker re-selects every NULL/degenerate row on every sweep. A row whose
 * embed fails DETERMINISTICALLY (measured on prod: 8 contexts whose text the validator
 * rejected) was therefore retried every sweep, forever — 32 ERROR lines/hour, ~97% of prod
 * ERROR volume. This ledger spaces those retries out exponentially, counted in SWEEPS
 * (deterministic; no wall clock): after the n-th consecutive failure the row is skipped for
 * min(2^(n-1) - 1, maxSkippedSweeps) sweeps.
 *
 * Owned by the worker (ReembedWorker), passed to the engine optionally — the one-shot CLI
 * backfill runs without it and attempts every row. In-process on purpose: the NULL column
 * stays the ONE needs-reembed marker (no flag column), and a restart is a fresh attempt.
 * An entry resets when the row's embed text changes (an edit is a new input) or it succeeds,
 * and is pruned when the row leaves the needs-reembed set.
 */
import { logger } from '../utils/logger.js';
import { EmbeddingError, EmbeddingErrorType } from './embedding/types.js';

/**
 * The failures that are a property of the ROW's input, so retrying sooner cannot help: the
 * validator rejected the text, or the model returned a direction-less vector for it. Anything
 * else — connection refused, timeout, HTTP 5xx, the "all methods failed" wrap a down embedder
 * produces — is an embedder-side condition and is NOT counted (Reviewer: counting
 * an outage kept healthy rows out of search for as many sweeps again after recovery).
 */
export const DETERMINISTIC_EMBED_FAILURES: ReadonlySet<EmbeddingErrorType> = new Set([
  EmbeddingErrorType.INPUT_VALIDATION,
  EmbeddingErrorType.DEGENERATE_OUTPUT,
]);

export function isDeterministicEmbedFailure(err: unknown): boolean {
  return err instanceof EmbeddingError && DETERMINISTIC_EMBED_FAILURES.has(err.type);
}

interface BackoffEntry {
  failures: number;
  /** Sweep number at/after which the row is attempted again. */
  eligibleAtSweep: number;
  /** The embed text that failed — a different text is a new input. Bounded: failing rows only. */
  text: string;
  reason: string;
}

export interface BackoffEntryView {
  key: string;
  failures: number;
  eligibleAtSweep: number;
  reason: string;
}

export class ReembedBackoff {
  private entries = new Map<string, BackoffEntry>();
  private seen = new Set<string>();
  private sweep = 0;

  constructor(private readonly maxSkippedSweeps: number) {}

  /** Start a sweep. Call once per sweep, before the engine runs. */
  beginSweep(): number {
    this.sweep++;
    this.seen.clear();
    return this.sweep;
  }

  /** Is this selected row deferred this sweep? Also marks the row as still needing an embed. */
  shouldDefer(key: string, text: string): boolean {
    this.seen.add(key);
    const e = this.entries.get(key);
    if (!e) return false;
    if (e.text !== text) {
      this.entries.delete(key); // the input changed — it is a new attempt, not a retry
      return false;
    }
    return this.sweep < e.eligibleAtSweep;
  }

  /**
   * Record a DETERMINISTIC failed attempt (see isDeterministicEmbedFailure — the engine filters);
   * returns the number of sweeps the row will now be skipped.
   */
  recordFailure(key: string, text: string, reason: string): number {
    const prev = this.entries.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    const skip = Math.min(2 ** (failures - 1) - 1, this.maxSkippedSweeps);
    this.entries.set(key, { failures, eligibleAtSweep: this.sweep + 1 + skip, text, reason });
    if (skip > 0) {
      logger.warn(
        `🩹 Re-embed backoff: ${key} failed ${failures}× consecutively — skipping it for the next ${skip} sweep(s). ` +
        `Reason: ${reason.slice(0, 300)}`,
      );
    }
    return skip;
  }

  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  /** End a sweep: forget rows that are no longer in the needs-reembed set (healed elsewhere / deleted). */
  endSweep(): void {
    for (const key of this.entries.keys()) if (!this.seen.has(key)) this.entries.delete(key);
  }

  /** Rows currently tracked, for status/tests. */
  snapshot(): BackoffEntryView[] {
    return [...this.entries].map(([key, e]) => ({ key, failures: e.failures, eligibleAtSweep: e.eligibleAtSweep, reason: e.reason }));
  }

  reset(): void {
    this.entries.clear();
    this.seen.clear();
    this.sweep = 0;
  }
}
