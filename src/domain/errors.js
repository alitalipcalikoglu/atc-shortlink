/**
 * Domain error with a stable machine-readable code and the HTTP status the API maps it to.
 */
export class LinkError extends Error {
  /** @type {Record<string, number>} */
  static STATUS = {
    LINK_NOT_FOUND: 404,
    LINK_GONE: 410,
    SLUG_TAKEN: 409,
    SLUG_RESERVED: 400,
    INVALID_URL: 400,
    HOST_BLOCKED: 400,
    URL_UNSAFE: 400,
    INVALID_EXPIRY: 400,
    QR_TOO_LONG: 400,
    INVALID_CURSOR: 400,
    INVALID_UTM: 400,
    INVALID_PASSWORD: 400,
    INVALID_TARGETS: 400,
    DOMAIN_NOT_ALLOWED: 400,
    INVALID_WEBHOOK_URL: 400,
    WEBHOOKS_DISABLED: 400,
    INVALID_RANGE: 400,
    URL_CHECK_UNAVAILABLE: 503,
    FORBIDDEN: 403,
    RATE_LIMITED: 429,
  };

  /**
   * @param {keyof typeof LinkError.STATUS} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
    this.statusCode = LinkError.STATUS[code];
    this.details = details;
  }
}
