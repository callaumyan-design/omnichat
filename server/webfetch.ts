// The fetch_url tool: reads a public web page for a model and turns it into plain text. It runs on the server (the
// browser can't read other sites), so every hop is checked against private addresses: a model can be talked into
// asking for any URL by the pages it reads.

export interface FetchedPage {
  url: string;
  title?: string;
  /** The part of the page's text that was asked for. */
  text: string;
  /** Characters of text in the whole page. */
  total: number;
  /** Where the returned text starts. */
  start: number;
  contentType: string;
}

export interface FetchPageOptions {
  fetch: typeof fetch;
  isPrivateHost(h: string): boolean;
  /** Resolves a host name to its addresses (Node), to catch public names that point at private addresses. */
  resolveHost?(host: string): Promise<string[]>;
  signal?: AbortSignal;
  /** Character offset to start from (to read on through a long page). */
  start?: number;
  maxChars?: number;
}

const MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_CHARS = 12_000;
const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml|ld\+json|javascript))/i;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', laquo: '«', raquo: '»', middot: '·' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Readable text of an HTML page: the main content when the page marks it, headings and list items kept as Markdown. */
export function htmlToText(html: string, base: string): { title?: string; text: string } {
  const title = decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  let body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|head)\b[\s\S]*?<\/\1\s*>/gi, '');
  // Prefer the article itself; fall back to the whole body without the site chrome.
  const main = body.match(/<(main|article)\b[^>]*>([\s\S]*?)<\/\1\s*>/i)?.[2];
  if (main && main.replace(/<[^>]+>/g, '').trim().length > 400) body = main;
  else body = body.replace(/<(nav|footer|header|aside|form)\b[\s\S]*?<\/\1\s*>/gi, '');
  const text = body
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (!label) return '';
      try {
        const url = new URL(decodeEntities(href), base);
        return /^https?:$/.test(url.protocol) ? `[${label}](${url.href})` : label;
      } catch {
        return label;
      }
    })
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, n: string) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|article|main|h[1-6]|ul|ol|table|tr|blockquote|pre|figure|dl|dd|dt)>/gi, '\n\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  return {
    title: title || undefined,
    text: decodeEntities(text)
      .replace(/[ \t\f\v ]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  };
}

async function readCapped(res: Response): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size >= MAX_BYTES) {
      void reader.cancel();
      break;
    }
  }
  const out = new Uint8Array(Math.min(size, MAX_BYTES));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, out.length - at);
    out.set(part, at);
    at += part.length;
    if (at >= out.length) break;
  }
  return out;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

async function checkHost(url: URL, o: FetchPageOptions) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only http and https addresses can be read');
  if (url.username || url.password) throw new Error('Addresses with a user name or password are not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (o.isPrivateHost(host)) throw new Error('Private network addresses are not allowed');
  if (o.resolveHost && !IPV4.test(host) && !host.includes(':')) {
    const addresses = await o.resolveHost(host).catch(() => [] as string[]);
    if (!addresses.length) throw new Error(`Could not resolve ${host}`);
    if (addresses.some((a) => o.isPrivateHost(a))) throw new Error('Private network addresses are not allowed');
  }
}

/** Reads one page as text; throws with a short message the model can act on. */
export async function fetchPage(address: string, o: FetchPageOptions): Promise<FetchedPage> {
  let target: URL;
  try {
    target = new URL(address.trim());
  } catch {
    throw new Error('Not a valid URL');
  }
  const signal = o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  for (let hop = 0; hop < 6; hop++) {
    await checkHost(target, o);
    const res = await o.fetch(target.toString(), {
      redirect: 'manual',
      signal,
      headers: {
        accept: 'text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.5',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'user-agent': 'Mozilla/5.0 (compatible; CatGPT-fetch/1.0; +https://github.com/callaumyan-design/omnichat)',
      },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      void res.body?.cancel();
      target = new URL(res.headers.get('location')!, target);
      continue;
    }
    if (!res.ok) {
      void res.body?.cancel();
      throw new Error(`The site answered ${res.status} ${res.statusText}`.trim());
    }
    const contentType = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || 'text/html';
    if (!TEXT_TYPES.test(contentType)) {
      void res.body?.cancel();
      throw new Error(`This is a ${contentType} file, not a page that can be read as text`);
    }
    const bytes = await readCapped(res);
    const charset = /charset=([\w-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
    let raw: string;
    try {
      raw = new TextDecoder(charset || 'utf-8').decode(bytes);
    } catch {
      raw = new TextDecoder().decode(bytes);
    }
    // Pages that declare their charset only in a meta tag (common on Chinese sites using GBK).
    const metaCharset = !charset && /<meta[^>]+charset=["']?([\w-]+)/i.exec(raw.slice(0, 4096))?.[1];
    if (metaCharset && !/^utf-?8$/i.test(metaCharset)) {
      try {
        raw = new TextDecoder(metaCharset).decode(bytes);
      } catch {
        /* unknown charset: keep UTF-8 */
      }
    }
    const isHtml = /html|xml/.test(contentType) && /<[a-z!]/i.test(raw);
    const { title, text } = isHtml ? htmlToText(raw, target.toString()) : { title: undefined, text: raw.trim() };
    const start = Math.max(0, Math.min(Math.floor(o.start ?? 0), text.length));
    const max = o.maxChars ?? DEFAULT_CHARS;
    return { url: target.toString(), title, text: text.slice(start, start + max), total: text.length, start, contentType };
  }
  throw new Error('Too many redirects');
}
