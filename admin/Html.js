// @ts-check
// HTML that escapes by default (admin.md A15): every value put into a page through `html` is escaped, unless it is
// itself HTML made by `html`. Commit subjects, log lines and anything else read from a file or a repo can only reach a
// page as text.

/** HTML that is safe to put in a page as it is. */
export class SafeHtml {
  /** @param {string} text */
  constructor(text) {
    this.text = text;
  }

  toString() {
    return this.text;
  }
}

/** @typedef {SafeHtml | string | number | boolean | null | undefined | Array<SafeHtml | string | number | boolean | null | undefined>} HtmlValue */

/**
 * Escapes text for an HTML element or a double-quoted attribute.
 * @param {string} text
 */
export function escapeHtml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * One interpolated value: HTML as it is, null, undefined and false as nothing, arrays joined, anything else escaped.
 * @param {HtmlValue} value
 * @returns {string}
 */
function render(value) {
  if (value instanceof SafeHtml) return value.text;
  if (value === null || value === undefined || value === false) return '';
  if (Array.isArray(value)) return value.map(render).join('');
  return escapeHtml(String(value));
}

/**
 * A template tag: `html\`<p>${text}</p>\`` escapes `text`.
 * @param {TemplateStringsArray} strings
 * @param {...HtmlValue} values
 */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((value, index) => {
    out += render(value) + strings[index + 1];
  });
  return new SafeHtml(out);
}
