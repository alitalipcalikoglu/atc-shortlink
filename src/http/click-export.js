/** @typedef {import('../types.js').ClickRow} ClickRow */

/** Serialises click rows for `GET /v1/links/:code/clicks/export` as CSV or NDJSON, one page at a time. */
export class ClickExport {
  static FORMATS = /** @type {const} */ ({ csv: 'text/csv; charset=utf-8', ndjson: 'application/x-ndjson; charset=utf-8' });
  static CSV_HEADER = 'at,visitor,referrer,device,country,target_index\n';

  /** @param {ClickRow} c */
  static record(c) {
    return {
      at: new Date(Number(c.at)).toISOString(),
      visitor: c.visitor,
      referrer: c.referrer,
      device: c.device,
      country: c.country ?? null,
      targetIndex: c.target_index === null || c.target_index === undefined ? null : Number(c.target_index),
    };
  }

  /**
   * A CSV cell: quoted when needed, and a leading `=`, `+`, `-`, `@`, tab or CR prefixed with `'`
   * so a spreadsheet never evaluates a value as a formula.
   * @param {string|number|null} v
   */
  static cell(v) {
    if (v === null) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  /**
   * @param {Iterable<ClickRow[]>} pages
   * @param {'csv'|'ndjson'} format
   * @returns {Generator<string>}
   */
  static *lines(pages, format) {
    if (format === 'csv') yield ClickExport.CSV_HEADER;
    for (const page of pages) {
      let chunk = '';
      for (const c of page) {
        const r = ClickExport.record(c);
        chunk += format === 'csv'
          ? `${[r.at, r.visitor, r.referrer, r.device, r.country, r.targetIndex].map(ClickExport.cell).join(',')}\n`
          : `${JSON.stringify(r)}\n`;
      }
      yield chunk;
    }
  }
}
