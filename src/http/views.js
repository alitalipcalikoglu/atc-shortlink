import { LinkService } from '../domain/link-service.js';

/** @typedef {import('../types.js').LinkRow} LinkRow */
/** @typedef {import('../types.js').ClickRow} ClickRow */

/** Response shapes. */
export class Views {
  /** @param {string} publicBaseUrl */
  constructor(publicBaseUrl) {
    this.base = publicBaseUrl;
    this.protocol = new URL(publicBaseUrl).protocol;
  }

  /**
   * Base URL a link is served on: `PUBLIC_BASE_URL`, or the link's own domain with the same scheme.
   * @param {string|null} domain
   */
  baseOf(domain) {
    return domain ? `${this.protocol}//${domain}` : this.base;
  }

  /**
   * @param {LinkRow} r
   * @param {number} [now]
   */
  link(r, now = Date.now()) {
    const iso = (/** @type {number|null} */ t) => (t === null ? null : new Date(Number(t)).toISOString());
    const base = this.baseOf(r.domain);
    return {
      code: r.code,
      shortUrl: `${base}/${r.code}`,
      previewUrl: `${base}/${r.code}+`,
      qrUrl: `${base}/${r.code}/qr`,
      domain: r.domain,
      url: r.url,
      permanent: r.permanent === 1,
      enabled: r.enabled === 1,
      status: LinkService.status(r, now),
      expiresAt: iso(r.expires_at),
      maxClicks: r.max_clicks,
      clicks: Number(r.clicks),
      remainingClicks: r.max_clicks === null ? null : Math.max(0, Number(r.max_clicks) - Number(r.clicks)),
      lastClickAt: iso(r.last_click_at),
      tags: /** @type {string[]} */ (JSON.parse(r.tags)),
      note: r.note,
      createdBy: r.created_by,
      utm: r.utm_mode,
      utmParams: r.utm_params ? /** @type {Record<string, string>} */ (JSON.parse(r.utm_params)) : null,
      targets: r.targets ? /** @type {import('../types.js').Target[]} */ (JSON.parse(r.targets)) : [],
      passwordProtected: r.password_hash !== null,
      interstitial: r.interstitial === 1,
      webhookUrl: r.webhook_url,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
  }

  /** @param {ClickRow} c */
  static click(c) {
    return { at: new Date(Number(c.at)).toISOString(), visitor: c.visitor, referrer: c.referrer, device: c.device, country: c.country ?? null, targetIndex: c.target_index === null || c.target_index === undefined ? null : Number(c.target_index) };
  }
}
