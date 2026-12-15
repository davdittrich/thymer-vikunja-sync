// @ts-check
// The task line of the Thymer store: its stored keys, its readers and writers, and the role claim lines. No cache lives
// here: thymer.js owns every cache (moved out of thymer.js, thymer-todo-he73).

import { DATE_ONLY, HASHTAG, META_VERSION, PLUGIN_ID, RESERVED_KINDS, groupBy, normalize } from "./engine.js";

/**
 * @typedef {import("./engine.js").Task} Task
 * @typedef {import("./engine.js").Pair} Pair
 * @typedef {import("./engine.js").Meta} Meta
 * @typedef {import("./engine.js").ReservedKind} ReservedKind
 * @typedef {import("./engine.js").StoreError} StoreError
 * @typedef {import("./engine.js").LogKind} LogKind
 * @typedef {import("./engine.js").LogRow} LogRow
 * @typedef {"target" | "conflicts" | "tombstones"} Role
 * @typedef {{ data: DataAPI, DateTime: typeof DateTime }} Sdk
 * @typedef {{ role: Role, projectId: number, collectionGuid?: string, rebuild: boolean, line: PluginLineItem }} Claim
 * @typedef {{ rec: PluginRecord, lines: PluginLineItem[], claim: Claim | null, inPair: boolean }} Scanned
 * @typedef {{ type: string, text: any }} Seg
 */

export const META_KEY = PLUGIN_ID;
export const ROLE_KEY = `${META_KEY}.role`;
export const LEASE_KEY = `${META_KEY}.lease`;
export const ENTRY_KEY = `${META_KEY}.entry`;
/** The Vikunja server (config.baseUrl) the pair's links belong to, on the target claim line beside the lease (bj6.196). */
export const SERVER_KEY = `${META_KEY}.server`;
/** The side ("local" or "remote") of a conflict choice line, so a reorder keeps its meaning (bj6.203). */
export const CHOICE_KEY = `${META_KEY}.choice`;
/** The settings panel's pick on a log entry line: "local", "remote", or true to restore. */
export const PICK_KEY = `${META_KEY}.pick`;
/** The title a note was named after, on its task line, for the time the base holds none (thymer-todo-548). */
export const NAMED_KEY = `${META_KEY}.named`;
/** The record an older build's claim line was moved out of, until that record is trashed or kept (thymer-todo-6ur). */
export const FROM_KEY = `${META_KEY}.from`;
/** On the target claim line: when `migrate` last moved task lines into notes of their own (thymer-todo-d9e). */
export const MIGRATED_KEY = `${META_KEY}.migrated`;
/** The field stamp on a main task's line: the record and what its fields held after the last write. */
export const FIELDS_KEY = `${META_KEY}.fields`;
/** A file line's stamp: the Vikunja attachment it holds. */
export const ATTACHMENT_KEY = `${META_KEY}.attachment`;
/** A task line's known attachments ({ vid, ids }), the store's own: no link write rebuilds it. */
export const KNOWN_KEY = `${META_KEY}.attachments`;
/** The guid of the old log line a rewritten entry was written from (thymer-todo-9z8). */
export const WAS_KEY = `${META_KEY}.was`;
/** The config custom field that marks a collection as the plugin's data. */
export const DATA_KEY = "vikunjaSyncData";
export const ROLES = /** @type {const} */ (["target", "conflicts", "tombstones"]);
export const TITLE_TYPES = new Set(["text", "bold", "italic", "code", "link", "linkobj", "ref"]);

/** @param {string} op @param {string} message @returns {StoreError} */
export const storeError = (op, message) => ({ class: "store", op, message });
/** A null or false setter result is a failed write. @param {string} op @param {unknown[]} results */
export function ok(op, results) {
  if (results.some((r) => r === null || r === false)) throw storeError(op, "the Thymer SDK refused a write");
}
/** @param {string} a @param {string} b */
export const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** @param {unknown} v @returns {any} */
export function json(v) {
  if (typeof v !== "string") return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- reading a line

/** @param {Seg} s */
const segText = (s) => (typeof s.text === "string" ? s.text : typeof s.text?.title === "string" ? s.text.title : "");
/** @param {PluginLineItem} l */
export const plain = (l) => l.segments.map(segText).join("");
/** @param {PluginLineItem} l @param {Set<string | null>} parents A plain leaf note line: no task status, a text line, no children. */
export const isNote = (l, parents) => l.type === "text" && l.getTaskStatus() === null && !parents.has(l.guid);
/** The lines with a child other than a leaf file line: a note with only files below it is still a note, and its files
 * are its task's (thymer-todo-592). @param {PluginLineItem[]} lines */
export const parentSet = (lines) => {
  const any = new Set(lines.map((l) => l.parent_guid));
  return new Set(lines.filter((l) => l.type !== "file" || any.has(l.guid)).map((l) => l.parent_guid));
};
/** @param {Seg} s */
export const tagName = (s) => String(s.text).replace(/^#/, "").toLowerCase();
/** @param {string} name @returns {ReservedKind | null} */
export const reservedKind = (name) => RESERVED_KINDS.find((k) => name === `vikunja-${k}`) ?? null;
/** Vikunja's reserved labels: state of the other side, never a label here, and a relabel keeps them (bj6.36). @param {string} name */
const foreign = (name) => RESERVED_KINDS.some((k) => name.toLowerCase() === `thymer-${k}`);

const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
/**
 * A date stays a date; a time is read as local time and becomes a UTC date-time (`normalize` owns the 12:00 UTC rule).
 * Wall-clock parts cannot name the second pass of the hour repeated when daylight saving time ends, and Date takes the
 * first: where the link's instant `base` shows these parts, it is that instant (thymer-todo-2hs).
 * @param {DateTime} dt @param {string | null} [base] @returns {string | null}
 */
export function dateOf(dt, base) {
  const p = dt.getParts();
  // The SDK counts months from 0 (January is 0, which is falsy): bj6.15.
  if (!p.year || p.month === undefined || !p.day) return null;
  if (p.hours === undefined) return `${String(p.year).padStart(4, "0")}-${pad(p.month + 1)}-${pad(p.day)}`;
  const d = new Date(p.year, p.month, p.day, p.hours, p.minutes ?? 0, p.seconds ?? 0);
  if (Number.isNaN(d.getTime())) return null;
  const b = base?.includes("T") ? new Date(base) : null;
  const shows = b && [b.getFullYear(), b.getMonth(), b.getDate(), b.getHours(), b.getMinutes(), b.getSeconds()].every((v, i) => v === [p.year, p.month, p.day, p.hours, p.minutes ?? 0, p.seconds ?? 0][i]);
  return shows ? b.toISOString() : d.toISOString();
}

/** The index of the first datetime segment that holds a date; a time alone is no date (bj6.296). @param {Seg[]} segs @param {Sdk["DateTime"]} DT */
const dateAt = (segs, DT) => segs.findIndex((s) => s.type === "datetime" && new DT(s.text).getParts().year);

/** @param {Sdk} sdk @param {PluginLineItem} line @param {PluginLineItem[]} notes the line's leaf note lines
 * @param {Task | null | undefined} [base] the link whose instants name the repeated hour (thymer-todo-2hs): the line's own by default; null: none */
export function readLine(sdk, line, notes, base = readMeta(line.props?.[META_KEY])?.base) {
  const segments = /** @type {Seg[]} */ (line.segments);
  /** @type {string[]} */ const labels = [];
  /** @type {ReservedKind[]} */ const reserved = [];
  for (const s of segments) {
    if (s.type !== "hashtag") continue;
    const name = tagName(s);
    const kind = reservedKind(name);
    if (kind) reserved.push(kind);
    else if (!foreign(name)) labels.push(name);
  }
  let start = null;
  let due = null;
  const when = segments[dateAt(segments, sdk.DateTime)];
  if (when) {
    const dt = new sdk.DateTime(when.text);
    const end = dt.getRangeEnd();
    if (end) start = dateOf(dt, base?.start);
    due = dateOf(end ?? dt, base?.due);
  }
  const status = line.getTaskStatus();
  const task = normalize({
    title: segments.filter((s) => TITLE_TYPES.has(s.type)).map(segText).join(""),
    done: status === "done" || status === "canceled",
    due, start, labels,
    description: notes.map(plain).join("\n"),
  });
  return { task, reserved };
}

/** The meta as stored: a JSON string (exported for the fake store, which keeps meta the same way). @param {unknown} stored @returns {Meta | null} */
export function readMeta(stored) {
  const m = json(stored);
  // A newer version has its own shape: keep the version, so the engine halts instead of reading the line as unlinked (bj6.318).
  if (Number.isInteger(m?.v) && m.v > META_VERSION) return { v: m.v, vikunjaId: m.vikunjaId, base: normalize({}) };
  if (!m || !Number.isInteger(m.v) || !Number.isInteger(m.vikunjaId) || typeof m.base !== "object" || m.base === null) return null;
  const base = /** @type {Record<string, unknown>} */ (normalize(m.base));
  // A field the engine left unknown (a waiting conflict) is absent from the JSON and stays unknown, never a default (bj6.33).
  for (const f of Object.keys(base)) if (!(f in m.base)) base[f] = undefined;
  return { v: m.v, vikunjaId: m.vikunjaId, base: /** @type {Task} */ (base), ...(typeof m.moving === "string" ? { moving: m.moving } : {}) };
}

/** A restore line's mark (bj6.186), as a LocalTask field; exported for the fake store. @param {unknown} meta the stored meta, parsed or not @returns {{ restores?: string }} */
export function restoresOf(meta) {
  const m = typeof meta === "string" ? json(meta) : meta;
  return typeof m?.restores === "string" ? { restores: m.restores } : {};
}

/** The SDK reports the record's own guid as `parent_guid` of a top-level line (live run, bj6.12); this reads null there. @param {PluginLineItem} l @returns {string | null} */
export const parentOf = (l) => (l.parent_guid === l.getRecord().guid ? null : l.parent_guid);

/**
 * The line read against its meta. A blank line is no task yet (null). A linked one keeps its last synced title:
 * Vikunja takes no empty title, and a blank line is no deletion. An undo can leave one (live run, bj6.17).
 * A single date on a line is the due date. Only a range states a start: else it is the link's (thymer-todo-wy8).
 * 0.1.0 wrote a start alone as the line's date, so under its `v: 1` link to a start with no due date the line's lone
 * date is the start, and no date means the user removed it (thymer-todo-8x7). `moving` is set while the plugin takes
 * that date off: then only the date it names is the start, and no date means the meta's.
 * @param {Task} task @param {Meta | null} meta @param {unknown} [stored] the line's meta as stored; where it is no
 *   link, it may still hold the start and the priority the line does not state (thymer-todo-icx, thymer-todo-dar)
 *   @returns {Task | null}
 */
export function untitled(task, meta, stored) {
  const b = meta?.base;
  const old = meta?.v === 1 && startOnly(meta);
  // A base that a waiting conflict left without the value has the line's beside it (thymer-todo-6no).
  const kept = json(stored);
  // No line can state a priority or an assignee: they are the link's, unless the record's priority field says more
  // (`combine`).
  const priority = b?.priority !== undefined ? b.priority : normalize({ priority: kept?.priority }).priority;
  let t = { ...task, ...(priority === undefined ? {} : { priority }), ...(b?.assignees === undefined ? {} : { assignees: b.assignees }) };
  if (t.start === null) {
    const start = b?.start !== undefined ? b.start : kept?.start;
    if (old && t.due !== null && t.due === (meta.moving ?? t.due)) t = { ...t, start: t.due, due: null };
    else if (!(old && meta.moving === undefined) && typeof start === "string") t = { ...t, start };
  }
  return t.title.trim() !== "" ? t : b ? { ...t, title: b.title } : null;
}

/** @param {Meta | null} m Is the link's task a start with no due date? */
export const startOnly = (m) => !!m && typeof m.base.start === "string" && m.base.due === null;

/** @param {PluginLineItem[]} lines @returns {Claim | null} The first top-level line that claims a role. */
export function claimOf(lines) {
  for (const line of lines) {
    if (parentOf(line) !== null) continue;
    const c = json(line.props?.[ROLE_KEY]);
    if (c && ROLES.includes(c.role) && Number.isInteger(c.projectId)) return { role: c.role, projectId: c.projectId, ...(typeof c.collectionGuid === "string" ? { collectionGuid: c.collectionGuid } : {}), rebuild: c.rebuild === true, line };
  }
  return null;
}

/** @param {PluginLineItem} line @param {Map<string, PluginLineItem>} byGuid The nearest ancestor that is a task line. */
export function taskAncestor(line, byGuid) {
  for (let p = line.parent_guid, n = byGuid.size; p && n-- > 0; ) {
    const up = byGuid.get(p);
    if (!up) return null;
    if (up.getTaskStatus() !== null) return up.guid;
    p = up.parent_guid;
  }
  return null;
}

/** The entry a top-level log line holds, else null. @param {PluginLineItem} l */
export const entryOf = (l) => (parentOf(l) === null ? json(l.props?.[ENTRY_KEY]) : null);

/**
 * Old lines still there although their copy claims the entry, as a crash in the rewrite leaves them (thymer-todo-9z8),
 * each as [the old line, the copy]. The copy names the line it was written from: two entries that are merely equal stay two.
 * @param {PluginLineItem[]} lines
 */
export function twins(lines) {
  const copies = new Map(lines.filter(entryOf).map((l) => [json(l.props?.[WAS_KEY]), l]));
  // The old line may have given up the entry already, a task with nothing that marks it (thymer-todo-mkt).
  return lines.flatMap(/** @returns {Array<[PluginLineItem, PluginLineItem]>} */ (l) => {
    const copy = copies.get(l.guid);
    return copy ? [[l, copy]] : [];
  });
}

/** @param {PluginLineItem[]} lines a log record's @param {LogKind} kind @returns {LogRow[]} */
export function logRows(lines, kind) {
  const ticked = (/** @type {PluginLineItem | undefined} */ l) => l?.getTaskStatus() === "done";
  const kids = groupBy(lines, (l) => l.parent_guid);
  const replaced = new Set(twins(lines).map(([l]) => l.guid));
  return lines.flatMap(/** @returns {LogRow[]} */ (l) => {
    const e = entryOf(l);
    if (!e || e.kind !== kind || replaced.has(l.guid)) return [];
    const pick = json(l.props?.[PICK_KEY]); // the panel's pick; an older build's entry was ticked instead
    if (kind !== "conflict") return [{ id: l.guid, entry: e.entry, picked: kind === "tombstone" ? pick === true || ticked(l) : null }];
    // A choice is found by its side (bj6.203); an entry written before the side marks reads by position.
    const choices = kids.get(l.guid) ?? [];
    const sided = choices.some((c) => c.props?.[CHOICE_KEY] !== undefined);
    const choice = (/** @type {"local" | "remote"} */ side) => (sided ? choices.find((c) => c.props?.[CHOICE_KEY] === side) : choices[side === "local" ? 0 : 1]);
    const local = choice("local");
    const remote = choice("remote");
    const picked = pick === "local" || pick === "remote" ? pick : ticked(local) && ticked(remote) ? "both" : ticked(local) ? "local" : ticked(remote) ? "remote" : null;
    // A choice line that was never written (a failed log) or was deleted leaves the entry incomplete (bj6.204).
    return [{ id: l.guid, entry: e.entry, picked, ...(local && remote ? {} : { incomplete: true }) }];
  });
}

/** An older build's log entries that are tasks, or have a task below them (thymer-todo-33l). @param {PluginLineItem[]} lines */
export function taskEntries(lines) {
  const kids = groupBy(lines, (l) => l.parent_guid);
  const task = (/** @type {PluginLineItem} */ l) => l.type === "task" || (kids.get(l.guid) ?? []).some(task);
  return lines.filter((l) => entryOf(l) && task(l));
}

// ---------------------------------------------------------------- writing segments

/** @param {string} text @returns {Seg} */
export const tx = (text) => ({ type: "text", text });
/** @param {Seg} s */
const isBlank = (s) => s.type === "text" && !/\S/.test(s.text);
/** @param {PluginLineItem} l A text line that holds nothing. */
export const isBlankLine = (l) => l.type === "text" && l.getTaskStatus() === null && /** @type {Seg[]} */ (l.segments).every(isBlank);
/** @param {Seg[]} segs */
const endsWithSpace = (segs) => segs.length === 0 || (segs[segs.length - 1]?.type === "text" && /\s$/.test(segs[segs.length - 1]?.text));

/** Drop the matching segments and the blank text before each, unless that blank still keeps two words apart (bj6.297). @param {Seg[]} segs @param {(s: Seg) => boolean} drop */
export function without(segs, drop) {
  const dead = new Set();
  segs.forEach((s, i) => {
    if (!drop(s)) return;
    dead.add(i);
    const before = segs[i - 1];
    const next = segs.slice(i + 1).find((n) => !drop(n));
    if (before && isBlank(before) && (!next || (next.type === "text" && /^\s/.test(next.text)))) dead.add(i - 1);
  });
  return segs.filter((_, i) => !dead.has(i));
}
/** @param {Seg[]} segs @param {string} name */
export const withTag = (segs, name) => [...segs, ...(endsWithSpace(segs) ? [] : [tx(" ")]), { type: "hashtag", text: `#${name}` }];

/** Replace the run of title segments by one text segment; later title text goes, blanks stay. @param {Seg[]} segs @param {string} title */
export function setTitle(segs, title) {
  const isTitle = (/** @type {Seg} */ s) => TITLE_TYPES.has(s.type);
  const a = segs.findIndex((s) => isTitle(s) && !isBlank(s)); // a blank between leading tags is no title (bj6.297)
  if (a < 0) return [tx(title + (segs[0] && !isBlank(segs[0]) ? " " : "")), ...segs];
  let b = a;
  while (b < segs.length && isTitle(/** @type {Seg} */ (segs[b]))) b++;
  const first = /** @type {Seg} */ (segs[a]);
  const last = /** @type {Seg} */ (segs[b - 1]);
  const lead = first.type === "text" ? (/^\s*/.exec(first.text)?.[0] ?? "") : "";
  const trail = last.type === "text" ? (/\s*$/.exec(last.text)?.[0] ?? "") : "";
  const rest = segs.slice(b).filter((s) => !isTitle(s) || isBlank(s));
  return [...segs.slice(0, a), tx(lead + title + trail), ...rest];
}

/** @param {Seg[]} segs @param {string[]} labels Labels are lower case; reserved tags of either side stay. */
export function setLabels(segs, labels) {
  const want = new Set(labels);
  let out = without(segs, (s) => s.type === "hashtag" && HASHTAG.test(tagName(s)) && !reservedKind(tagName(s)) && !foreign(tagName(s)) && !want.has(tagName(s))); // a tag that is no label stays (bj6.283)
  const have = new Set(out.filter((s) => s.type === "hashtag").map(tagName));
  for (const l of labels) if (!have.has(l)) out = withTag(out, l);
  return out;
}

/** @param {Sdk["DateTime"]} DT @param {string} s */
export function stamp(DT, s) {
  const m = DATE_ONLY.exec(s);
  if (m) return DT.dateOnly(Number(m[1]), Number(m[2]) - 1, Number(m[3])); // SDK months run 0-11 (bj6.15)
  const d = new Date(s);
  return DT.dateAndTime(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
}
/**
 * The first datetime segment with a date holds the dates: the due date, or the range from start to due. A start with
 * no due date is not on the line.
 * @param {Seg[]} segs @param {string | null} start @param {string | null} due @param {Sdk["DateTime"]} DT
 */
export function setDates(segs, start, due, DT) {
  const i = dateAt(segs, DT);
  const seg = due === null ? null : { type: "datetime", text: (start !== null ? stamp(DT, start).setRangeEnd(stamp(DT, due)) : stamp(DT, due)).value() };
  if (i >= 0) return seg ? [...segs.slice(0, i), seg, ...segs.slice(i + 1)] : without(segs, (s) => s === segs[i]);
  return seg ? [...segs, ...(endsWithSpace(segs) ? [] : [tx(" ")]), seg] : segs;
}

/** @param {Task} t @param {Sdk["DateTime"]} DT */
export const taskSegments = (t, DT) => setLabels(setDates([tx(t.title)], t.start, t.due, DT), t.labels);
/** @param {string} text */
export const noteSegments = (text) => (text === "" ? [] : [tx(text)]);
/** @param {string} d */
export const noteTexts = (d) => (d === "" ? [] : d.split("\n"));

// ---------------------------------------------------------------- writing a line

/** @param {Seg[]} s */
const asSegs = (s) => /** @type {PluginLineItemSegment[]} */ (/** @type {unknown} */ (s));
/** @param {PluginRecord} rec @param {PluginLineItem | null} parent @param {PluginLineItem | null} after @param {PluginLineItemType} type @param {Seg[]} segs @param {PluginLineItemProps | null} props */
export const createLine = (rec, parent, after, type, segs, props) => rec.createLineItem(parent, after, type, asSegs(segs), props);
/** Takes a lone date off the line where it is `start`, the 0.1.0 form of a start with no due date (thymer-todo-wy8).
 * The meta names the date first (`moving`), so a stop between reads the start from it.
 * @param {Sdk} sdk @param {string} op @param {PluginLineItem} line @param {string | null} start @returns {Promise<boolean>} true: the line holds no lone date now */
export async function undate(sdk, op, line, start) {
  const { task } = readLine(sdk, line, []);
  if (task.start !== null || task.due === null) return task.due === null;
  if (task.due !== start) return false;
  ok(op, [await line.setMetaProperty(META_KEY, JSON.stringify({ ...json(line.props?.[META_KEY]), moving: start }))]);
  ok(op, [await line.setSegments(/** @type {any} */ (setDates(/** @type {Seg[]} */ (line.segments), null, null, sdk.DateTime)))]);
  return true;
}
/** Drops a line's link. The start and the priority the line may not state stay in its meta, which then reads as no
 * link (thymer-todo-icx, thymer-todo-dar). @param {Sdk} sdk @param {string} op @param {PluginLineItem} line */
export async function unlink(sdk, op, line) {
  const stored = line.props?.[META_KEY];
  const read = readLine(sdk, line, []).task;
  const m = readMeta(stored);
  const { start, priority } = /** @type {Task} */ (untitled({ ...read, title: "x" }, m, stored));
  if (m?.v === 1 && startOnly(m) && read.start === null && read.due === start) await undate(sdk, op, line, start);
  const kept = { ...(start === null ? {} : { start }), ...(priority === undefined ? {} : { priority }) };
  ok(op, [await line.setMetaProperty(META_KEY, Object.keys(kept).length ? JSON.stringify({ v: META_VERSION, ...kept }) : null)]);
}

// ---------------------------------------------------------------- role claims

/** @param {Scanned[]} all @param {Pair} pair @param {Role} role Claims for this pair's project and collection, lowest GUID first. A claim that names no collection (an older build's) counts only in the pair's. */
export const claims = (all, pair, role) => all.filter((s) => s.claim?.role === role && s.claim.projectId === pair.projectId && (s.claim.collectionGuid ?? (s.inPair ? pair.collectionGuid : undefined)) === pair.collectionGuid).sort((a, b) => cmp(a.rec.guid, b.rec.guid));
/** The JSON of a role line's claim. The target Activate creates carries `rebuild` until a clean run (bj6.99). @param {Role} role @param {Pair} pair @param {boolean} rebuild */
export const claimJson = (role, pair, rebuild) => JSON.stringify({ role, projectId: pair.projectId, collectionGuid: pair.collectionGuid, ...(rebuild ? { rebuild } : {}) });
/** A log record holds no task, whoever claims it. @param {Claim | null} claim */
export const taskRole = (claim) => !claim || claim.role === "target";
/** The one scope rule: a record of the pair's collection that is no log record. @param {Scanned} s */
export const inScope = (s) => s.inPair && taskRole(s.claim);
