/**
 * One spelling per host name, so a comparison cannot be dodged by writing the same host differently.
 * The URL parser already lower-cases, decodes percent escapes, maps full-width characters, converts
 * international names to punycode and shortened IPv4 forms to dotted ones; the one thing it keeps
 * is the trailing dot of a fully qualified name (`evil.com.` is `evil.com`).
 */
export class HostName {
  /** @param {string} hostname The `hostname` of a parsed URL or of a request. */
  static canonical(hostname) {
    return hostname.toLowerCase().replace(/\.+$/, '');
  }

  /**
   * A host name written by the operator (`Bücher.example`, `evil.com.`, `10.0.0.1`), in the spelling
   * destinations are compared in; null when it is not a bare host name.
   * @param {string} raw
   */
  static parse(raw) {
    if (/[\s/\\?#@%*]|\]:|^[^[]*:|^\./.test(raw)) return null;
    try {
      return HostName.canonical(new URL(`http://${raw}`).hostname) || null;
    } catch {
      return null;
    }
  }
}
