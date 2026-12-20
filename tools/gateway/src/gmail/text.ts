const NAMED: Record<string, string> = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', zwnj: '', shy: '' };

export function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-z]{2,6}));/g, (whole, dec, hex, name) => {
    if (name) return NAMED[name] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const BREAKS = new Set([
  'br', '/p', '/div', '/tr', '/li', '/table', '/blockquote', '/h1', '/h2', '/h3', '/h4', '/h5', '/h6',
]);
const HIDDEN_END: Record<string, RegExp> = { style: /<\/style/gi, script: /<\/script/gi, title: /<\/title/gi };
const TAG = /\/?[a-zA-Z][a-zA-Z0-9]{0,11}/y;

/**
 * The text of an HTML email, enough of it for a body of `limit` characters.
 *
 * The hub gets about 10 ms of processing per call on Cloudflare's free plan, and email can be built
 * to make clever regular expressions very slow. So this is one pass that stops when it has enough.
 */
export function htmlToText(html: string, limit: number): string {
  let out = '';
  let i = 0;
  // Indentation counts here but is dropped below, so collect more than the limit.
  while (i < html.length && out.length < limit * 3) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    if (lt > i) out += html.slice(i, lt);
    TAG.lastIndex = lt + 1;
    const tag = TAG.exec(html)?.[0].toLowerCase();
    const next = html[lt + 1];
    if (!tag && next !== '!' && next !== '?' && next !== '/') {
      out += '<'; // a plain "less than"
      i = lt + 1;
      continue;
    }
    const comment = next === '!' && html.startsWith('<!--', lt);
    const end = html.indexOf(comment ? '-->' : '>', lt);
    if (end === -1) break;
    i = end + (comment ? 3 : 1);
    if (!tag) continue;
    if (BREAKS.has(tag)) out += '\n';
    const close = Object.hasOwn(HIDDEN_END, tag) ? HIDDEN_END[tag] : undefined;
    if (close) {
      close.lastIndex = i;
      const found = close.exec(html);
      if (!found) break;
      i = found.index;
    }
  }
  return decodeEntities(out.slice(0, limit * 3))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
