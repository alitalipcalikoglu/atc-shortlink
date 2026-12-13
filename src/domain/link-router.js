import { createHash } from 'node:crypto';
import { LinkError } from './errors.js';

/** @typedef {import('../types.js').LinkRow} LinkRow */
/** @typedef {import('../types.js').Target} Target */
/** @typedef {import('../types.js').TargetInput} TargetInput */
/** @typedef {import('../types.js').UtmMode} UtmMode */

/**
 * @typedef {object} VisitContext
 * @property {string|null} country   ISO 3166-1 alpha-2, upper case (from `X-Geo-Country`).
 * @property {string} device         Device class of the user agent.
 * @property {string|null} lang      Primary language subtag of `Accept-Language`, lower case.
 * @property {string} abKey          Sticky A/B key (the `sl_ab` cookie value).
 * @property {URLSearchParams} [query]  Query string of the short link request (UTM passthrough).
 */

/**
 * Where a link sends one visit: the targeting rules, the weighted A/B split and the UTM handling.
 *
 * Targets are matched in full (every listed criterion must fit; a target with no criteria matches
 * everyone). The matching targets share the traffic by `weight` (1-100, default 100): when their
 * weights add up to less than 100, the remainder goes to the link's own `url`; at 100 or more they
 * split it in proportion. The choice is drawn from a hash of the visitor's `sl_ab` key and the
 * link code, so one visitor keeps seeing the same variant of a link, while their variants of two
 * different links are independent.
 */
export class LinkRouter {
  static MAX_TARGETS = 20;
  static DEVICES = ['desktop', 'mobile', 'bot', 'other'];
  static UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id'];
  static UTM_MODES = ['passthrough', 'strip', 'fixed'];
  static MAX_UTM_VALUE = 200;

  /**
   * Validate and normalise targets; urls go through `normaliseUrl` (the same checks as the main url).
   * @param {TargetInput[]|null|undefined} input
   * @param {(url: string) => string} normaliseUrl
   * @returns {string|null} JSON for the `targets` column, null when there are none.
   */
  static targets(input, normaliseUrl) {
    if (input === undefined || input === null || input.length === 0) return null;
    if (input.length > LinkRouter.MAX_TARGETS) throw new LinkError('INVALID_TARGETS', `at most ${LinkRouter.MAX_TARGETS} targets`);
    /** @type {Target[]} */
    const out = input.map((t, i) => {
      const weight = t.weight ?? 100;
      if (!Number.isInteger(weight) || weight < 1 || weight > 100) throw new LinkError('INVALID_TARGETS', `targets[${i}].weight must be an integer 1-100`);
      /** @type {Target['match']} */
      const match = {};
      const m = t.match ?? {};
      const list = (/** @type {string|string[]|undefined} */ v) => (v === undefined ? undefined : (Array.isArray(v) ? v : [v]));
      const country = list(m.country);
      if (country) {
        if (!country.length || !country.every((c) => /^[A-Za-z]{2}$/.test(c))) throw new LinkError('INVALID_TARGETS', `targets[${i}].match.country must be ISO 3166-1 alpha-2 codes`);
        match.country = [...new Set(country.map((c) => c.toUpperCase()))];
      }
      const device = list(m.device);
      if (device) {
        if (!device.length || !device.every((d) => LinkRouter.DEVICES.includes(d))) throw new LinkError('INVALID_TARGETS', `targets[${i}].match.device must be one of ${LinkRouter.DEVICES.join(', ')}`);
        match.device = [...new Set(device)];
      }
      const lang = list(m.lang);
      if (lang) {
        if (!lang.length || !lang.every((l) => /^[A-Za-z]{2,3}$/.test(l))) throw new LinkError('INVALID_TARGETS', `targets[${i}].match.lang must be primary language subtags (en, tr, ...)`);
        match.lang = [...new Set(lang.map((l) => l.toLowerCase()))];
      }
      let url;
      try {
        url = normaliseUrl(t.url);
      } catch (err) {
        if (err instanceof LinkError) throw new LinkError(err.code, `targets[${i}].url: ${err.message}`);
        throw err;
      }
      return { match, url, weight };
    });
    return JSON.stringify(out);
  }

  /**
   * @param {UtmMode|undefined} mode
   * @param {Record<string, string>|null|undefined} params
   * @returns {{ mode: UtmMode, params: string|null }}
   */
  static utm(mode = 'passthrough', params) {
    if (!LinkRouter.UTM_MODES.includes(mode)) throw new LinkError('INVALID_UTM', `utm must be one of ${LinkRouter.UTM_MODES.join(', ')}`);
    const has = params !== undefined && params !== null && Object.keys(params).length > 0;
    if (mode !== 'fixed') {
      if (has) throw new LinkError('INVALID_UTM', 'utmParams is only used with utm: "fixed"');
      return { mode, params: null };
    }
    if (!has) throw new LinkError('INVALID_UTM', 'utm: "fixed" needs utmParams');
    for (const [k, v] of Object.entries(/** @type {Record<string, string>} */ (params))) {
      if (!LinkRouter.UTM_KEYS.includes(k)) throw new LinkError('INVALID_UTM', `utmParams key "${k}" is not one of ${LinkRouter.UTM_KEYS.join(', ')}`);
      if (typeof v !== 'string' || v.length === 0 || v.length > LinkRouter.MAX_UTM_VALUE) throw new LinkError('INVALID_UTM', `utmParams.${k} must be 1-${LinkRouter.MAX_UTM_VALUE} characters`);
    }
    return { mode, params: JSON.stringify(params) };
  }

  /** @param {LinkRow} row @returns {Target[]} */
  static parsedTargets(row) {
    return row.targets ? /** @type {Target[]} */ (JSON.parse(row.targets)) : [];
  }

  /**
   * The destination of one visit.
   * @param {LinkRow} row
   * @param {VisitContext} ctx
   * @returns {{ url: string, targetIndex: number|null, split: boolean }}  `split`: a weighted draw decided it (the visitor needs a sticky key).
   */
  static choose(row, ctx) {
    const targets = LinkRouter.parsedTargets(row);
    /** @type {{ t: Target, i: number }[]} */
    const matching = [];
    targets.forEach((t, i) => { if (LinkRouter.#matches(t.match, ctx)) matching.push({ t, i }); });
    let url = row.url;
    let targetIndex = null;
    let split = false;
    if (matching.length) {
      const sum = matching.reduce((a, m) => a + (m.t.weight ?? 100), 0);
      const scale = Math.max(100, sum);
      split = matching.length > 1 || sum < 100;
      const draw = split ? LinkRouter.bucket(ctx.abKey, row.code) * scale : 0;
      let acc = 0;
      for (const m of matching) {
        acc += m.t.weight ?? 100;
        if (draw < acc) { url = m.t.url; targetIndex = m.i; break; }
      }
    }
    return { url: LinkRouter.applyUtm(url, row.utm_mode, row.utm_params, ctx.query), targetIndex, split };
  }

  /**
   * Deterministic value in [0, 1) for a visitor key and a link.
   * @param {string} key @param {string} code
   */
  static bucket(key, code) {
    return createHash('sha256').update(key).update('\n').update(code).digest().readUInt32BE(0) / 2 ** 32;
  }

  /**
   * @param {string} target
   * @param {UtmMode} mode
   * @param {string|null} fixed  JSON of the fixed utm_* values.
   * @param {URLSearchParams} [incoming]
   */
  static applyUtm(target, mode, fixed, incoming) {
    const u = new URL(target);
    if (mode === 'passthrough') {
      if (!incoming) return target;
      let changed = false;
      for (const k of LinkRouter.UTM_KEYS) {
        const v = incoming.get(k);
        if (v !== null && v.length > 0 && v.length <= LinkRouter.MAX_UTM_VALUE) { u.searchParams.set(k, v); changed = true; }
      }
      return changed ? u.href : target;
    }
    const before = u.searchParams.size;
    for (const k of [...u.searchParams.keys()]) if (k.toLowerCase().startsWith('utm_')) u.searchParams.delete(k);
    if (mode === 'fixed' && fixed) for (const [k, v] of Object.entries(/** @type {Record<string, string>} */ (JSON.parse(fixed)))) u.searchParams.set(k, v);
    return mode === 'strip' && before === u.searchParams.size ? target : u.href;
  }

  /**
   * Primary language subtag of the first entry of an `Accept-Language` header.
   * @param {string|undefined} header
   */
  static language(header) {
    if (!header) return null;
    const best = header.split(',').map((part, i) => {
      const [tag, ...params] = part.trim().split(';');
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      return { tag: tag.trim(), q: q ? Number(q.slice(2)) : 1, i };
    }).filter((x) => /^[A-Za-z]{2,3}(-|$)/.test(x.tag) && Number.isFinite(x.q) && x.q > 0)
      .sort((a, b) => b.q - a.q || a.i - b.i)[0];
    return best ? best.tag.split('-')[0].toLowerCase() : null;
  }

  /** @param {Target['match']} match @param {VisitContext} ctx */
  static #matches(match, ctx) {
    if (match.country && (!ctx.country || !match.country.includes(ctx.country))) return false;
    if (match.device && !match.device.includes(ctx.device)) return false;
    if (match.lang && (!ctx.lang || !match.lang.includes(ctx.lang))) return false;
    return true;
  }
}
