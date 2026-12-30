import { PreviewPage } from './preview-page.js';

/**
 * HTML for the two gates in front of a redirect: the password form of a protected link and the
 * interstitial page that shows the destination first. No script at all: the form is a plain POST
 * back to the same path and the interstitial forwards with `<meta http-equiv="refresh">`.
 */
export class GatePage {
  /** The interstitial: styles only. */
  static CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

  /**
   * The password form. No `form-action`: browsers apply it to the redirect that answers the form as
   * well, so `'self'` keeps the visitor from the destination, and naming the destination would give
   * the secret away. The form posts to the link itself, with `base-uri 'none'` and no script.
   */
  static PASSWORD_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

  static STYLE = `<style>
  body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
  main{max-width:560px;width:100%;background:#1e293b;border-radius:16px;padding:24px;box-shadow:0 10px 40px rgba(0,0,0,.4);box-sizing:border-box}
  h1{font-size:1.1rem;margin:0 0 12px;color:#94a3b8;font-weight:500;word-break:break-all}
  .dest{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all;background:#0f172a;padding:12px;border-radius:10px;margin:12px 0}
  .go,button{display:inline-block;background:#38bdf8;color:#0f172a;font:inherit;font-weight:600;padding:10px 18px;border:0;border-radius:10px;text-decoration:none;cursor:pointer}
  input{box-sizing:border-box;width:100%;font:inherit;padding:10px 12px;border-radius:10px;border:1px solid #334155;background:#0f172a;color:#e2e8f0;margin:0 0 12px}
  .err{color:#fca5a5;margin:0 0 12px}.muted{color:#94a3b8;font-size:.9rem}
</style>`;

  /**
   * @param {string} title
   * @param {string} body
   * @param {string} [head]
   */
  static #page(title, body, head = '') {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${head}
<title>${PreviewPage.escape(title)}</title>
${GatePage.STYLE}</head><body><main>
${body}
</main></body></html>`;
  }

  /**
   * @param {{ shortUrl: string, action?: string, error?: string }} v  `action`: where the form posts, relative to the page; default the page itself.
   */
  static password(v) {
    const e = PreviewPage.escape;
    return GatePage.#page('Protected link', `<h1>${e(v.shortUrl)} is protected</h1>
${v.error ? `<p class="err" role="alert">${e(v.error)}</p>` : ''}
<form method="post" action="${e(v.action ?? '')}">
<label for="password" class="muted">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="200" autofocus>
<button type="submit">Continue</button>
</form>`);
  }

  /**
   * @param {{ shortUrl: string, url: string, seconds: number }} v  `seconds` 0 = no automatic forward.
   */
  static interstitial(v) {
    const e = PreviewPage.escape;
    const host = (() => { try { return new URL(v.url).hostname; } catch { return ''; } })();
    const head = v.seconds > 0 ? `<meta http-equiv="refresh" content="${v.seconds};url=${e(v.url)}">` : '';
    return GatePage.#page('Leaving for another site', `<h1>${e(v.shortUrl)} leads to</h1>
<div class="dest">${e(v.url)}</div>
<a class="go" href="${e(v.url)}" rel="noreferrer">Continue to ${e(host)}</a>
${v.seconds > 0 ? `<p class="muted">You will be forwarded in ${v.seconds} seconds.</p>` : ''}`, head);
  }
}
