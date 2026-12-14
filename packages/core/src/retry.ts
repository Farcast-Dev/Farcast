export type Sleep = (ms: number) => Promise<void>;

export const defaultSleep: Sleep = (ms) =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

export interface PollOptions {
  /** Maximum calls to `fn`. `Infinity` polls until `fn` returns a value or throws. */
  attempts: number;
  /** Delay after the given 0-based attempt, before the next one. Never applied after the last attempt. */
  delayMs: number | ((attempt: number) => number);
  sleep?: Sleep;
}

/**
 * Calls `fn` until it returns something other than `undefined`, sleeping between attempts.
 * Returns `undefined` when every attempt came back empty. Errors thrown by `fn` stop polling.
 */
export async function poll<T>(
  fn: (attempt: number) => Promise<T | undefined> | T | undefined,
  options: PollOptions
): Promise<T | undefined> {
  const sleep = options.sleep ?? defaultSleep;
  const attempts = Math.max(1, options.attempts);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await fn(attempt);
    if (result !== undefined) return result;
    if (attempt + 1 < attempts) {
      const delay = typeof options.delayMs === "function" ? options.delayMs(attempt) : options.delayMs;
      await sleep(delay);
    }
  }
  return undefined;
}

export const exponentialBackoff =
  (baseMs: number) =>
  (attempt: number): number =>
    baseMs * 2 ** attempt;
