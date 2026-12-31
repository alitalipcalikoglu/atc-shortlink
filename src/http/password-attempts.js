/**
 * Password attempts per client address and link, in a fixed window from the first one. Only attempts
 * on links that exist and have a password are recorded, so requests for made-up codes neither use up
 * room here nor push a counter out. Kept in memory of the one serving process: a restart forgets it.
 */
export class PasswordAttempts {
  static WINDOW_MS = 15 * 60_000;
  static MAX_ENTRIES = 100_000;

  /** @type {Map<string, { count: number, resetAt: number }>} In the order the windows end. */
  #windows = new Map();

  /** @param {{ max: number, now?: () => number }} o */
  constructor({ max, now = Date.now }) {
    this.max = max;
    this.now = now;
  }

  /**
   * Record an attempt.
   * @param {string} address @param {string} code
   * @returns {number} 0 when it may go on, else the seconds until the window ends.
   */
  take(address, code) {
    const now = this.now();
    for (const [key, w] of this.#windows) {
      if (w.resetAt > now && this.#windows.size <= PasswordAttempts.MAX_ENTRIES) break;
      this.#windows.delete(key);
    }
    const key = `${address}|${code}`;
    const w = this.#windows.get(key);
    if (!w) {
      this.#windows.set(key, { count: 1, resetAt: now + PasswordAttempts.WINDOW_MS });
      return 0;
    }
    if (w.count >= this.max) return Math.ceil((w.resetAt - now) / 1000);
    w.count++;
    return 0;
  }
}
