import type { SweepReport } from './sweep.js';

export const SWEEP_FIRST_DELAY_MS = 60_000;
export const SWEEP_INTERVAL_MS = 5 * 60_000;
type Timer = ReturnType<typeof setTimeout>;

/**
 * Runs the claims timer in this process, in the shape of webapp/reconcile-schedule.ts: the next run is set when the previous one ends,
 * so two never overlap, a failed one never reaches the process, and each logs one line:
 *
 *   [claims] sweep done sent=<n> retried=<n> abandoned=<n> reminded=<n> held=<n> missed=<n> closed=<n> purged=<n> failed=<n> duration_ms=<n>
 *   [claims] sweep failed (<error name>)
 */
export function scheduleClaimsSweep(sweep: () => Promise<SweepReport>, options: { firstDelayMs?: number; intervalMs?: number;
  now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  let timer: Timer | null = null;
  let stopped = false;
  const next = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => { timer = null; void run(); }, ms);
    timer.unref?.();
  };
  const run = async () => {
    const started = now();
    try {
      const r = await sweep();
      console.log(`[claims] sweep done sent=${r.sent} retried=${r.retried} abandoned=${r.abandoned} reminded=${r.reminded} held=${r.held} `
        + `missed=${r.missed} closed=${r.closed} purged=${r.purged} failed=${r.failed} duration_ms=${now() - started}`);
    } catch (error) {
      console.error(`[claims] sweep failed (${error instanceof Error ? error.name : 'unknown error'})`);
    }
    next(options.intervalMs ?? SWEEP_INTERVAL_MS);
  };
  next(options.firstDelayMs ?? SWEEP_FIRST_DELAY_MS);
  return { stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; } };
}
