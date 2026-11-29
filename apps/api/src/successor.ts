/**
 * After a handover (or a takeover found on waking) this instance stands down
 * and waits to be stopped (ADR 0009). If its successor then dies before it
 * serves, nothing holds the command log and the site answers 503 until some
 * process restarts. The superseded instance watches for that: it checks, on
 * a short-lived connection and without taking the lock, whether any session
 * holds the writer lock. Free on two checks in a row, the successor is gone,
 * and the process exits so the platform restarts it; on restart it takes the
 * free lock and replays as usual.
 */

/** How often a superseded instance checks the writer lock. */
export const SUCCESSOR_CHECK_MS = 10_000;
/** Consecutive free checks that mean the successor is gone. */
const CONFIRMATIONS = 2;

export interface SuccessorWatchOptions {
  /** True if some session holds the writer lock. Must not take the lock itself. */
  readonly lockHeld: () => Promise<boolean>;
  readonly everyMs?: number;
  /** Called once, with the number of consecutive free checks; checking then stops. */
  readonly onLost: (checks: number) => void;
  /** A check that failed counts as "held": the database may simply be unreachable. */
  readonly onError?: (error: unknown) => void;
}

export interface SuccessorWatch {
  stop(): void;
}

/** Checks every `everyMs` (one check at a time) until stopped or the successor is lost. */
export function watchSuccessor(options: SuccessorWatchOptions): SuccessorWatch {
  const everyMs = options.everyMs ?? SUCCESSOR_CHECK_MS;
  let free = 0;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const check = async () => {
    let held = true;
    try {
      held = await options.lockHeld();
    } catch (error) {
      options.onError?.(error);
    }
    if (stopped) return;
    free = held ? 0 : free + 1;
    if (free >= CONFIRMATIONS) {
      stopped = true;
      options.onLost(free);
      return;
    }
    schedule();
  };
  const schedule = () => {
    timer = setTimeout(() => void check(), everyMs);
    timer.unref();
  };

  schedule();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
