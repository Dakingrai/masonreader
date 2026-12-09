import { describe, expect, it } from 'vitest';
import { DEFAULT_IDLE_MS, ReadingClock } from '../src/reading-time.js';

function makeClock(opts: { idleMs?: number; maxStepMs?: number; visible?: boolean } = {}) {
  let t = 1_000_000;
  const clock = new ReadingClock({ ...opts, now: () => t });
  return {
    clock,
    step(ms: number) {
      t += ms;
      clock.advance(t);
    },
    advanceBy(ms: number, every = 2_000) {
      let rem = ms;
      while (rem > 0) {
        const d = Math.min(rem, every);
        t += d;
        clock.advance(t);
        rem -= d;
      }
    },
    jump(ms: number) {
      t += ms;
    },
    now: () => t,
  };
}

describe('ReadingClock', () => {
  it('accumulates active time and preserves fractional seconds across flushes', () => {
    const { clock, step } = makeClock();
    step(1_600);
    expect(clock.takeSeconds()).toBe(1);
    step(1_500);
    expect(clock.takeSeconds()).toBe(2); // 0.6s remainder + 1.5s = 2.1s -> 2s
    step(900);
    expect(clock.takeSeconds()).toBe(1); // 0.1s remainder + 0.9s = 1.0s
  });

  it('pauses after the 3-minute idle timeout and resumes on activity without counting the idle gap', () => {
    const { clock, advanceBy, now } = makeClock();
    // 5 minutes with no interaction -> stops accruing at 3 minutes (180s)
    advanceBy(5 * 60 * 1000);
    expect(clock.takeSeconds()).toBe(DEFAULT_IDLE_MS / 1000);

    // 10 more minutes idle -> still 0
    advanceBy(10 * 60 * 1000);
    expect(clock.takeSeconds()).toBe(0);

    // user moves mouse and reads 12 more seconds
    clock.activity(now());
    advanceBy(12_000);
    expect(clock.takeSeconds()).toBe(12);
  });

  it('pauses while the tab is hidden and resumes when visible again', () => {
    const { clock, advanceBy, now } = makeClock();
    advanceBy(20_000);
    clock.setVisible(false, now());
    expect(clock.takeSeconds()).toBe(20);

    // tab stays hidden for 10 minutes
    advanceBy(10 * 60 * 1000);
    expect(clock.takeSeconds()).toBe(0);

    // user returns to the tab and reads 15 seconds
    clock.setVisible(true, now());
    advanceBy(15_000);
    expect(clock.takeSeconds()).toBe(15);
  });

  it('caps a single jump so system sleep never adds phantom hours', () => {
    const { clock, jump, now } = makeClock({ maxStepMs: 10_000 });
    jump(4 * 60 * 60 * 1000); // laptop slept 4 hours between ticks
    clock.advance(now());
    expect(clock.takeSeconds()).toBe(10);
  });

  it('restores unsent seconds after a failed flush', () => {
    const { clock, advanceBy } = makeClock();
    advanceBy(30_000);
    const taken = clock.takeSeconds();
    expect(taken).toBe(30);
    clock.restoreSeconds(taken);
    advanceBy(5_000);
    expect(clock.takeSeconds()).toBe(35);
  });
});
