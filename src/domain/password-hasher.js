import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * scrypt password hashes for protected links, stored as `scrypt$N$r$p$salt$hash` (base64url). The
 * parameters travel with the hash so they can be raised later without breaking stored links.
 */
export class PasswordHasher {
  static N = 16_384;
  static R = 8;
  static P = 1;
  static KEY_LENGTH = 32;
  static MIN_LENGTH = 4;
  static MAX_LENGTH = 200;

  /**
   * @param {string} password
   * @returns {Promise<string>}
   */
  static async hash(password) {
    const salt = randomBytes(16);
    const key = await PasswordHasher.#derive(password, salt, PasswordHasher.N, PasswordHasher.R, PasswordHasher.P);
    return ['scrypt', PasswordHasher.N, PasswordHasher.R, PasswordHasher.P, salt.toString('base64url'), key.toString('base64url')].join('$');
  }

  /**
   * Constant-time comparison; a malformed stored hash never matches.
   * @param {string} password
   * @param {string} stored
   * @returns {Promise<boolean>}
   */
  static async verify(password, stored) {
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [n, r, p] = parts.slice(1, 4).map(Number);
    if (![n, r, p].every((x) => Number.isInteger(x) && x > 0) || n > 1_048_576 || r > 32 || p > 16) return false;
    const expected = Buffer.from(parts[5], 'base64url');
    if (expected.length !== PasswordHasher.KEY_LENGTH) return false;
    const actual = await PasswordHasher.#derive(password.slice(0, PasswordHasher.MAX_LENGTH), Buffer.from(parts[4], 'base64url'), n, r, p);
    return timingSafeEqual(actual, expected);
  }

  /**
   * @param {string} password @param {Buffer} salt @param {number} n @param {number} r @param {number} p
   * @returns {Promise<Buffer>}
   */
  static #derive(password, salt, n, r, p) {
    return new Promise((resolve, reject) => {
      scrypt(password.normalize('NFKC'), salt, PasswordHasher.KEY_LENGTH, { N: n, r, p, maxmem: 128 * n * r * 2 }, (err, key) => (err ? reject(err) : resolve(key)));
    });
  }
}
