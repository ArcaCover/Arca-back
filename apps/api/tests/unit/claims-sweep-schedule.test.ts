import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SweepReport } from '../../src/claims/sweep.js';
import { scheduleClaimsSweep, SWEEP_FIRST_DELAY_MS, SWEEP_INTERVAL_MS } from '../../src/claims/sweep-schedule.js';

// The claims timer as server.ts starts it: a minute after start and then every five, one run at a time, one [claims] line per run.
const REPORT: SweepReport = { sent: 1, retried: 2, abandoned: 3, reminded: 4, held: 5, missed: 6, closed: 7, purged: 8, failed: 9 };

describe('the claims timer (DN-15 §8)', () => {
  let log: ReturnType<typeof vi.spyOn>, error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const lines = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((call: unknown[]) => call.join(' '));

  it('runs a minute after start and then every five, with one line each', async () => {
    let clock = 0;
    const sweep = vi.fn(async () => { clock += 42; return REPORT; });
    const schedule = scheduleClaimsSweep(sweep, { now: () => clock });
    await vi.advanceTimersByTimeAsync(SWEEP_FIRST_DELAY_MS - 1);
    expect(sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(lines(log)).toEqual(['[claims] sweep done sent=1 retried=2 abandoned=3 reminded=4 held=5 missed=6 closed=7 purged=8 failed=9 duration_ms=42']);
    await vi.advanceTimersByTimeAsync(3 * SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(4);
    schedule.stop();
  });

  it('waits for a slow run, and survives a failed one with its name only', async () => {
    let fail!: () => void;
    const sweep = vi.fn<() => Promise<SweepReport>>()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(Object.assign(new Error('dana@firm.example'), { name: 'StoreDown' })); }))
      .mockImplementationOnce(() => { throw new TypeError('not even a promise'); })
      .mockResolvedValue(REPORT);
    const schedule = scheduleClaimsSweep(sweep);
    await vi.advanceTimersByTimeAsync(SWEEP_FIRST_DELAY_MS + 10 * SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(1);
    fail();
    await vi.advanceTimersByTimeAsync(2 * SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(3);
    expect(lines(error)).toEqual(['[claims] sweep failed (StoreDown)', '[claims] sweep failed (TypeError)']);
    schedule.stop();
  });

  it('stops, also with a run in flight, and never holds the process open', async () => {
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    let release!: () => void;
    const sweep = vi.fn(() => new Promise<SweepReport>(resolve => { release = () => resolve(REPORT); }));
    const schedule = scheduleClaimsSweep(sweep);
    expect((setTimer.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(SWEEP_FIRST_DELAY_MS);
    schedule.stop();
    release();
    await vi.advanceTimersByTimeAsync(10 * SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});
