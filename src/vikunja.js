// @ts-check
// The Vikunja task remote. The only module that calls `fetch`.
// Recorded Vikunja v2.8.0 facts it honors (design, "Milestone 0"): an update resets
// every field it omits, so `update` always sends the full task; the marker is a
// last-line token of the description; tasks are listed with `/tasks?filter=project = <id>`,
// 50 per page; `/tasks/all` answers 400; a deleted task answers 404; `updated` has
// second precision and an offset; there is no conditional update.

import { DATE_ONLY, HASHTAG, RESERVED_KINDS, MAX_FILE_BYTES, RETRY_AFTER_CAP_MS, RETRY_MAX_MS, TESTED_VERSION, TIMEOUT_MS, TRANSFER_TIMEOUT_MS, addressForm, comparable, isSafeUrl, isTyped, normalize, redact, same, sameTask, storable, timer } from "./engine.js";

/**
 * @typedef {import("./engine.js").Task} Task
 * @typedef {import("./engine.js").RemoteTask} RemoteTask
 * @typedef {import("./engine.js").RemoteError} RemoteError
 * @typedef {import("./engine.js").ReservedKind} ReservedKind
 * @typedef {import("./engine.js").TaskRemote} TaskRemote
 * @typedef {TaskRemote & { projects(): Promise<Array<{ id: number, title: string }>> }} VikunjaRemote The port plus the project list the settings panel needs.
 * @typedef {{ class: "insecure", message: string, origin: string, fix: string }} InsecureError
 * @typedef {{ baseUrl: string, token: string, fetch: typeof fetch, origin?: string,
 *   sleep?: (ms: number) => Promise<void>, now?: () => number, random?: () => number,
 *   timeoutMs?: number, transferTimeoutMs?: number, pace?: { at?: number, noComposite?: string } }} RemoteOptions
 *   `origin` is the plugin's own origin, named in the CORS fix. `pace` holds the last request
 *   start and the address that rejected the composite list filter: remotes given the same object share both. The other optional fields are for
 *   tests: the clock, the sleep, the jitter source and the request timeout.
 */

/** Pause between two request starts: about 3 per second (the design's Q7 note: 550 requests in a few minutes took the author's server down). */
export const MIN_GAP_MS = 334;
const PAGE = 50;
const ZERO_DATE = "0001-01-01T00:00:00Z";
const RESERVED_LABEL = new Map(RESERVED_KINDS.map((k) => [`thymer-${k}`, k]));
const MARKER_LABEL = /^thymer-sync:(.+)$/i;
/** Thymer's reserved tags: state of the other side, never a label here (bj6.36). */
const FOREIGN = new RegExp(`^vikunja-(${RESERVED_KINDS.join("|")})$`, "i");
/** A label that syncs: a hashtag that is no reserved name of either side (a marker label has a colon). @param {string} title */
const isLabel = (title) => HASHTAG.test(title) && !RESERVED_LABEL.has(title.toLowerCase()) && !FOREIGN.test(title);
// Linear time on hostile text: a guid stops at white space or `<` (so a match never spans a second marker start), and at `[` in the token.
const COMMENT = /<!--\s*thymer-sync:([^\s<]+?)\s*-->/;
// The token starts a block (string start, `<p>`, `<br>`), so a `[thymer:x]` ending a line of text stays text (bj6.89).
const TOKEN_TAIL = /(?:^|<p>\s*|<br\s*\/?>\s*)\[thymer:([^\]\s[]+)\](?:\s*<br\s*\/?>)?(?:\s*<\/p>)?(?:\s*(?:<p>\s*<\/p>|<br\s*\/?>))*\s*$/;

const FIX = {
  auth: "The server rejected the token. Create a new API token in Vikunja (Settings, API tokens) with these permissions, and enter it again. projects: read all. tasks: read all, read one, create, update, delete. labels: read all, create. tasks_labels: update bulk. tasks_relations: create, delete. tasks_attachments: read one, create, delete.",
  rate: "The server asked the plugin to slow down. Wait a minute, then try again.",
  server: "The server answered with an error. Check the Vikunja server log, then try again.",
  missing: "A required endpoint was not found. Check that the address is the Vikunja root (the part before /api/v1) and that Vikunja is up to date.",
};

/** @param {string} s */
const version = (s) => /(\d+)\.(\d+)\.(\d+)/.exec(s)?.slice(1).map(Number) ?? null;

/** @param {string} message @param {string} origin @returns {InsecureError} */
function insecure(message, origin) {
  return { class: "insecure", message, origin, fix: "Use an https:// address. Plain http:// is accepted only for localhost, 127.x.x.x and [::1]." };
}

/** One normal form of the address: https, or http to loopback; no trailing slash. Throws `insecure`. @param {string} baseUrl @param {string} [origin] */
export function normalizeBaseUrl(baseUrl, origin = "") {
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    throw insecure("the server address is not a valid URL", origin);
  }
  if (!isSafeUrl(u)) throw insecure("the server address must use https (plain http only to loopback)", origin);
  return addressForm(u.href);
}

// ---------------------------------------------------------------- conversions

/** @param {string | null} d */
const dateOut = (d) => (d === null ? ZERO_DATE : DATE_ONLY.test(d) ? `${d}T12:00:00Z` : d);

/** The HTML 4.01 named character references (what PHP `htmlentities` and Java `escapeHtml4` write) and `apos`, as name:hex (bj6.324). */
export const ENTITY = new Map(`quot:22 amp:26 apos:27 lt:3c gt:3e nbsp:a0 iexcl:a1 cent:a2 pound:a3 curren:a4 yen:a5 brvbar:a6 sect:a7 uml:a8 copy:a9 ordf:aa laquo:ab not:ac shy:ad 
reg:ae macr:af deg:b0 plusmn:b1 sup2:b2 sup3:b3 acute:b4 micro:b5 para:b6 middot:b7 cedil:b8 sup1:b9 ordm:ba raquo:bb frac14:bc frac12:bd frac34:be 
iquest:bf Agrave:c0 Aacute:c1 Acirc:c2 Atilde:c3 Auml:c4 Aring:c5 AElig:c6 Ccedil:c7 Egrave:c8 Eacute:c9 Ecirc:ca Euml:cb Igrave:cc Iacute:cd Icirc:ce 
Iuml:cf ETH:d0 Ntilde:d1 Ograve:d2 Oacute:d3 Ocirc:d4 Otilde:d5 Ouml:d6 times:d7 Oslash:d8 Ugrave:d9 Uacute:da Ucirc:db Uuml:dc Yacute:dd THORN:de 
szlig:df agrave:e0 aacute:e1 acirc:e2 atilde:e3 auml:e4 aring:e5 aelig:e6 ccedil:e7 egrave:e8 eacute:e9 ecirc:ea euml:eb igrave:ec iacute:ed icirc:ee 
iuml:ef eth:f0 ntilde:f1 ograve:f2 oacute:f3 ocirc:f4 otilde:f5 ouml:f6 divide:f7 oslash:f8 ugrave:f9 uacute:fa ucirc:fb uuml:fc yacute:fd thorn:fe 
yuml:ff OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 fnof:192 circ:2c6 tilde:2dc Alpha:391 Beta:392 Gamma:393 Delta:394 Epsilon:395 Zeta:396 
Eta:397 Theta:398 Iota:399 Kappa:39a Lambda:39b Mu:39c Nu:39d Xi:39e Omicron:39f Pi:3a0 Rho:3a1 Sigma:3a3 Tau:3a4 Upsilon:3a5 Phi:3a6 Chi:3a7 Psi:3a8 
Omega:3a9 alpha:3b1 beta:3b2 gamma:3b3 delta:3b4 epsilon:3b5 zeta:3b6 eta:3b7 theta:3b8 iota:3b9 kappa:3ba lambda:3bb mu:3bc nu:3bd xi:3be omicron:3bf 
pi:3c0 rho:3c1 sigmaf:3c2 sigma:3c3 tau:3c4 upsilon:3c5 phi:3c6 chi:3c7 psi:3c8 omega:3c9 thetasym:3d1 upsih:3d2 piv:3d6 ensp:2002 emsp:2003 
thinsp:2009 zwnj:200c zwj:200d lrm:200e rlm:200f ndash:2013 mdash:2014 lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e dagger:2020 
Dagger:2021 bull:2022 hellip:2026 permil:2030 prime:2032 Prime:2033 lsaquo:2039 rsaquo:203a oline:203e frasl:2044 euro:20ac image:2111 weierp:2118 
real:211c trade:2122 alefsym:2135 larr:2190 uarr:2191 rarr:2192 darr:2193 harr:2194 crarr:21b5 lArr:21d0 uArr:21d1 rArr:21d2 dArr:21d3 hArr:21d4 
forall:2200 part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 radic:221a prop:221d 
infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c cong:2245 asymp:2248 ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 
sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:2329 rang:232a 
loz:25ca spades:2660 clubs:2663 hearts:2665 diams:2666`.split(/\s+/).map((e) => {
  const [name, hex] = /** @type {[string, string]} */ (e.split(":"));
  return [name, String.fromCodePoint(parseInt(hex, 16))];
}));
// Names are case-sensitive (`&Eacute;` is not `&eacute;`); these also decode in any case.
const ANY_CASE = /^(amp|lt|gt|quot|apos|nbsp)$/i;
/** @param {number} n */
const chr = (n) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
/** @param {string} s */
const decode = (s) =>
  s.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (m, d, h, n) => (d ? chr(Number(d)) : h ? chr(parseInt(h, 16)) : (ENTITY.get(n) ?? (ANY_CASE.test(n) ? ENTITY.get(n.toLowerCase()) : undefined) ?? m)));
/** A user's `[thymer:` with a zero-width space: the editor keeps it, TOKEN_TAIL does not match it, normalize drops it (bj6.324). */
const UNMARKED = `[${String.fromCodePoint(0x200b)}thymer:`;
/** @param {string} s */
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\[thymer:/g, UNMARKED);

/**
 * The editor's HTML to plain lines: a linear scan over tags. A paragraph is a line (an
 * empty one stays a blank line), `br` ends a line, a list item is a "- " line, inline
 * marks, links and code keep their text, entities are decoded. A text with no tag is
 * plain text: it keeps its line breaks, and its entities are decoded too. @param {string} html
 */
export function htmlToText(html) {
  // trimmed first: as with tags, an encoded indent stays (thymer-todo-mc5)
  if (!HAS_TAG.test(html)) return decode(html.replace(/\r\n?/g, "\n").trim());
  const { lines } = scan(html);
  // Trim the blank edge lines, as normalize does (the first line's raw indent went in the scan).
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a]) a++;
  while (b > a && !lines[b - 1]) b--;
  return lines.slice(a, b).join("\n");
}

const HAS_TAG = /<(?:[!\/]|[a-z][a-z0-9:-]*(?=[\s>]|\/>))/i;
/** Elements with no closing tag. */
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;

/**
 * htmlToText's scan over tags. It also splits the HTML into its top-level blocks (an element, or a run of text, at
 * depth 0) and names the block each line was ended in (`owner`), so `splice` can keep the blocks whose lines did not
 * change (thymer-todo-7gj). @param {string} html
 */
function scan(html) {
  /** @type {string[]} */ const lines = [];
  /** @type {number[]} */ const owner = [];
  /** @type {Array<{ start: number, end: number }>} */ const blocks = [];
  /** @type {string[]} */ const open = []; // the elements open at this point, outermost first
  /** @type {Map<string, number>} */ const opened = new Map(); // `open` by name: a stray close searches nothing (thymer-todo-e7j6)
  let blk = -1;
  let inText = false; // a text block at depth 0 runs on
  let cur = "";
  let bullet = false;
  let pre = false; // inside <pre>: each newline of the text ends a line, tabs stay
  let lead = false; // just after <pre>: HTML drops one newline
  let first = true; // no text line yet: the raw indent of the first one is dropped (an entity stays here; normalize trims it)
  const push = () => {
    lines.push(cur.trimEnd());
    owner.push(blk);
    if (pre || cur.trim()) first = false;
    cur = "";
  };
  const flush = () => (cur.trim() ? push() : void (cur = ""));
  /** @param {number} start */
  const begin = (start) => {
    blk = blocks.length;
    blocks.push({ start, end: html.length });
  };
  // Each branch is linear: an unclosed comment runs to the end, and a tag body stops at `<`.
  for (const m of html.matchAll(/<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9:-]*)(?=[\s>]|\/>)[^<>]*>|[^<]+|</gi)) {
    const [tok, close, name] = m;
    const at = m.index;
    if (tok.startsWith("<!--")) {
      inText = false;
      continue;
    }
    if (!open.length && !name) {
      if (!inText && tok.trim()) {
        begin(at);
        inText = true;
      }
      if (inText) /** @type {{ end: number }} */ (blocks[blk]).end = at + tok.length;
    }
    if (!name) {
      if (bullet && !cur.trim()) {
        cur = "- ";
        bullet = false;
      }
      const text = lead ? tok.replace(/^\r?\n/, "") : tok;
      lead = false;
      if (pre && tok !== "<") text.split(/\r\n?|\n/).forEach((part, i) => (i && push(), (cur += decode(part))));
      else if (tok === "<") cur += "<";
      else {
        // Raw white space collapses before entities decode, so an encoded tab or indent survives.
        const raw = tok.replace(/[\t\r\n]+/g, " "); // HTML source layout only; \f and \v are text (bj6.190)
        cur += decode(first && !cur ? raw.trimStart() : raw);
      }
      continue;
    }
    const tag = name.toLowerCase();
    if (tag === "br") push();
    else if (tag === "p") (close ? push : flush)();
    else if (tag === "li") {
      flush();
      bullet = !close;
    } else if (/^(h[1-6]|div|blockquote|pre|ul|ol|table|tr|td|th)$/.test(tag)) flush();
    if (tag === "pre") lead = pre = !close; // after the flush: a closing tag still flushes its last line as preformatted
    // The block edges come after the flushes: a line a tag ends belongs to the block before it.
    inText = false;
    if (close) {
      if (!opened.get(tag)) continue; // a stray closing tag: glue between blocks
      const i = open.lastIndexOf(tag);
      for (let k = i; k < open.length; k++) opened.set(/** @type {string} */ (open[k]), /** @type {number} */ (opened.get(/** @type {string} */ (open[k]))) - 1);
      open.length = i;
      if (!open.length) /** @type {{ end: number }} */ (blocks[blk]).end = at + tok.length;
      continue;
    }
    if (!open.length) begin(at);
    if (!VOID.test(tag) && !tok.endsWith("/>")) {
      open.push(tag);
      opened.set(tag, (opened.get(tag) ?? 0) + 1);
    }
    else if (!open.length) /** @type {{ end: number }} */ (blocks[blk]).end = at + tok.length;
  }
  flush();
  return { lines, owner, blocks };
}

/** Plain lines to the editor's HTML: one paragraph per line. The text is in normal form: no tab, and no space opens its
 * first line, so htmlToText reads it back unchanged with no entity (bj6.191). @param {string} text */
export const textToHtml = (text) => (text === "" ? "" : paragraphs(text.replace(/\r\n?/g, "\n").split("\n")));
/** @param {string[]} lines */
const paragraphs = (lines) => lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("");
/** A block the plain text holds all of: one paragraph of text and line breaks, or nothing (thymer-todo-7gj, thymer-todo-i6v). */
const PLAIN = /^(?:<p>(?:[^<]|<br\s*\/?>)*<\/p>|\s*)$/i;
/** Every top-level block of `html` is plain: written anew, it loses nothing the text does not hold (thymer-todo-i6v). @param {string} html */
const allPlain = (html) => scan(html).blocks.every((k) => PLAIN.test(html.slice(k.start, k.end)));

/**
 * The stored description HTML (no marker) with `text` in place of the top-level blocks whose lines changed; every other
 * block stays byte for byte (thymer-todo-7gj). null: a block to replace holds more than plain text (a link target, an
 * image, a heading, a checklist), and `force` (the user picked Thymer's text) is not set. A text with no tag holds
 * nothing rich: it is written anew. The caller checks the result through the reader. @param {string} html @param {string}
 * text in normal form @param {boolean} force
 */
export function splice(html, text, force) {
  if (!HAS_TAG.test(html)) return textToHtml(text);
  const { lines, owner, blocks } = scan(html);
  // The lines in normal form, each with its block, edges trimmed as normalize trims the whole text.
  /** @type {string[]} */ const O = [];
  /** @type {number[]} */ const o = [];
  lines.forEach((l, i) => storable(l).split("\n").forEach((s) => (O.push(s.trimEnd()), o.push(/** @type {number} */ (owner[i])))));
  let k = 0;
  while (k < O.length && !O[k]?.trim()) k++;
  O.splice(0, k); // one cut, not a shift per blank line (thymer-todo-rbxe)
  o.splice(0, k);
  while (O.length && !O.at(-1)) (O.pop(), o.pop());
  if (O.length) O[0] = /** @type {string} */ (O[0]).trimStart();
  const N = text === "" ? [] : text.split("\n");
  let p = 0;
  while (p < O.length && p < N.length && O[p] === N[p]) p++;
  let s = 0;
  while (s < O.length - p && s < N.length - p && O[O.length - 1 - s] === N[N.length - 1 - s]) s++;
  const b = O.length - s;
  if (p === b && !(p > 0 && p < O.length && o[p - 1] === o[p])) {
    // Lines added between two blocks: no block changes. Next to the block of a neighbour line: a block with no line of
    // its own (an image paragraph) passed over would read as a blank line.
    const at = p > 0 ? /** @type {{ end: number }} */ (blocks[/** @type {number} */ (o[p - 1])]).end : O.length ? /** @type {{ start: number }} */ (blocks[/** @type {number} */ (o[0])]).start : html.length;
    return html.slice(0, at) + paragraphs(N.slice(p, N.length - s)) + html.slice(at);
  }
  // The blocks of the changed lines, or the block a new line splits, with all of their lines.
  const first = /** @type {number} */ (o[p]);
  const last = /** @type {number} */ (o[p === b ? p : b - 1]);
  if (!force && blocks.slice(first, last + 1).some((k) => !PLAIN.test(html.slice(k.start, k.end)))) return null;
  let a2 = p;
  while (a2 > 0 && /** @type {number} */ (o[a2 - 1]) >= first) a2--;
  let b2 = b;
  while (b2 < O.length && /** @type {number} */ (o[b2]) <= last) b2++;
  const { start } = /** @type {{ start: number }} */ (blocks[first]);
  const { end } = /** @type {{ end: number }} */ (blocks[last]);
  return html.slice(0, start) + paragraphs(N.slice(a2, N.length - (O.length - b2))) + html.slice(end);
}

/** A token after a `br` shares its paragraph: the `</p>` right after it stays. */
const BR_TOKEN_END = /^<br[^>]*>\s*\[thymer:[^\]]*\](?:\s*<br\s*\/?>)?\s*<\/p>/i;
/** The escape an earlier build wrote; the web editor decodes it to a bare `[`, which would read as the marker (bj6.335). */
const OLD_ESCAPE = /&#0*91;(?=thymer:)/gi;
/** The description HTML with its marker removed and old escapes rewritten, then `guid` written as the last line. @param {string} html @param {string | null} guid */
const withMarker = (html, guid) => html.replace(OLD_ESCAPE, UNMARKED).replace(COMMENT, "").replace(TOKEN_TAIL, (m) => (BR_TOKEN_END.test(m) ? "</p>" : "")) + (guid ? `<p>[thymer:${guid}]</p>` : "");

/**
 * The parenttask ids that lie in the task's own project (the sync pair); a parent in another project is none of the plugin's business.
 * Fail open: an entry with no `project_id` counts as in the pair. @param {any} t a Vikunja task as the API returns it @returns {number[]}
 */
const pairParents = (t) => (t.related_tasks?.parenttask ?? []).filter((/** @type {{ project_id?: number }} */ p) => p.project_id === undefined || p.project_id === t.project_id).map((/** @type {{ id: number }} */ p) => p.id);

/** The assignees as one text: names, else usernames. @param {Array<{ name?: string, username?: string }> | null} users */
const names = (users) => (users ?? []).map((u) => u.name || u.username || "").filter(Boolean).sort().join(", ");

/** @param {any} t a Vikunja task as the API returns it @returns {RemoteTask} */
function toRemote(t) {
  /** @type {string[]} */ const labels = [];
  /** @type {ReservedKind[]} */ const reserved = [];
  /** @type {string | null} */ let marker = null;
  for (const { title } of /** @type {Array<{ title: string }>} */ (t.labels ?? [])) {
    const kind = RESERVED_LABEL.get(title.toLowerCase());
    const m = MARKER_LABEL.exec(title);
    if (m) marker = m[1] ?? null;
    else if (kind) reserved.push(kind);
    else if (isLabel(title)) labels.push(title);
  }
  let html = String(t.description ?? "");
  const comment = COMMENT.exec(html);
  html = html.replace(COMMENT, "");
  const token = TOKEN_TAIL.exec(html);
  if (token) html = html.slice(0, token.index);
  const parents = pairParents(t);
  return {
    // a task row carries its attachments: one without the key says nothing about them
    ...("attachments" in t ? { attachments: (t.attachments ?? []).map((/** @type {any} */ a) => ({ id: a.id, name: a.file?.name ?? "", mime: a.file?.mime ?? "", size: a.file?.size ?? 0 })) } : {}), // one with no file record is still there
    id: t.id,
    projectId: t.project_id,
    updated: String(t.updated),
    task: normalize({ title: t.title, done: t.done, due: t.due_date, start: t.start_date, labels, description: htmlToText(html), parent: parents.length ? Math.min(...parents) : null, priority: t.priority, assignees: "assignees" in t ? names(t.assignees) : undefined }),
    markerGuid: comment?.[1] ?? token?.[1] ?? marker,
    reserved,
  };
}

/**
 * A file's bytes, or null past MAX_FILE_BYTES: the size a task row states is not the body's, so the body is read no
 * further than the limit (thymer-todo-dow). @param {Response} res @returns {Promise<ArrayBuffer | null>}
 */
async function capped(res) {
  if (!res.body) return new ArrayBuffer(0);
  const reader = res.body.getReader();
  /** @type {Uint8Array[]} */ const parts = [];
  let size = Number(res.headers.get("content-length")) || 0;
  if (size <= MAX_FILE_BYTES) {
    size = 0;
    for (let r = await reader.read(); !r.done && size <= MAX_FILE_BYTES; r = await reader.read()) {
      size += r.value.byteLength;
      parts.push(r.value);
    }
  }
  if (size <= MAX_FILE_BYTES) {
    // one copy into one buffer: the chunks and the result are all that coexist (thymer-todo-nzuy)
    const out = new Uint8Array(size);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.byteLength;
    }
    return out.buffer;
  }
  await reader.cancel();
  return null;
}

// ---------------------------------------------------------------- the remote

/**
 * One remote per run: the label cache lasts as long as the object. Throws `insecure`
 * for an address that is neither https nor loopback http, before any request.
 * @param {RemoteOptions} o
 * @returns {VikunjaRemote}
 */
export function createRemote({ baseUrl, token, fetch: doFetch, origin = "", sleep = timer, now = Date.now, random = Math.random, timeoutMs = TIMEOUT_MS, transferTimeoutMs = TRANSFER_TIMEOUT_MS, pace = {} }) {
  const base = normalizeBaseUrl(baseUrl, origin);
  const api = `${base}/api/v1`;
  const baseOrigin = new URL(base).origin;
  /** @param {RemoteError["class"]} cls @param {number | undefined} status @param {string} message @returns {RemoteError} */
  const fail = (cls, status, message) => ({ class: cls, ...(status === undefined ? {} : { status }), message: redact(message, token) });

  /** The one error for an answer of the wrong shape. @param {string} what e.g. "GET /labels" @param {string} kind */
  const wrong = (what, kind) => fail("server", undefined, `${what}: the answer is not a ${kind}`);
  /** An object with a numeric id. @param {any} b */
  const hasId = (b) => b !== null && typeof b === "object" && !Array.isArray(b) && typeof b.id === "number";
  /** @param {any} b */
  const isNamed = (b) => hasId(b) && typeof b.title === "string";
  /** A nested list the adapter reads: absent, or all entries good. @param {unknown} v @param {(x: any) => boolean} ok */
  const absentOrAll = (v, ok) => v === undefined || v === null || (Array.isArray(v) && v.every(ok));
  /** A task, project or label: an id and a title, and a task's labels, parents and attachments as sound. A parent and an attachment need only an id. @param {any} b */
  const isRow = (b) => isNamed(b) && absentOrAll(b.labels, isNamed) && absentOrAll(b.related_tasks?.parenttask, hasId) && absentOrAll(b.attachments, hasId);
  /** A list answer: `null` is an empty list, anything else that is no array of rows is a server error. @param {{ body: any }} r @param {string} what @returns {any[]} */
  const arr = (r, what) => {
    if (r.body === null) return [];
    if (Array.isArray(r.body) && r.body.every(isRow)) return r.body;
    throw wrong(what, "list");
  };
  /** A single row (a task or a label): a sound row, else a server error. @param {{ body: any }} r @param {string} what @param {string} kind @returns {any} */
  const row = (r, what, kind) => {
    if (isRow(r.body)) return r.body;
    throw wrong(what, kind);
  };

  let tail = Promise.resolve();
  /** @type {Map<string, { id: number, title: string }> | null} */
  let labelIndex = null;
  /** @type {(() => Promise<void>) | null} */
  let hook = null;

  /**
   * One attempt: waits for the pace, sends, and turns the answer into a body or a RemoteError. `form` is a multipart
   * body; `binary` answers the bytes; either moves a file and gets the longer timeout.
   * @param {string} method @param {string} path @param {{ query?: string[][], body?: unknown, form?: FormData, binary?: boolean, auth?: boolean }} o
   * @returns {Promise<{ ok: true, body: any, headers: Headers } | { ok: false, err: RemoteError, wait?: number }>}
   */
  async function once(method, path, { query, body, form, binary = false, auth = true }) {
    const limit = form || binary ? transferTimeoutMs : timeoutMs;
    // The slot is taken before the sleep, so remotes that share `pace` never take the same one.
    const at = Math.max(now(), (pace.at ?? -Infinity) + MIN_GAP_MS);
    pace.at = at;
    if (at > now()) await sleep(at - now());
    pace.at = Math.max(pace.at, now()); // a late timer pushes the next slot
    const what = `${method} ${path}`;
    /** @type {Record<string, string>} */ const headers = { accept: "application/json" };
    if (auth) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let res;
    let text = "";
    /** @type {ArrayBuffer | null} */ let bytes = null;
    try {
      res = await doFetch(api + path + (query ? `?${new URLSearchParams(query)}` : ""), {
        method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)), redirect: "error", signal: AbortSignal.timeout(limit),
      });
      if (binary && res.ok) bytes = await capped(res);
      else text = await res.text();
    } catch (e) {
      if (e instanceof TypeError) return { ok: false, err: fail("network", undefined, `${what}: ${e.message}`) };
      const name = /** @type {any} */ (e)?.name;
      return { ok: false, err: fail("server", undefined, name === "TimeoutError" || name === "AbortError" ? `${what}: timeout after ${limit} ms` : `${what}: request failed`) };
    }
    if (res.redirected || (res.url && new URL(res.url).origin !== baseOrigin)) return { ok: false, err: fail("network", undefined, `${what}: the answer came from another origin`) };
    if (binary && res.ok) return { ok: true, body: bytes, headers: res.headers };
    /** @type {any} */ let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      if (res.ok) return { ok: false, err: fail("server", res.status, `${what}: the answer is not JSON`) };
    }
    if (res.ok) return { ok: true, body: data, headers: res.headers };
    const s = res.status;
    // A 403 on a write is the task's project refusing it (shared read-only), not the token (thymer-todo-dr1).
    // A write the server rejects as invalid for its task (such as a label over 250 characters) is "invalid" (thymer-todo-7jt6);
    // a GET 400 stays "server": list's composite-filter fallback reads it.
    const cls = s === 403 && method !== "GET" ? "forbidden" : s === 401 || s === 403 ? "auth" : s === 404 ? "missing" : s === 429 ? "rate"
      : method !== "GET" && [400, 412, 413, 422].includes(s) ? "invalid" : "server";
    const detail = typeof data?.message === "string" ? `: ${data.message.slice(0, 200)}` : "";
    const after = res.headers.get("retry-after");
    const ms = after === null ? NaN : /^\d+$/.test(after.trim()) ? Number(after) * 1000 : Date.parse(after) - now();
    return { ok: false, err: fail(cls, s, `${what}: HTTP ${s}${detail}`), wait: Number.isFinite(ms) ? Math.min(Math.max(ms, 0), RETRY_AFTER_CAP_MS) : undefined };
  }

  /**
   * One request at a time, retried as the design says: rate and server errors up to
   * RETRY_MAX_MS.length times; `rateOnly` (creates) retries only rate errors.
   * @param {string} method @param {string} path @param {{ query?: string[][], body?: unknown, form?: FormData, binary?: boolean, auth?: boolean, rateOnly?: boolean }} [o]
   */
  function request(method, path, o = {}) {
    const run = tail.then(async () => {
      for (let n = 0; ; n++) {
        if (hook) await hook(); // the engine's lease check (bj6.150): its throw ends the request unsent
        const r = await once(method, path, o);
        if (r.ok) {
          // and once after the answer: the Thymer write that follows may not run on a lease the request outlasted (thymer-todo-hlx)
          if (hook) await hook();
          return r;
        }
        const e = r.err;
        // A DELETE whose target is gone is done: a retry after a lost answer must not fail the step (bj6.149).
        if (method === "DELETE" && e.class === "missing") return { ok: /** @type {const} */ (true), body: null, headers: new Headers() };
        const retryable = o.rateOnly ? e.class === "rate" : e.class === "rate" || (e.class === "server" && (e.status === undefined || e.status >= 500));
        const ceiling = RETRY_MAX_MS[n];
        if (!retryable || ceiling === undefined) throw e;
        await sleep(r.wait ?? random() * ceiling);
      }
    });
    tail = run.then(() => {}, () => {});
    return run;
  }

  /** @param {{ headers: Headers }} r @param {number} page @param {number} count */
  function more(r, page, count) {
    const total = Number(r.headers.get("x-pagination-total-pages"));
    return Number.isFinite(total) && total > 0 ? page < total : count > 0; // no header (CORS hides it): only an empty page is the last, the seen-set in paged() stops a proxy that repeats
  }

  /** The server's page count says there are pages after `page`. @param {{ headers: Headers }} r @param {number} page */
  const promised = (r, page) => page < Number(r.headers.get("x-pagination-total-pages"));

  /**
   * Calls `add` once per row with a new id, page after page, until the server says last page
   * or a page adds no new id (a proxy that ignores `page` and hides the total would loop forever).
   * A page with no new id while the server's page count promises more is an incomplete listing: a server error.
   * Returns the number of requests. @param {string} path @param {string[][]} query @param {(row: any) => void} add @returns {Promise<number>}
   */
  async function paged(path, query, add) {
    /** @type {Set<number>} */ const seen = new Set();
    for (let page = 1; ; page++) {
      const r = await request("GET", path, { query: [...query, ["page", String(page)]] });
      const rows = arr(r, `GET ${path}`);
      const before = seen.size;
      for (const row of rows) if (!seen.has(row.id)) {
        seen.add(row.id);
        add(row);
      }
      // The page before this one already promised it, so a repeat of the last page counts too.
      if (seen.size === before && promised(r, Math.max(1, page - 1))) throw fail("server", undefined, `GET ${path}: page ${page} adds nothing and more are promised, the listing is incomplete`);
      if (seen.size === before || !more(r, page, rows.length)) return page;
    }
  }

  /**
   * A task as the API returns it; null for a 403: a task this token cannot see (another user moved it into a project
   * this user cannot read), which the callers handle as moved. A 403 on /projects and /info stays auth (bj6.144).
   * @param {number} id
   */
  const getRaw = async (id) => {
    try {
      return row(await request("GET", `/tasks/${id}`), `GET /tasks/${id}`, "task");
    } catch (e) {
      if (isTyped(e) && /** @type {RemoteError} */ (e).status === 403) return null;
      throw e;
    }
  };

  /** Labels by lower-case title; read once per remote object. */
  async function labels() {
    if (labelIndex) return labelIndex;
    const index = new Map();
    await paged("/labels", [["s", ""]], (l) => void (index.has(l.title.toLowerCase()) || index.set(l.title.toLowerCase(), l)));
    return (labelIndex = index);
  }

  /** @param {string} title @returns {Promise<number>} */
  async function labelId(title) {
    const index = await labels();
    let l = index.get(title.toLowerCase());
    if (!l) {
      l = row(await request("PUT", "/labels", { body: { title }, rateOnly: true }), "PUT /labels", "label");
      index.set(title.toLowerCase(), l);
    }
    return l.id;
  }

  /** Sets all labels of a task at once. @param {number} id @param {number[]} ids */
  const setLabels = (id, ids) => request("POST", `/tasks/${id}/labels/bulk`, { body: { labels: ids.map((x) => ({ id: x })) } });

  /** Vikunja answers 404 for a missing parent too: while the task itself is there, that write was rejected, the task is
   * not gone (thymer-todo-d8r0). @param {number} id @param {number} parent */
  const addParent = async (id, parent) => {
    try {
      await request("PUT", `/tasks/${id}/relations`, { body: { other_task_id: parent, relation_kind: "parenttask" }, rateOnly: true });
    } catch (e) {
      if (!isTyped(e) || /** @type {RemoteError} */ (e).class !== "missing" || !(await getRaw(id))) throw e;
      throw { .../** @type {RemoteError} */ (e), class: /** @type {const} */ ("invalid") };
    }
  };

  /** The caller named the pair's project and the task lies in another one: not the pair's to write. @param {any} raw @param {number} [projectId] */
  const outside = (raw, projectId) => projectId !== undefined && raw.project_id !== projectId;

  /** An error after some requests of a write landed names what they overwrote, with the value Vikunja holds now, so the
   * engine keeps its record and its base (thymer-todo-3e9m, thymer-todo-8v0f).
   * @param {unknown} e @param {NonNullable<RemoteError["written"]>} written @returns {unknown} */
  const landed = (e, written) => (Object.keys(written).length && isTyped(e) ? { .../** @type {RemoteError} */ (e), written } : e);

  /** @type {VikunjaRemote} */
  const remote = {
    /** Open projects the token can read, by title, for the settings picker. Vikunja adds pseudo projects with a negative id. */
    async projects() {
      /** @type {Array<{ id: number, title: string }>} */ const out = [];
      await paged("/projects", [], (p) => void (p.id > 0 && !p.is_archived && out.push({ id: p.id, title: p.title })));
      return out.sort((a, b) => a.title.localeCompare(b.title));
    },

    async check() {
      /** @param {string} result @param {string} [fix] */
      const out = (result, fix) => /** @type {any} */ ({ result, origin, ...(fix ? { fix } : {}) });
      try {
        const v = (await request("GET", "/info", { auth: false })).body?.version;
        await request("GET", "/projects");
        const have = typeof v === "string" ? version(v) : null;
        const tested = /** @type {number[]} */ (version(TESTED_VERSION));
        const at = have === null ? -1 : have.findIndex((n, i) => n !== tested[i]);
        const older = have !== null && at >= 0 && /** @type {number} */ (have[at]) < /** @type {number} */ (tested[at]);
        return { ...out("ok"), ...(typeof v === "string" ? { version: v } : {}), ...(older ? { warning: `Vikunja ${v} is older than ${TESTED_VERSION}, the newest version this plugin was tested with.` } : {}) };
      } catch (e) {
        if (!isTyped(e)) throw e;
        const c = /** @type {RemoteError} */ (e).class; // this adapter throws no StoreError
        const cls = c === "forbidden" ? "auth" : c === "invalid" ? "server" : c; // check only reads: a 403 here is the token, and no write is invalid
        const fix = cls === "network"
          ? `The server at ${base} could not be reached. Check the address and that the server is up, and allow the origin in Vikunja's CORS setting: set cors.enable to true and add VIKUNJA_CORS_ORIGINS=${origin} (cors.origins). Or, only when that setting is off, let the proxy in front of /api/ send Access-Control-Allow-Origin: ${origin}, Access-Control-Allow-Headers: Authorization, Content-Type, Accept, Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS and Access-Control-Expose-Headers: X-Pagination-Total-Pages, Retry-After, and answer OPTIONS with 204. Snippets for nginx and Caddy: the README, CORS.`
          : FIX[cls];
        return out(cls, fix);
      }
    },

    async list(projectId, o = {}) {
      /** @type {Map<number, RemoteTask>} */ const found = new Map();
      let pages = 0;
      let needsFull = false;
      const project = `project = ${projectId}`;
      if (o.since === undefined) {
        pages = await paged("/tasks", [["filter", project], ["per_page", String(PAGE)], ["sort_by", "id"], ["order_by", "asc"]], (t) => void found.set(t.id, toRemote(t)));
      } else {
        /** @type {{ u: string, id: number } | null} */ let cur = null;
        let prev = 0;
        for (;;) {
          const filter = cur === null ? `${project} && updated >= '${o.since}'`
            : pace.noComposite !== base ? `${project} && (updated > '${cur.u}' || (updated = '${cur.u}' && id > ${cur.id}))`
            : `${project} && updated >= '${cur.u}'`;
          let r;
          try {
            r = await request("GET", "/tasks", { query: [["filter", filter], ["sort_by", "updated"], ["sort_by", "id"], ["order_by", "asc"], ["order_by", "asc"], ["per_page", String(PAGE)]] });
          } catch (e) {
            if (cur !== null && pace.noComposite !== base && isTyped(e) && /** @type {RemoteError} */ (e).status === 400) {
              pace.noComposite = base; // the server does not take the composite filter: page by `updated >=`
              continue;
            }
            throw e;
          }
          pages++;
          const rows = arr(r, "GET /tasks");
          if (rows.every((t) => found.has(t.id))) {
            // a page of tasks all seen: ties beyond a page; only a full listing is complete. A shorter page is the repeat of the last rows: the end (no header, bj6.90).
            // shortcut: with no header and no composite filter, k>=2 tasks written in the same second still give prev === k and needsFull true; the page cap is unknown, so that cannot be told from a clamped page. A single row cannot be a clamped page (bj6.117).
            needsFull = promised(r, 1) || (rows.length > 1 && rows.length >= prev);
            break;
          }
          prev = rows.length;
          for (const t of rows) found.set(t.id, toRemote(t));
          if (!more(r, 1, rows.length)) break;
          const last = /** @type {any} */ (rows[rows.length - 1]);
          cur = { u: String(last.updated), id: last.id };
        }
      }
      const tasks = [...found.values()];
      let maxUpdated = /** @type {string | null} */ (null);
      for (const t of tasks) if (maxUpdated === null || Date.parse(t.updated) > Date.parse(maxUpdated)) maxUpdated = t.updated;
      return { tasks, maxUpdated, onePage: pages === 1, needsFull };
    },

    async get(id) {
      const raw = await getRaw(id);
      // Not visible: project 0 is no real Vikunja project, so the engine reads the task as moved out of the pair.
      return raw ? toRemote(raw) : { id, projectId: 0, updated: "", task: normalize({}), markerGuid: null, reserved: [] };
    },

    async create(projectId, t, markerGuid) {
      const description = textToHtml(t.description) + (markerGuid ? `<p>[thymer:${markerGuid}]</p>` : "");
      const body = { title: t.title, description, done: t.done, due_date: dateOut(t.due), start_date: dateOut(t.start), ...(t.priority === undefined ? {} : { priority: t.priority }) };
      const id = row(await request("PUT", `/projects/${projectId}/tasks`, { body, rateOnly: true }), `PUT /projects/${projectId}/tasks`, "task").id;
      /** @type {Partial<Task>} */ const written = {};
      try {
        if (t.labels.length) {
          const ids = [];
          for (const l of t.labels) ids.push(await labelId(l));
          await setLabels(id, ids);
          written.labels = t.labels;
        }
        if (t.parent !== null) await addParent(id, t.parent);
      } catch (e) {
        // the task is there without the rest: the engine links it with what landed (thymer-todo-chus)
        throw isTyped(e) ? { .../** @type {RemoteError} */ (landed(e, written)), created: id } : e;
      }
      return id;
    },

    async update(id, changed, expect, markerGuid, projectId, force = false) {
      const raw = await getRaw(id);
      if (!raw || outside(raw, projectId)) return "stale"; // not visible or moved: the next run's join reads it as moved
      const cur = toRemote(raw);
      // A marker write alone depends on no field, only on the task not being parked (thymer-todo-jdj). "unmatched" is
      // the one parking a match marks, then lifts.
      if (Object.keys(changed).length === 0 ? cur.reserved.some((k) => k !== "unmatched") : !sameTask(comparable(cur.task, expect), expect)) return "stale";
      // The full task goes back (Q5): everything the API returned, with only the changed fields replaced.
      const body = { ...raw };
      /** The task fields the POST overwrites. @type {string[]} */ const sent = [];
      /** @param {string} key @param {unknown} value @param {string} [field] */
      const put = (key, value, field) => void ((body[key] = value), field && sent.push(field));
      if (changed.title !== undefined && changed.title !== cur.task.title) put("title", changed.title, "title");
      if (changed.done !== undefined && changed.done !== cur.task.done) put("done", changed.done, "done");
      if (changed.due !== undefined && changed.due !== cur.task.due) put("due_date", dateOut(changed.due), "due");
      if (changed.start !== undefined && changed.start !== cur.task.start) put("start_date", dateOut(changed.start), "start");
      if (changed.priority !== undefined && changed.priority !== cur.task.priority) put("priority", changed.priority, "priority");
      const rawLabels = /** @type {Array<{ id: number, title: string }>} */ (raw.labels ?? []);
      const dropMarkerLabel = markerGuid !== undefined && rawLabels.some((l) => MARKER_LABEL.test(l.title));
      const marker = markerGuid === undefined ? cur.markerGuid : markerGuid;
      // Only the blocks whose lines changed are written anew, and only plain ones unless forced (thymer-todo-7gj). The
      // result must read back as the text, or the next run would write it again: else it is refused, or forced whole.
      let html = null;
      const tail = marker ? `<p>[thymer:${marker}]</p>` : "";
      const describe = changed.description !== undefined && changed.description !== cur.task.description;
      if (describe) {
        const stored = withMarker(String(raw.description ?? ""), null);
        html = splice(stored, /** @type {string} */ (changed.description), force);
        // A splice that reads back otherwise (an encoded indent no longer on the first line) is written whole when it
        // drops nothing rich (thymer-todo-i6v).
        if (html !== null && toRemote({ ...raw, description: html + tail }).task.description !== changed.description) html = force || allPlain(stored) ? textToHtml(/** @type {string} */ (changed.description)) : null;
      }
      if (html !== null) put("description", html + tail, "description");
      // A dropped marker label may be the only place the marker is: write it to the description first (bj6.276).
      else if (marker !== cur.markerGuid || dropMarkerLabel) put("description", withMarker(String(raw.description ?? ""), marker));
      /** @type {Partial<Task>} */ const written = {};
      try {
        if (!same(body, raw)) {
          await request("POST", `/tasks/${id}`, { body });
          Object.assign(written, Object.fromEntries(sent.map((f) => [f, changed[/** @type {keyof Task} */ (f)]])));
        }

        const relabel = changed.labels !== undefined && !same(changed.labels, cur.task.labels);
        if (relabel || dropMarkerLabel) {
          // Labels that are no hashtags, and reserved ones of either side, stay as they are; hashtag labels are replaced.
          const keep = rawLabels.filter((l) => !(markerGuid !== undefined && MARKER_LABEL.test(l.title)) && !(relabel && isLabel(l.title)));
          const ids = keep.map((l) => l.id);
          if (relabel) for (const l of /** @type {string[]} */ (changed.labels)) ids.push(await labelId(l));
          await setLabels(id, ids);
          if (relabel) written.labels = changed.labels;
        }

        if (changed.parent !== undefined && changed.parent !== cur.task.parent) {
          let left = pairParents(raw);
          for (const p of [...left]) if (p !== changed.parent) {
            await request("DELETE", `/tasks/${id}/relations/parenttask/${p}`);
            left = left.filter((x) => x !== p);
            written.parent = left.length ? Math.min(...left) : null; // an old parent is gone, the new one not there yet
          }
          if (changed.parent !== null && !left.includes(changed.parent)) {
            await addParent(id, changed.parent);
            written.parent = changed.parent;
          }
        }
      } catch (e) {
        throw landed(e, written);
      }
      return describe && html === null ? "refused" : "done"; // every other field is written
    },

    async park(id, kind, projectId) {
      let raw;
      try {
        raw = await getRaw(id);
      } catch (e) {
        if (isTyped(e) && /** @type {RemoteError} */ (e).class === "missing") return "done"; // gone: nothing left to park, as remove answers (bj6.323)
        throw e;
      }
      if (!raw || outside(raw, projectId)) return "stale"; // not visible or moved: nothing of the pair's here to park
      const rawLabels = /** @type {Array<{ id: number, title: string }>} */ (raw.labels ?? []);
      const name = kind === null ? null : `thymer-${kind}`;
      // Parking removes the link (the marker); un-parking removes the reserved labels.
      const keep = rawLabels.filter((l) => (kind === null ? !RESERVED_LABEL.has(l.title.toLowerCase()) : !MARKER_LABEL.test(l.title)));
      const ids = keep.map((l) => l.id);
      if (name !== null && !rawLabels.some((l) => l.title.toLowerCase() === name)) ids.push(await labelId(name));
      // Labels first: a failure after this leaves the reserved label, or (before it) the marker; never neither (a missing marker with no label recreates the deleted task).
      const relabel = !same(ids, rawLabels.map((l) => l.id));
      if (relabel) await setLabels(id, ids);
      if (kind !== null) {
        const description = withMarker(String(raw.description ?? ""), null);
        try {
          if (description !== String(raw.description ?? "")) await request("POST", `/tasks/${id}`, { body: { ...raw, description } });
        } catch (e) {
          throw landed(e, relabel ? { reserved: [...new Set([...toRemote(raw).reserved, kind])] } : {}); // the task is parked: its tombstone stays (thymer-todo-61xi)
        }
      }
      return "done";
    },

    async remove(id, projectId, expect) {
      if (projectId !== undefined) {
        // Vikunja has no conditional delete: one GET first, as update and park do (bj6.239).
        let raw;
        try {
          raw = await getRaw(id);
        } catch (e) {
          if (isTyped(e) && /** @type {RemoteError} */ (e).class === "missing") return "done"; // gone already: a retry after a lost answer (bj6.149)
          throw e;
        }
        if (!raw || outside(raw, projectId)) return "stale"; // not visible or moved: not the pair's to delete
        // edited since the listing: kept, as update keeps it (thymer-todo-n19)
        if (expect && !sameTask(comparable(toRemote(raw).task, expect), expect)) return "stale";
      }
      await request("DELETE", `/tasks/${id}`);
      return "done";
    },

    async download(taskId, fileId, projectId) {
      if (projectId !== undefined) {
        // a file of a task moved out of the pair's project is not the pair's to import (thymer-todo-7y1)
        const raw = await getRaw(taskId);
        if (!raw || outside(raw, projectId)) return "stale";
      }
      return (await request("GET", `/tasks/${taskId}/attachments/${fileId}`, { binary: true })).body;
    },

    async attach(taskId, file, projectId) {
      // the attachment calls name no project: one GET first, as update, park and remove do (thymer-todo-x56)
      const raw = await getRaw(taskId);
      if (!raw || outside(raw, projectId)) return "stale";
      const form = new FormData();
      form.append("files", new Blob([file.data], { type: file.mime || "application/octet-stream" }), file.name);
      // as a create: retried only on a rate limit; a lost answer is claimed by name and size on the next run
      const made = (await request("PUT", `/tasks/${taskId}/attachments`, { form, rateOnly: true })).body?.success?.[0];
      return typeof made?.id === "number" ? made.id : null;
    },

    async detach(taskId, fileId, projectId) {
      const raw = await getRaw(taskId);
      if (!raw || outside(raw, projectId)) return "stale";
      await request("DELETE", `/tasks/${taskId}/attachments/${fileId}`);
      return "done";
    },

    onRequest(fn) {
      hook = fn;
    },
  };
  return remote;
}
