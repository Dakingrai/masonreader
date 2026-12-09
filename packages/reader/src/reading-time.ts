/*
 * Tracks active reading time for an open paper.
 *
 * Time accrues only while the tab is visible and the reader has seen pointer, wheel, scroll,
 * touch, or keyboard activity within the idle window (default 3 minutes). Each tick is bounded
 * by maxStepMs so system sleep or long background throttling never adds phantom time.
 */

export const DEFAULT_IDLE_MS = 3 * 60 * 1000;
export const DEFAULT_FLUSH_MS = 30 * 1000;
const DEFAULT_TICK_MS = 2 * 1000;
const DEFAULT_MAX_STEP_MS = 10 * 1000;
const MAX_RESTORED_MS = 60 * 60 * 1000;

export interface ReadingClockOptions {
  idleMs?: number;
  maxStepMs?: number;
  visible?: boolean;
  now?: () => number;
}

/** Pure state machine for active reading time; no DOM dependencies so it can be unit-tested directly. */
export class ReadingClock {
  private readonly idleMs: number;
  private readonly maxStepMs: number;
  private readonly now: () => number;
  private visible: boolean;
  private lastActivityAt: number;
  private lastTickAt: number;
  private pendingMs = 0;

  constructor(opts: ReadingClockOptions = {}) {
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.maxStepMs = opts.maxStepMs ?? DEFAULT_MAX_STEP_MS;
    this.now = opts.now ?? (() => Date.now());
    this.visible = opts.visible ?? true;
    const t = this.now();
    this.lastActivityAt = t;
    this.lastTickAt = t;
  }

  /** Advances the clock to `t`, crediting any active time since the previous tick. */
  advance(t = this.now()): void {
    if (t <= this.lastTickAt) {
      this.lastTickAt = t;
      return;
    }
    if (this.visible) {
      const activeEnd = Math.min(t, this.lastActivityAt + this.idleMs);
      if (activeEnd > this.lastTickAt) {
        this.pendingMs += Math.min(activeEnd - this.lastTickAt, this.maxStepMs);
      }
    }
    this.lastTickAt = t;
  }

  /** Records user interaction, resetting the idle deadline. */
  activity(t = this.now()): void {
    this.advance(t);
    this.lastActivityAt = t;
  }

  /** Updates tab visibility. Becoming visible also refreshes the idle deadline. */
  setVisible(visible: boolean, t = this.now()): void {
    this.advance(t);
    this.visible = visible;
    if (visible) this.lastActivityAt = t;
  }

  /** Returns whole seconds accumulated so far and keeps any fractional remainder. */
  takeSeconds(t = this.now()): number {
    this.advance(t);
    const secs = Math.floor(this.pendingMs / 1000);
    if (secs > 0) this.pendingMs -= secs * 1000;
    return secs;
  }

  /** Puts unsent seconds back after a transient flush failure. */
  restoreSeconds(seconds: number): void {
    if (seconds > 0) this.pendingMs = Math.min(this.pendingMs + seconds * 1000, MAX_RESTORED_MS);
  }
}

export interface ReadingTimerOptions {
  send: (seconds: number, keepalive: boolean) => Promise<void> | void;
  idleMs?: number;
  flushMs?: number;
  tickMs?: number;
}

const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'wheel', 'keydown', 'touchstart', 'scroll'] as const;

/** Starts tracking active reading time in the browser; returns a stop() function that flushes and cleans up. */
export function startReadingTimer(opts: ReadingTimerOptions): () => void {
  const clock = new ReadingClock({
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    visible: document.visibilityState === 'visible',
  });
  let stopped = false;
  let lastPointerMoveAt = 0;

  const flush = (keepalive: boolean) => {
    const seconds = clock.takeSeconds();
    if (seconds < 1) return;
    Promise.resolve(opts.send(seconds, keepalive)).catch(() => {
      if (!keepalive && !stopped) clock.restoreSeconds(seconds);
    });
  };

  const onActivity = (e: Event) => {
    if (e.type === 'pointermove') {
      const t = Date.now();
      if (t - lastPointerMoveAt < 500) return;
      lastPointerMoveAt = t;
    }
    clock.activity();
  };

  const onVisibility = () => {
    const visible = document.visibilityState === 'visible';
    clock.setVisible(visible);
    if (!visible) flush(true);
  };

  const onPageHide = () => flush(true);

  for (const name of ACTIVITY_EVENTS) window.addEventListener(name, onActivity, { capture: true, passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);

  const tickTimer = setInterval(() => clock.advance(), opts.tickMs ?? DEFAULT_TICK_MS);
  const flushTimer = setInterval(() => flush(false), opts.flushMs ?? DEFAULT_FLUSH_MS);

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(tickTimer);
    clearInterval(flushTimer);
    for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, onActivity, { capture: true });
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    flush(true);
  };
}
