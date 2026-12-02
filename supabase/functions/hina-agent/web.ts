const MAX_BYTES = 3_000_000;
const UA = "Mozilla/5.0 (compatible; HINA-Research/1.0; +https://hina.local)";

export class WebError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

function privateV4(ip: string) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

function privateV6(ip: string) {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (s === "::" || s === "::1") return true;
  const mapped = s.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateV4(mapped[1]);
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
}

async function assertPublic(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new WebError("That isn't a valid web address.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new WebError("Only http and https pages can be read.");
  if (u.username || u.password) throw new WebError("Addresses with embedded logins are not allowed.");
  if (u.port && u.port !== "80" && u.port !== "443") throw new WebError("Only standard web ports are allowed.");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || /(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/.test(host)) throw new WebError("Private network addresses are blocked.");
  if (/^[\d.]+$/.test(host)) {
    if (privateV4(host)) throw new WebError("Private network addresses are blocked.");
    return u;
  }
  if (host.startsWith("[")) {
    if (privateV6(host)) throw new WebError("Private network addresses are blocked.");
    return u;
  }
  const resolve = (Deno as unknown as { resolveDns?: (h: string, t: string) => Promise<string[]> }).resolveDns;
  if (typeof resolve === "function") {
    const [v4, v6] = await Promise.allSettled([resolve(host, "A"), resolve(host, "AAAA")]);
    const ips = [...(v4.status === "fulfilled" ? v4.value : []), ...(v6.status === "fulfilled" ? v6.value : [])];
    if (!ips.length) throw new WebError("That website could not be found.", 404);
    if (ips.some((ip) => (ip.includes(":") ? privateV6(ip) : privateV4(ip)))) throw new WebError("Private network addresses are blocked.");
  }
  return u;
}

async function safeFetch(raw: string, init: RequestInit = {}, accept = "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5", timeoutMs = 15000) {
  let url = await assertPublic(raw);
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "User-Agent": UA, Accept: accept, "Accept-Language": "en;q=0.9,*;q=0.5", ...(init.headers ?? {}) },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) throw new WebError("The page redirected without a destination.", 502);
      url = await assertPublic(new URL(loc, url).toString());
      continue;
    }
    return { res, url };
  }
  throw new WebError("Too many redirects.", 502);
}

async function readBytes(res: Response, max = MAX_BYTES) {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    chunks.push(value);
    if (size >= max) {
      await reader.cancel();
      size = max;
      break;
    }
  }
  const all = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    if (o >= size) break;
    all.set(c.subarray(0, Math.min(c.length, size - o)), o);
    o += c.length;
  }
  return all;
}

async function readCapped(res: Response) {
  const all = await readBytes(res);
  const charset = /charset=([\w-]+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(all);
  } catch {
    return new TextDecoder().decode(all);
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d", ldquo: "\u201c", copy: "\u00a9" };

function decode(s: string) {
  return s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const strip = (s: string) => decode(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

function absolute(href: string, base: URL) {
  try {
    const u = new URL(decode(href), base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : "";
  } catch {
    return "";
  }
}

function extract(html: string, base: URL) {
  const title = strip(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "") ||
    strip(/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] ?? "");
  const description = decode(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] ?? "").trim();
  const links: { text: string; url: string }[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = absolute(m[1], base);
    const text = strip(m[2]).slice(0, 100);
    if (!url || !text || seen.has(url)) continue;
    seen.add(url);
    links.push({ text, url });
    if (links.length >= 40) break;
  }
  const images: string[] = [];
  for (const m of html.matchAll(/<img\b[^>]*src=["']([^"']+)["']/gi)) {
    const url = absolute(m[1], base);
    if (url && !images.includes(url)) images.push(url);
    if (images.length >= 16) break;
  }
  const main = /<(main|article)\b[^>]*>([\s\S]*)<\/\1>/i.exec(html)?.[2];
  const body = (main && main.length > 500 ? main : html)
    .replace(/<(script|style|noscript|svg|template|iframe|nav|footer|form)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table|ul|ol|header|main)>/gi, "\n")
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, n) => "\n" + "#".repeat(Number(n)) + " ")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<[^>]*>/g, " ");
  const text = decode(body)
    .split("\n")
    .map((l) => l.replace(/[ \t\f\v\u00a0]+/g, " ").trim())
    .filter((l) => l.length > 1)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return { title, description, text, links, images };
}

export interface Page {
  url: string;
  title: string;
  description: string;
  text: string;
  links: { text: string; url: string }[];
  images: string[];
  contentType: string;
}

export async function readPage(raw: string): Promise<Page> {
  const { res, url } = await safeFetch(raw);
  if (!res.ok) {
    await res.body?.cancel();
    throw new WebError(`The site answered with an error (${res.status}).`, 502);
  }
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  if (type && !/(text\/|html|xml|json)/.test(type)) {
    await res.body?.cancel();
    throw new WebError(`That address is a file (${type.split(";")[0]}), not a readable page.`, 415);
  }
  const body = await readCapped(res);
  if (/html|xml/.test(type) || /^\s*</.test(body)) {
    const e = extract(body, url);
    return { url: url.toString(), ...e, text: e.text.slice(0, 60000), contentType: type };
  }
  return { url: url.toString(), title: url.hostname + url.pathname, description: "", text: body.slice(0, 60000), links: [], images: [], contentType: type };
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function duckduckgo(query: string): Promise<SearchResult[]> {
  const { res } = await safeFetch("https://html.duckduckgo.com/html/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "q=" + encodeURIComponent(query) + "&kl=wt-wt",
  });
  if (!res.ok) {
    await res.body?.cancel();
    return [];
  }
  const html = await readCapped(res);
  const out: SearchResult[] = [];
  const blocks = html.split(/class="result results_links/).slice(1);
  for (const b of blocks) {
    const a = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    if (!a) continue;
    let href = decode(a[1]);
    const ud = /[?&]uddg=([^&]+)/.exec(href);
    if (ud) href = decodeURIComponent(ud[1]);
    if (href.startsWith("//")) href = "https:" + href;
    if (!/^https?:\/\//.test(href) || /duckduckgo\.com\/y\.js/.test(href)) continue;
    const snip = /class="result__snippet"[^>]*>([\s\S]*?)<\/(a|div)>/.exec(b);
    out.push({ title: strip(a[2]).slice(0, 160), url: href, snippet: strip(snip?.[1] ?? "").slice(0, 320) });
    if (out.length >= 8) break;
  }
  return out;
}

async function bing(query: string): Promise<SearchResult[]> {
  const { res } = await safeFetch("https://www.bing.com/search?setlang=en&count=10&q=" + encodeURIComponent(query));
  if (!res.ok) {
    await res.body?.cancel();
    return [];
  }
  const html = await readCapped(res);
  const out: SearchResult[] = [];
  for (const b of html.split(/<li class="b_algo"/).slice(1)) {
    const a = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    if (!a) continue;
    let href = decode(a[1]);
    const enc = /[?&]u=a1([^&]+)/.exec(href);
    if (enc) {
      try {
        href = atob(enc[1].replace(/-/g, "+").replace(/_/g, "/"));
      } catch {
        continue;
      }
    }
    if (!/^https?:\/\//.test(href)) continue;
    const snip = /<p[^>]*>([\s\S]*?)<\/p>/.exec(b);
    out.push({ title: strip(a[2]).slice(0, 160), url: href, snippet: strip(snip?.[1] ?? "").slice(0, 320) });
    if (out.length >= 8) break;
  }
  return out;
}

async function wikipedia(query: string): Promise<SearchResult[]> {
  const { res } = await safeFetch("https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=6&srsearch=" + encodeURIComponent(query), {}, "application/json");
  if (!res.ok) {
    await res.body?.cancel();
    return [];
  }
  const j = JSON.parse(await readCapped(res));
  const rows: { title?: string; snippet?: string }[] = Array.isArray(j?.query?.search) ? j.query.search : [];
  return rows
    .filter((r) => typeof r.title === "string")
    .map((r) => ({ title: r.title!, url: "https://en.wikipedia.org/wiki/" + encodeURIComponent(r.title!.replace(/ /g, "_")), snippet: strip(r.snippet ?? "") }));
}

export async function searchWeb(query: string): Promise<{ engine: string; results: SearchResult[] }> {
  try {
    const r = await duckduckgo(query);
    if (r.length) return { engine: "DuckDuckGo", results: r };
  } catch {
    // fall through to the next engine
  }
  try {
    const r = await bing(query);
    if (r.length) return { engine: "Bing", results: r };
  } catch {
    // fall through to the next engine
  }
  const w = await wikipedia(query);
  return { engine: "Wikipedia", results: w };
}

function db() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new WebError("The reference library is not available.", 500);
  return { url: url + "/rest/v1/hina_references", headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" } };
}

export async function saveReference(page: Page, query: string) {
  const { url, headers } = db();
  const excerpt = (page.description || page.text).replace(/\s+/g, " ").slice(0, 600);
  const res = await fetch(url + "?on_conflict=url&select=id", {
    method: "POST",
    headers: { ...headers, Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify({ url: page.url.slice(0, 2000), title: page.title.slice(0, 300), excerpt, content: page.text.slice(0, 60000), query: query.slice(0, 300) }),
  });
  if (!res.ok) throw new WebError("Could not save the reference.", 502);
  const rows = await res.json();
  return typeof rows?.[0]?.id === "string" ? rows[0].id as string : null;
}

function passage(text: string, terms: string[], size = 1400) {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t, Math.min(400, Math.floor(lower.length / 4)));
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start = Math.max(0, at - 300);
  return text.slice(start, start + size);
}

export async function recall(query: string) {
  const { url, headers } = db();
  const terms = query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const q = terms.slice(0, 8).join(" ");
  const filter = q ? "&search=wfts(english)." + encodeURIComponent(q.split(" ").join(" or ")) : "";
  const res = await fetch(url + "?select=id,url,title,content,created_at&order=created_at.desc&limit=5" + filter, { headers });
  if (!res.ok) throw new WebError("Could not search the reference library.", 502);
  const rows: { id: string; url: string; title: string; content: string }[] = await res.json();
  return rows.map((r) => ({ id: r.id, url: r.url, title: r.title, passage: passage(r.content, terms) }));
}


// ---------- brand capture ----------

function attrs(tag: string) {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  return out;
}

const tags = (html: string, name: string) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi"))].map((m) => attrs(m[0]));

function toHex(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length === 8 && parseInt(h.slice(6), 16) < 128) return null;
    return h.length >= 6 ? "#" + h.slice(0, 6) : null;
  }
  m = /^(rgba?|hsla?|oklch|lch|oklab|lab)\(\s*([-\d.]+%?)(?:deg)?[,\s]+([-\d.]+%?)[,\s]+([-\d.]+%?)(?:deg)?(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (!m) return null;
  const num = (v: string, pctOf = 1) => (v.endsWith("%") ? (parseFloat(v) / 100) * pctOf : parseFloat(v));
  const alpha = m[5] ? num(m[5]) : 1;
  if (!(alpha >= 0.5)) return null;
  const fn = m[1];
  let rgb: number[];
  if (fn.startsWith("rgb")) rgb = [num(m[2], 255), num(m[3], 255), num(m[4], 255)].map((v) => v / 255);
  else if (fn.startsWith("hsl")) rgb = hsl(parseFloat(m[2]), num(m[3].endsWith("%") ? m[3] : m[3] + "%"), num(m[4].endsWith("%") ? m[4] : m[4] + "%"));
  else if (fn === "oklch" || fn === "oklab") {
    const L = num(m[2]);
    const [a, b] = fn === "oklch" ? polar(num(m[3], 0.4), parseFloat(m[4])) : [num(m[3], 0.4), num(m[4], 0.4)];
    rgb = oklabToRgb(L > 1 ? L / 100 : L, a, b);
  } else {
    const L = num(m[2], 100);
    const [a, b] = fn === "lch" ? polar(num(m[3], 150), parseFloat(m[4])) : [num(m[3], 125), num(m[4], 125)];
    rgb = labToRgb(L, a, b);
  }
  if (rgb.some((v) => !Number.isFinite(v))) return null;
  return "#" + rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("");
}

const polar = (c: number, h: number) => [c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];

function hsl(h: number, s: number, l: number) {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)));
}

const gamma = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);

function oklabToRgb(L: number, a: number, b: number) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(gamma);
}

function labToRgb(L: number, a: number, b: number) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const inv = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const [x, y, z] = [0.96422 * inv(fx), inv(fy), 0.82521 * inv(fz)];
  return [3.1338561 * x - 1.6168667 * y - 0.4906146 * z, -0.9787684 * x + 1.9161415 * y + 0.033454 * z, 0.0719453 * x - 0.2289914 * y + 1.4052427 * z].map(gamma);
}

function rgbOf(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function lum(hex: string) {
  const [r, g, b] = rgbOf(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

function sat(hex: string) {
  const [r, g, b] = rgbOf(hex).map((v) => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

const GENERIC = /^(inherit|initial|unset|revert|sans-serif|serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded|-apple-system|blinkmacsystemfont|segoe ui|segoe ui emoji|segoe ui symbol|apple color emoji|noto color emoji|helvetica|helvetica neue|arial|roboto|sf mono|sf pro|sf pro display|sf pro text|times|times new roman|georgia|courier|courier new|menlo|monaco|consolas|verdana|tahoma|var\(.*|emoji|math|fangsong)$/i;

function cleanFamily(raw: string) {
  let f = raw.trim().replace(/^["']|["']$/g, "").trim();
  const next = /^__(.+?)_[0-9a-f]{5,8}$/i.exec(f);
  if (next) f = next[1].replace(/_/g, " ");
  if (/fallback|icon|awesome|material symbols|glyph/i.test(f)) return "";
  if (!/^\p{L}[\p{L}\p{N} \-]{1,39}$/u.test(f) || GENERIC.test(f)) return "";
  return f;
}

export interface BrandKit {
  url: string;
  name: string;
  tagline: string;
  headlines: string[];
  colors: { hex: string; weight: number }[];
  palette: { bg: string; ink: string; accent: string };
  fonts: { display: string | null; body: string | null; all: string[]; google: string[] };
  logos: string[];
  images: string[];
  screenshot: string | null;
}

async function screenshotOf(page: string): Promise<string | null> {
  try {
    const { res } = await safeFetch("https://api.microlink.io/?screenshot=true&meta=false&viewport.width=1440&viewport.height=900&viewport.deviceScaleFactor=1&url=" + encodeURIComponent(page), {}, "application/json", 40000);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const j = JSON.parse(await readCapped(res));
    const u = j?.data?.screenshot?.url;
    return typeof u === "string" && /^https:\/\//.test(u) ? u : null;
  } catch {
    return null;
  }
}

export async function captureBrand(raw: string): Promise<BrandKit> {
  const { res, url } = await safeFetch(raw);
  if (!res.ok) {
    await res.body?.cancel();
    throw new WebError(`The site answered with an error (${res.status}).`, 502);
  }
  const html = await readCapped(res);
  const shot = screenshotOf(url.toString());
  const metas = tags(html, "meta");
  const meta = (...keys: string[]) => {
    for (const k of keys) {
      const m = metas.find((a) => (a.name ?? a.property ?? "").toLowerCase() === k);
      if (m?.content?.trim()) return m.content.trim();
    }
    return "";
  };
  const links = tags(html, "link");

  const sheets = links.filter((l) => /\bstylesheet\b/i.test(l.rel ?? "") && l.href).map((l) => absolute(l.href, url)).filter(Boolean).slice(0, 5);
  const fetched = await Promise.allSettled(sheets.map(async (s) => {
    const { res: r } = await safeFetch(s, {}, "text/css,*/*;q=0.1");
    if (!r.ok) {
      await r.body?.cancel();
      return "";
    }
    return (await readCapped(r)).slice(0, 1_500_000);
  }));
  const inline = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const styleAttrs = [...html.matchAll(/\sstyle=["']([^"']{1,400})["']/gi)].slice(0, 400).map((m) => `x{${m[1]}}`).join("\n");
  const css = [inline, styleAttrs, ...fetched.map((f) => (f.status === "fulfilled" ? f.value : ""))].join("\n");

  const colorRe = /#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|oklch|lch|oklab|lab)\([^)]{5,60}\)/gi;
  const score = new Map<string, number>();
  const bgScore = new Map<string, number>();
  const inkScore = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
  const theme = toHex(meta("theme-color", "msapplication-tilecolor"));
  if (theme) bump(score, theme, 25);
  for (const rule of css.matchAll(/([^{}]{1,400})\{([^{}]{1,4000})\}/g)) {
    const sel = rule[1].toLowerCase();
    const root = /(^|[\s,])(:root|html|body)\b/.test(sel);
    for (const decl of rule[2].split(";")) {
      const i = decl.indexOf(":");
      if (i < 0) continue;
      const prop = decl.slice(0, i).trim().toLowerCase();
      const val = decl.slice(i + 1);
      for (const c of val.match(colorRe) ?? []) {
        const hex = toHex(c);
        if (!hex) continue;
        const brandy = /^--.*(primary|brand|accent|highlight|cta)/.test(prop) || /(btn|button|cta|primary|accent)/.test(sel);
        bump(score, hex, brandy ? 6 : 1);
        if (/^background(-color)?$/.test(prop)) bump(bgScore, hex, root ? 30 : 1);
        if (prop === "color") bump(inkScore, hex, root ? 30 : 1);
        if (/^--.*(background|bg|surface)/.test(prop)) bump(bgScore, hex, root ? 8 : 1);
        if (/^--.*(foreground|text|ink)/.test(prop)) bump(inkScore, hex, root ? 8 : 1);
      }
    }
  }
  const ranked = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]);
  const bg = ranked(bgScore)[0]?.[0] ?? "#0b0b0d";
  const inks = ranked(inkScore).map(([h]) => h).filter((h) => contrast(h, bg) >= 4.5);
  const ink = inks.find((h) => sat(h) < 0.25) ?? inks[0] ?? (lum(bg) > 0.4 ? "#111111" : "#f5f5f5");
  const vivid = ranked(score).filter(([h]) => sat(h) > 0.28 && lum(h) > 0.03 && lum(h) < 0.9);
  const accent = (theme && sat(theme) > 0.28 ? theme : null) ?? vivid.find(([h]) => contrast(h, bg) >= 2)?.[0] ?? vivid[0]?.[0] ?? "#3b82f6";
  const colors = ranked(score).slice(0, 10).map(([hex, weight]) => ({ hex, weight }));

  const famScore = new Map<string, number>();
  let display: string | null = null;
  const google = new Set<string>();
  for (const m of (html + "\n" + css).matchAll(/fonts\.googleapis\.com\/css2?\?([^"')\s>]+)/g)) {
    for (const f of decode(m[1]).matchAll(/family=([^:&;]+)/g)) {
      const fam = cleanFamily(decodeURIComponent(f[1].replace(/\+/g, " ")));
      if (fam) google.add(fam);
    }
  }
  for (const rule of css.matchAll(/([^{}]{1,400})\{([^{}]{1,4000})\}/g)) {
    const fam = /font-family\s*:\s*([^;]+)/i.exec(rule[2]);
    if (!fam || /@font-face/i.test(rule[1])) continue;
    const first = fam[1].split(",").map(cleanFamily).find(Boolean);
    if (!first) continue;
    const headingSel = /\b(h1|h2|hero|heading|title|display)\b/i.test(rule[1]);
    bump(famScore, first, headingSel ? 3 : 1);
    if (headingSel && !display) display = first;
  }
  for (const v of css.matchAll(/--[\w-]*font-?(?:family|sans|serif|display|heading|title|body|text|primary|brand)[\w-]*\s*:\s*([^;}]+)/gi)) {
    const first = v[1].split(",").map(cleanFamily).find(Boolean);
    if (first) bump(famScore, first, 2);
  }
  for (const g of google) bump(famScore, g, 4);
  const allFonts = ranked(famScore).map(([f]) => f).slice(0, 6);
  const body = allFonts[0] ?? null;

  const logos: string[] = [];
  const addLogo = (u: string) => u && !/%22|%5c|\\/i.test(u) && !logos.includes(u) && logos.push(u);
  for (const m of html.matchAll(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi)) {
    const before = html.slice(Math.max(0, (m.index ?? 0) - 400), m.index).toLowerCase();
    const open = m[0].slice(0, 300).toLowerCase();
    if (m[0].length > 60000 || !(/logo|brand/.test(open) || /logo|brand|href=["']\/["'][^>]*>\s*$/.test(before.slice(-200)))) continue;
    let svg = m[0];
    if (!/xmlns=/.test(svg)) svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    svg = svg.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, "");
    addLogo("data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(svg))));
    if (logos.length >= 2) break;
  }
  for (const im of tags(html, "img")) {
    const hay = `${im.src ?? ""} ${im.alt ?? ""} ${im.class ?? ""} ${im.id ?? ""}`.toLowerCase();
    if (/logo|brand/.test(hay) && im.src && !im.src.startsWith("data:")) addLogo(absolute(im.src, url));
    if (logos.length >= 4) break;
  }
  const icons = links
    .filter((l) => /icon/i.test(l.rel ?? "") && l.href)
    .map((l) => ({ href: absolute(l.href, url), size: Math.max(0, ...(l.sizes ?? "").split(/\s+/).map((s) => parseInt(s, 10) || 0)), apple: /apple/i.test(l.rel), svg: /\.svg(\?|$)/i.test(l.href) }))
    .sort((a, b) => Number(b.svg) - Number(a.svg) || Number(b.apple) - Number(a.apple) || b.size - a.size);
  for (const i of icons.slice(0, 2)) addLogo(i.href);
  if (!logos.length) addLogo(new URL("/favicon.ico", url).toString());

  const images: string[] = [];
  const og = meta("og:image", "og:image:url", "twitter:image", "twitter:image:src");
  if (og) images.push(absolute(og, url));
  const page = extract(html, url);
  for (const i of page.images) if (images.length < 6 && !images.includes(i) && !logos.includes(i) && !/sprite|pixel|tracking|%22|\.gif(\?|$)/i.test(i)) images.push(i);

  const headlines = [...html.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((m) => strip(m[2]).replace(/^(.{3,}?)\s+\1$/, "$1")).filter((h) => h.length >= 3 && h.length <= 140);
  const titleParts = page.title.split(/\s[|\-\u2013\u2014:\\/]\s/).map((s) => s.trim()).filter((s) => s && !/^(home|welcome|homepage)$/i.test(s));
  const name = meta("og:site_name", "application-name") || titleParts[titleParts.length > 1 && titleParts[0].length > 30 ? 1 : 0] || url.hostname.replace(/^www\./, "");
  return {
    url: url.toString(),
    name: name.slice(0, 80),
    tagline: (meta("og:description", "description", "twitter:description") || headlines[1] || "").slice(0, 300),
    headlines: [...new Set(headlines)].slice(0, 8),
    colors,
    palette: { bg, ink, accent },
    fonts: { display: display ?? body, body, all: allFonts, google: [...google].slice(0, 6) },
    logos: logos.filter(Boolean).slice(0, 4),
    images: images.filter(Boolean).slice(0, 6),
    screenshot: await shot,
  };
}

const IMAGE_TYPE = /^image\/(png|jpe?g|webp|gif|avif|svg\+xml|x-icon|vnd\.microsoft\.icon|bmp)$/;

export async function fetchImage(raw: string): Promise<{ bytes: Uint8Array; type: string }> {
  const { res } = await safeFetch(raw, {}, "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8");
  if (!res.ok) {
    await res.body?.cancel();
    throw new WebError(`The image answered with an error (${res.status}).`, 502);
  }
  let type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!type && /\.ico(\?|$)/i.test(raw)) type = "image/x-icon";
  if (!IMAGE_TYPE.test(type)) {
    await res.body?.cancel();
    throw new WebError("That address is not an image.", 415);
  }
  const bytes = await readBytes(res, 8_000_000);
  if (!bytes.length) throw new WebError("The image was empty.", 502);
  return { bytes, type };
}
