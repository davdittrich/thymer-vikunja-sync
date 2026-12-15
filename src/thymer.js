// @ts-check
// The Thymer task store (design file 10): the only access to Thymer task data. The one other
// Thymer read is plugin.js listing the collections for its settings panel.
//
// Recorded Thymer 1.0.20 facts it honours (design, Milestone 0):
//  - line meta is read through `props` of a freshly fetched line only, so no line object
//    outlives one port call;
//  - records take no meta, so a role and the lease live on a reserved line of the record;
//  - the role records live in a hidden data collection (custom.vikunjaSyncData), and a claim
//    names the pair's collection;
//  - `delete()` of a line with children returns false, so children move up first and a
//    line with children never gets `delete()`;
//  - a record has `guid`, not `getGuid()`; there is no `getChildren`, children come from
//    `getLineItems(false)` and `parent_guid`, or for one line from `getTreeContext()` (fresh, live 2026-12-13).

import { DATE_ONLY, FORGETTING, FORGOTTEN, HASHTAG, META_VERSION, PLUGIN_ID, RESERVED_KINDS, groupBy, normalize, same, sameTask } from "./engine.js";

/**
 * @typedef {import("./engine.js").Task} Task
 * @typedef {import("./engine.js").Pair} Pair
 * @typedef {import("./engine.js").Meta} Meta
 * @typedef {import("./engine.js").LocalTask} LocalTask
 * @typedef {import("./engine.js").ReservedKind} ReservedKind
 * @typedef {import("./engine.js").TaskStore} TaskStore
 * @typedef {TaskStore & { titles(guids: string[]): Promise<Map<string, string>> }} ThymerStore The port plus the line
 *   titles the settings panel shows (thymer-todo-qotu).
 * @typedef {import("./engine.js").StoreError} StoreError
 * @typedef {import("./engine.js").LogKind} LogKind
 * @typedef {import("./engine.js").Roles} Roles
 * @typedef {import("./engine.js").LogRow} LogRow
 * @typedef {"target" | "conflicts" | "tombstones"} Role
 * @typedef {{ data: DataAPI, DateTime: typeof DateTime }} Sdk
 * @typedef {{ role: Role, projectId: number, collectionGuid?: string, rebuild: boolean, line: PluginLineItem }} Claim
 * @typedef {{ rec: PluginRecord, lines: PluginLineItem[], claim: Claim | null, inPair: boolean }} Scanned
 * @typedef {{ type: string, text: any }} Seg
 */

const META_KEY = PLUGIN_ID;
const ROLE_KEY = `${META_KEY}.role`;
const LEASE_KEY = `${META_KEY}.lease`;
const ENTRY_KEY = `${META_KEY}.entry`;
/** The Vikunja server (config.baseUrl) the pair's links belong to, on the target claim line beside the lease (bj6.196). */
const SERVER_KEY = `${META_KEY}.server`;
/** The side ("local" or "remote") of a conflict choice line, so a reorder keeps its meaning (bj6.203). */
const CHOICE_KEY = `${META_KEY}.choice`;
/** The settings panel's pick on a log entry line: "local", "remote", or true to restore. */
const PICK_KEY = `${META_KEY}.pick`;
/** The title a note was named after, on its task line, for the time the base holds none (thymer-todo-548). */
const NAMED_KEY = `${META_KEY}.named`;
/** The record an older build's claim line was moved out of, until that record is trashed or kept (thymer-todo-6ur). */
const FROM_KEY = `${META_KEY}.from`;
/** On the target claim line: when `migrate` last moved task lines into notes of their own (thymer-todo-d9e). */
const MIGRATED_KEY = `${META_KEY}.migrated`;
/** The field stamp on a main task's line: the record and what its fields held after the last write. */
const FIELDS_KEY = `${META_KEY}.fields`;
/** A file line's stamp: the Vikunja attachment it holds. */
const ATTACHMENT_KEY = `${META_KEY}.attachment`;
/** A task line's known attachments ({ vid, ids }), the store's own: no link write rebuilds it. */
const KNOWN_KEY = `${META_KEY}.attachments`;
/** The guid of the old log line a rewritten entry was written from (thymer-todo-9z8). */
const WAS_KEY = `${META_KEY}.was`;
/** The config custom field that marks a collection as the plugin's data. */
const DATA_KEY = "vikunjaSyncData";
const ROLES = /** @type {const} */ (["target", "conflicts", "tombstones"]);
const TITLE_TYPES = new Set(["text", "bold", "italic", "code", "link", "linkobj", "ref"]);

/** @param {string} op @param {string} message @returns {StoreError} */
const storeError = (op, message) => ({ class: "store", op, message });
/** A null or false setter result is a failed write. @param {string} op @param {unknown[]} results */
function ok(op, results) {
  if (results.some((r) => r === null || r === false)) throw storeError(op, "the Thymer SDK refused a write");
}
/** Port methods reject only with a StoreError.
 * @template {any[]} A, R
 * @param {string} op @param {(...a: A) => Promise<R>} fn @returns {(...a: A) => Promise<R>} */
const guarded = (op, fn) => async (...a) => {
  try {
    return await fn(...a);
  } catch (e) {
    throw typeof e === "object" && e !== null && /** @type {any} */ (e).class === "store" ? e : storeError(op, e instanceof Error ? e.message : String(e));
  }
};
/** @param {string} a @param {string} b */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** A logged value as text. @param {unknown} v */
export const shown = (v) => (typeof v === "string" ? v : JSON.stringify(v));
/** @param {unknown} v @returns {any} */
function json(v) {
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
const plain = (l) => l.segments.map(segText).join("");
/** @param {PluginLineItem} l @param {Set<string | null>} parents A plain leaf note line: no task status, a text line, no children. */
const isNote = (l, parents) => l.type === "text" && l.getTaskStatus() === null && !parents.has(l.guid);
/** The lines with a child other than a leaf file line: a note with only files below it is still a note, and its files
 * are its task's (thymer-todo-592). @param {PluginLineItem[]} lines */
const parentSet = (lines) => {
  const any = new Set(lines.map((l) => l.parent_guid));
  return new Set(lines.filter((l) => l.type !== "file" || any.has(l.guid)).map((l) => l.parent_guid));
};
/** @param {Seg} s */
const tagName = (s) => String(s.text).replace(/^#/, "").toLowerCase();
/** @param {string} name @returns {ReservedKind | null} */
const reservedKind = (name) => RESERVED_KINDS.find((k) => name === `vikunja-${k}`) ?? null;
/** Vikunja's reserved labels: state of the other side, never a label here, and a relabel keeps them (bj6.36). @param {string} name */
const foreign = (name) => RESERVED_KINDS.some((k) => name.toLowerCase() === `thymer-${k}`);

const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
/**
 * A date stays a date; a time is read as local time and becomes a UTC date-time (`normalize` owns the 12:00 UTC rule).
 * Wall-clock parts cannot name the second pass of the hour repeated when daylight saving time ends, and Date takes the
 * first: where the link's instant `base` shows these parts, it is that instant (thymer-todo-2hs).
 * @param {DateTime} dt @param {string | null} [base] @returns {string | null}
 */
function dateOf(dt, base) {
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
function readLine(sdk, line, notes, base = readMeta(line.props?.[META_KEY])?.base) {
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
const parentOf = (l) => (l.parent_guid === l.getRecord().guid ? null : l.parent_guid);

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
function untitled(task, meta, stored) {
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
const startOnly = (m) => !!m && typeof m.base.start === "string" && m.base.due === null;

/** @param {PluginLineItem[]} lines @returns {Claim | null} The first top-level line that claims a role. */
function claimOf(lines) {
  for (const line of lines) {
    if (parentOf(line) !== null) continue;
    const c = json(line.props?.[ROLE_KEY]);
    if (c && ROLES.includes(c.role) && Number.isInteger(c.projectId)) return { role: c.role, projectId: c.projectId, ...(typeof c.collectionGuid === "string" ? { collectionGuid: c.collectionGuid } : {}), rebuild: c.rebuild === true, line };
  }
  return null;
}

/** @param {PluginLineItem} line @param {Map<string, PluginLineItem>} byGuid The nearest ancestor that is a task line. */
function taskAncestor(line, byGuid) {
  for (let p = line.parent_guid, n = byGuid.size; p && n-- > 0; ) {
    const up = byGuid.get(p);
    if (!up) return null;
    if (up.getTaskStatus() !== null) return up.guid;
    p = up.parent_guid;
  }
  return null;
}

/** The entry a top-level log line holds, else null. @param {PluginLineItem} l */
const entryOf = (l) => (parentOf(l) === null ? json(l.props?.[ENTRY_KEY]) : null);

/**
 * Old lines still there although their copy claims the entry, as a crash in the rewrite leaves them (thymer-todo-9z8),
 * each as [the old line, the copy]. The copy names the line it was written from: two entries that are merely equal stay two.
 * @param {PluginLineItem[]} lines
 */
function twins(lines) {
  const copies = new Map(lines.filter(entryOf).map((l) => [json(l.props?.[WAS_KEY]), l]));
  // The old line may have given up the entry already, a task with nothing that marks it (thymer-todo-mkt).
  return lines.flatMap(/** @returns {Array<[PluginLineItem, PluginLineItem]>} */ (l) => {
    const copy = copies.get(l.guid);
    return copy ? [[l, copy]] : [];
  });
}

/** @param {PluginLineItem[]} lines a log record's @param {LogKind} kind @returns {LogRow[]} */
function logRows(lines, kind) {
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
function taskEntries(lines) {
  const kids = groupBy(lines, (l) => l.parent_guid);
  const task = (/** @type {PluginLineItem} */ l) => l.type === "task" || (kids.get(l.guid) ?? []).some(task);
  return lines.filter((l) => entryOf(l) && task(l));
}

// ---------------------------------------------------------------- attachments

/** A line's known attachments as stored. @param {PluginLineItem} line @returns {{ known?: { vid: number, ids: number[], at?: number } }} */
function knownOn(line) {
  const k = json(line.props?.[KNOWN_KEY]);
  return Number.isInteger(k?.vid) && Array.isArray(k.ids) ? { known: { vid: k.vid, ids: k.ids.filter(Number.isInteger), ...(typeof k.at === "number" ? { at: k.at } : {}) } } : {};
}

/** A file line's stamp: the attachment and the blob it was made from. @param {PluginLineItem} line @returns {{ id: number, blob: string } | null} */
function stampOf(line) {
  const s = json(line.props?.[ATTACHMENT_KEY]);
  return Number.isInteger(s?.id) && typeof s.blob === "string" ? s : null;
}

/** A "file" line as the engine judges it. A stamp of another blob is none: the file was replaced since (thymer-todo-ce9);
 * `was` names the attachment it replaced (thymer-todo-5w8). Without a blob the line keeps its stamp, so it is never read
 * as deleted. @param {PluginLineItem} line */
async function fileOf(line) {
  const blob = await line.getBlob().catch(() => null);
  const s = stampOf(line);
  const id = s && (!blob || s.blob === blob.guid) ? s.id : null;
  return { guid: line.guid, name: blob?.fileName ?? null, size: blob?.fileSize ?? 0, id, blob: blob?.guid ?? null, ...(s && id === null ? { was: s.id } : {}) };
}

// ---------------------------------------------------------------- writing segments

/** @param {string} text @returns {Seg} */
const tx = (text) => ({ type: "text", text });
/** @param {Seg} s */
const isBlank = (s) => s.type === "text" && !/\S/.test(s.text);
/** @param {PluginLineItem} l A text line that holds nothing. */
const isBlankLine = (l) => l.type === "text" && l.getTaskStatus() === null && /** @type {Seg[]} */ (l.segments).every(isBlank);
/** @param {Seg[]} segs */
const endsWithSpace = (segs) => segs.length === 0 || (segs[segs.length - 1]?.type === "text" && /\s$/.test(segs[segs.length - 1]?.text));

/** Drop the matching segments and the blank text before each, unless that blank still keeps two words apart (bj6.297). @param {Seg[]} segs @param {(s: Seg) => boolean} drop */
function without(segs, drop) {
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
const withTag = (segs, name) => [...segs, ...(endsWithSpace(segs) ? [] : [tx(" ")]), { type: "hashtag", text: `#${name}` }];

/** Replace the run of title segments by one text segment; later title text goes, blanks stay. @param {Seg[]} segs @param {string} title */
function setTitle(segs, title) {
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
function setLabels(segs, labels) {
  const want = new Set(labels);
  let out = without(segs, (s) => s.type === "hashtag" && HASHTAG.test(tagName(s)) && !reservedKind(tagName(s)) && !foreign(tagName(s)) && !want.has(tagName(s))); // a tag that is no label stays (bj6.283)
  const have = new Set(out.filter((s) => s.type === "hashtag").map(tagName));
  for (const l of labels) if (!have.has(l)) out = withTag(out, l);
  return out;
}

/** @param {Sdk["DateTime"]} DT @param {string} s */
function stamp(DT, s) {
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
function setDates(segs, start, due, DT) {
  const i = dateAt(segs, DT);
  const seg = due === null ? null : { type: "datetime", text: (start !== null ? stamp(DT, start).setRangeEnd(stamp(DT, due)) : stamp(DT, due)).value() };
  if (i >= 0) return seg ? [...segs.slice(0, i), seg, ...segs.slice(i + 1)] : without(segs, (s) => s === segs[i]);
  return seg ? [...segs, ...(endsWithSpace(segs) ? [] : [tx(" ")]), seg] : segs;
}

/** @param {Task} t @param {Sdk["DateTime"]} DT */
const taskSegments = (t, DT) => setLabels(setDates([tx(t.title)], t.start, t.due, DT), t.labels);
/** @param {string} text */
const noteSegments = (text) => (text === "" ? [] : [tx(text)]);
/** @param {string} d */
const noteTexts = (d) => (d === "" ? [] : d.split("\n"));

// ---------------------------------------------------------------- record fields (table, board and calendar views)

// A note's main task, its first top-level task line, is mirrored into record fields. The line meta `fields` is the
// stamp: what the line read as, after the plugin last wrote the fields. A field counts as edited by the user only
// while the stamp names this record and the field differs from it; then it wins over a line that still equals the stamp.
// The priority has no place on the line, so its field wins whenever it differs from the stamp (`combine`). The
// assignees' field only shows the link's value: an edit in it is overwritten.

const FIELD_KEYS = /** @type {const} */ (["status", "due", "start", "labels", "priority", "assignees"]);
/** The fields whose value no line states. */
const LINELESS = new Set(["priority", "assignees"]);
/** The plugin's field per key; fields are read and written by id, never by label. */
const FIELD_ID = { status: "vs_status", due: "vs_due", start: "vs_start", labels: "vs_labels", priority: "vs_priority", assignees: "vs_assignees" };
/** The field ids added after the first release: an older build's collection gets them once, at load. */
const NEWER_IDS = [FIELD_ID.priority, FIELD_ID.assignees];
/** The collection's custom key that says it has had the newer fields, so one the user deletes stays deleted. */
const NEWER_KEY = "vikunjaSyncFields";
/** The record's side of the stamp: the guid of the main task the fields hold (thymer-todo-bcc). */
const LINE_FIELD = "vs_line";
/** @param {PluginRecord} rec */
const lineToken = (rec) => rec.getAllProperties().find((p) => p.guid === LINE_FIELD);
/** @param {string} id @param {string} label @param {string} color */
const choice = (id, label, color) => ({ id, label, icon: "", color, active: true });
/** @param {string} id @param {string} label @param {string} type @param {object} [over] */
const field = (id, label, type, over = {}) => ({ id, label, type, icon: "ti-refresh", many: false, read_only: false, active: true, ...over });
const FIELDS_ADDED = [
  field(FIELD_ID.status, "Vikunja status", "choice", { choices: [choice("open", "Open", "0"), choice("done", "Done", "1")] }),
  field(FIELD_ID.due, "Vikunja due", "datetime"),
  field(FIELD_ID.start, "Vikunja start", "datetime"),
  field(FIELD_ID.labels, "Vikunja labels", "hashtag", { many: true }),
  field(FIELD_ID.priority, "Vikunja priority", "choice", { choices: ["None", "Low", "Medium", "High", "Urgent", "Do now"].map((label, i) => choice(String(i), label, String(i))) }),
  field(FIELD_ID.assignees, "Vikunja assignees", "text"),
  field(LINE_FIELD, "Vikunja line", "text"), // in no view: the line the other four hold the values of
];
/** @param {string} id @param {string} label @param {string} type @param {string | null} group @param {string} icon */
const view = (id, label, type, group, icon) => ({ id, label, description: "", type, icon, shown: true, read_only: false, field_ids: ["title", ...Object.values(FIELD_ID)], sort_field_id: null, sort_dir: "asc", group_by_field_id: group });
// The calendar's date field: the SDK's view schema has no key of its own for it, so group_by_field_id is an
// unverified SDK call (thymer-todo-go4).
const VIEWS_ADDED = [view("vs_table", "Table", "table", null, "ti-table"), view("vs_board", "Board", "board", FIELD_ID.status, "ti-layout-kanban"), view("vs_calendar", "Calendar", "calendar", FIELD_ID.due, "ti-calendar")];

/** The configuration with the plugin's fields and views added by id, null when it has them all; the user's own are
 * never touched. `upgrade`: only the newer fields, and no view the user deleted comes back. @param {any} conf @param {boolean} upgrade */
function completed(conf, upgrade) {
  const has = (/** @type {any[] | undefined} */ xs, /** @type {string} */ id) => !!xs?.some((x) => x.id === id);
  const fields = FIELDS_ADDED.filter((f) => (!upgrade || NEWER_IDS.includes(f.id)) && !has(conf.fields, f.id));
  const all = [...(conf.fields ?? []), ...fields];
  let changed = fields.length > 0;
  const views = (conf.views ?? []).map((/** @type {any} */ v) => {
    const more = has(VIEWS_ADDED, v.id) ? NEWER_IDS.filter((id) => has(all, id) && !v.field_ids?.includes(id)) : [];
    if (!more.length) return v;
    changed = true;
    return { ...v, field_ids: [...(v.field_ids ?? []), ...more] };
  });
  const added = upgrade ? [] : VIEWS_ADDED.filter((v) => !has(conf.views, v.id));
  if (!changed && !added.length && conf.custom?.[NEWER_KEY] === 2) return null;
  return { ...conf, fields: all, views: [...views, ...added], custom: { ...conf.custom, [NEWER_KEY]: 2 } };
}

/** A task's values as the fields hold them. @param {Task} t */
const asFields = (t) => ({ status: t.done ? "done" : "open", due: t.due, start: t.start, labels: t.labels, priority: t.priority === undefined ? undefined : String(t.priority), assignees: t.assignees });

/** The field's priority; undefined where it holds none or a choice the plugin does not know, which is no edit. @param {unknown} v */
const priorityOf = (v) => (typeof v === "string" && /^[0-5]$/.test(v) ? Number(v) : undefined);

/** A status choice the user added: it is no edit, stands in the stamp as open, and stays while the line is open (thymer-todo-b38). @param {unknown} status */
const userStatus = (status) => typeof status === "string" && status !== "open" && status !== "done";

/** @param {PluginRecord} rec @param {Sdk["DateTime"]} DT @param {Task} [base] the main line's link: its instants name the repeated hour (thymer-todo-2hs)
 * @returns {Record<string, any>} the plugin's fields by key; a field the record lacks has no entry */
function readFields(rec, DT, base) {
  const props = new Map(rec.getAllProperties().map((p) => [p.guid, p]));
  /** @type {Record<string, any>} */ const out = {};
  for (const k of FIELD_KEYS) {
    const p = props.get(FIELD_ID[k]);
    if (!p) continue;
    if (k === "status" || k === "priority") out[k] = p.choice();
    else if (k === "assignees") out[k] = p.text() ?? "";
    else if (k === "labels") out[k] = normalize({ labels: p.texts().map((x) => x.replace(/^#/, "")) }).labels;
    else {
      const dt = p.datetime();
      out[k] = dt ? normalize({ due: dateOf(dt, base?.[/** @type {"due" | "start"} */ (k)]) }).due : null;
    }
  }
  return out;
}

/** Write one field; the record has it. @param {PluginRecord} rec @param {typeof FIELD_KEYS[number]} k @param {any} v @param {Sdk["DateTime"]} DT */
function writeField(rec, k, v, DT) {
  const p = /** @type {PluginProperty} */ (rec.getAllProperties().find((x) => x.guid === FIELD_ID[k]));
  if (k === "due" || k === "start") p.set(v === null ? null : stamp(DT, v).value());
  else p.set(v); // a choice by its id: the user may rename its label (thymer-todo-2ub)
}

/** The line's stamp, when it names this record. @param {PluginLineItem} line @param {PluginRecord} rec @returns {Record<string, any> | null} */
const stampOn = (line, rec) => {
  const m = json(line.props?.[FIELDS_KEY]);
  return m?.rec === rec.guid ? m : null;
};
/** The stamp that counts: the fields still hold this line's values, so the record's token names it. A line that left and came back reads as unmirrored. A record without the token field (the user removed it) counts. @param {PluginLineItem} line @param {PluginRecord} rec */
const markOf = (line, rec) => {
  const token = lineToken(rec);
  return !token || token.text() === line.guid ? stampOn(line, rec) : null;
};

/** @param {PluginLineItem[]} lines @returns {PluginLineItem | undefined} a record's main task */
const mainOf = (lines) => lines.find((l) => parentOf(l) === null && l.getTaskStatus() !== null);

/** Whether the record's fields hold this line's values or nobody's. @param {PluginLineItem} line @param {PluginRecord} rec */
const ownFields = (line, rec) => {
  const held = lineToken(rec)?.text();
  return !held || held === line.guid;
};

/**
 * The line's task with each field the user edited since the stamp, where the line did not change. A priority the stamp
 * does not hold counts as set by the user when the fields are the line's own (`own`).
 * @param {Task} task @param {Record<string, any>} fields @param {Record<string, any> | null} mark @param {boolean} own @returns {Task}
 */
function combine(task, fields, mark, own) {
  const line = /** @type {Record<string, any>} */ (asFields(task));
  // a field still holding what a refused write left is no edit (thymer-todo-2wn)
  const stale = (/** @type {string} */ k) => !!mark?.pending && k in mark.pending && same(fields[k], mark.pending[k]);
  const edited = !mark ? [] : FIELD_KEYS.filter((k) => !LINELESS.has(k) && k in fields && k in mark && !(k === "status" && userStatus(fields[k])) && !stale(k) && !same(fields[k], mark[k]) && same(line[k], mark[k]));
  const { status, ...won } = Object.fromEntries(edited.map((k) => [k, fields[k]]));
  const priority = priorityOf(fields.priority);
  const set = priority !== undefined && !stale("priority") && (mark && "priority" in mark ? !same(fields.priority, mark.priority) : own);
  return { ...task, ...won, ...(status === undefined ? {} : { done: status === "done" }), ...(set ? { priority } : {}) };
}

/**
 * The one read of a main task, for `list` and `update`. Its assignees are what the field shows, where the link states
 * them: an edit there then differs from Vikunja's, and the engine writes Vikunja's over it (thymer-todo-6sa).
 * @param {Task} task @param {PluginLineItem} line @param {PluginRecord} rec @param {Sdk["DateTime"]} DT
 * @param {Task | null | undefined} [base] the line's link, when the caller read it already
 */
const combined = (task, line, rec, DT, base = readMeta(line.props?.[META_KEY])?.base) => {
  const fields = readFields(rec, DT, base ?? undefined);
  const own = ownFields(line, rec);
  const t = combine(task, fields, markOf(line, rec), own);
  return own && task.assignees !== undefined && typeof fields.assignees === "string" ? { ...t, assignees: normalize({ assignees: fields.assignees }).assignees } : t;
};

// ---------------------------------------------------------------- records

/** @param {DataAPI} data @param {Pair} pair */
async function collectionOf(data, pair) {
  const col = (await data.getAllCollections()).find((c) => c.getGuid() === pair.collectionGuid);
  if (!col) throw storeError("scan", `collection ${pair.collectionGuid} not found`);
  return col;
}
/** The pair collection that holds the record (a record panel may have no active collection), else undefined. @param {DataAPI} data @param {string[]} guids @param {string | undefined} recGuid @returns {Promise<string | undefined>} */
export async function recordCollection(data, guids, recGuid) {
  if (!recGuid) return undefined;
  for (const c of await data.getAllCollections()) if (guids.includes(c.getGuid()) && (await c.getAllRecords()).some((r) => r.guid === recGuid)) return c.getGuid();
  return undefined;
}
/** Every line of every record of every collection, read live (the one owner of the workspace scan). @param {DataAPI} data @returns {AsyncGenerator<PluginLineItem>} */
async function* workspaceLines(data) {
  for (const c of await data.getAllCollections()) {
    for (const r of await c.getAllRecords()) yield* await r.getLineItems(false);
  }
}
/**
 * data.getLineItem misses a line that an undo restored while its record still lists it (live run, bj6.16),
 * so a miss falls back to the records. Rare: the scan runs only for a line that may be gone.
 * @param {DataAPI} data @param {string} guid @returns {Promise<PluginLineItem | null>}
 */
async function lineOf(data, guid) {
  return (await data.getLineItem(guid)) ?? rescan(data, guid);
}
/** The line found in the records, for a guid that data.getLineItem missed. @param {DataAPI} data @param {string} guid @returns {Promise<PluginLineItem | null>} */
async function rescan(data, guid) {
  for await (const l of workspaceLines(data)) if (l.guid === guid) return l;
  return null;
}
/** @param {PluginCollectionAPI} c The plugin's own collection, never a pair's (for `plugin.js` too). */
export const isDataCollection = (c) => c.getConfiguration()?.custom?.[DATA_KEY] === true;
/** @param {PluginCollectionAPI} c A data collection by what it holds: a role claim that names another collection. */
async function holdsClaim(c) {
  for (const rec of await c.getAllRecords()) {
    if (!rec.getName().startsWith("Vikunja sync: ")) continue; // the names the role records are made with
    const of = claimOf(await rec.getLineItems(false))?.collectionGuid;
    if (of !== undefined && of !== c.getGuid()) return true;
  }
  return false;
}
/** @param {DataAPI} data The data collections, lowest GUID first: two devices can each have made one. Where none is marked,
 * one that synced before its marker is known by its records, so no second one is made (thymer-todo-ctv). */
async function dataCollections(data) {
  const all = await data.getAllCollections();
  let found = all.filter(isDataCollection);
  if (!found.length) for (const c of all) if (await holdsClaim(c)) found.push(c);
  return found.sort((a, b) => cmp(a.getGuid(), b.getGuid()));
}
/** The data collection, made on first use: hidden from the sidebar and the command palette. @param {DataAPI} data @param {string} op */
async function dataCollection(data, op) {
  const [found] = await dataCollections(data);
  if (found) return found;
  const made = await data.createCollection();
  if (!made) throw storeError(op, "the data collection was not created");
  const conf = made.getConfiguration();
  ok(op, [await made.saveConfiguration({ ...conf, name: "Vikunja Sync data", sidebar_display_mode: { mode: "hidden_completely" }, show_sidebar_items: false, show_cmdpal_items: false, custom: { ...conf.custom, [DATA_KEY]: true } })]);
  const [again] = await dataCollections(data); // the object made before the save keeps its old configuration
  if (!again) throw storeError(op, "the data collection was not found again");
  return again;
}
/** Every record of the pair's collection and of the data collections with its fresh line items. @param {DataAPI} data @param {Pair} pair @returns {Promise<Scanned[]>} */
async function scan(data, pair) {
  const cols = [await collectionOf(data, pair), ...(await dataCollections(data))];
  const recs = await Promise.all(cols.map(async (c, i) => (await c.getAllRecords()).map((rec) => ({ rec, inPair: i === 0 }))));
  return Promise.all(recs.flat().map(async ({ rec, inPair }) => {
    const lines = await rec.getLineItems(false);
    return { rec, lines, claim: claimOf(lines), inPair };
  }));
}
/** @param {Scanned[]} all @param {Pair} pair @param {Role} role Claims for this pair's project and collection, lowest GUID first. A claim that names no collection (an older build's) counts only in the pair's. */
const claims = (all, pair, role) => all.filter((s) => s.claim?.role === role && s.claim.projectId === pair.projectId && (s.claim.collectionGuid ?? (s.inPair ? pair.collectionGuid : undefined)) === pair.collectionGuid).sort((a, b) => cmp(a.rec.guid, b.rec.guid));
/** The server stored on a target claim line, null when none (bj6.196). @param {Claim | null | undefined} claim @returns {string | null} */
const serverOn = (claim) => {
  const url = json(claim?.line.props?.[SERVER_KEY]);
  return typeof url === "string" ? url : null;
};
/** @param {Scanned[]} all @param {Pair} pair @returns {Roles} */
const rolesOf = (all, pair) => {
  const target = claims(all, pair, "target");
  // Two devices can each have made a state record, and the winner may be the new, empty one. What the other knows
  // still holds: the latest migration (thymer-todo-a8z), and that there is nothing to rebuild (thymer-todo-4s5).
  const stamps = target.map((s) => json(s.claim?.line.props?.[MIGRATED_KEY])).filter((m) => typeof m === "number");
  const migrated = stamps.length ? Math.max(...stamps) : undefined;
  return {
    target: target.map((s) => s.rec.guid), conflicts: claims(all, pair, "conflicts").map((s) => s.rec.guid), tombstones: claims(all, pair, "tombstones").map((s) => s.rec.guid), rebuild: target.length > 0 && target.every((s) => s.claim?.rebuild === true), server: serverOn(target[0]?.claim),
    // an older build's claim (`claims` counts one only in the pair's own collection): `migrate` is still to run
    ...(ROLES.some((role) => claims(all, pair, role).some((s) => s.claim?.collectionGuid === undefined)) ? { older: true } : {}),
    ...(migrated === undefined ? {} : { migrated }),
  };
};
/** The JSON of a role line's claim. The target Activate creates carries `rebuild` until a clean run (bj6.99). @param {Role} role @param {Pair} pair @param {boolean} rebuild */
const claimJson = (role, pair, rebuild) => JSON.stringify({ role, projectId: pair.projectId, collectionGuid: pair.collectionGuid, ...(rebuild ? { rebuild } : {}) });
/** A log record holds no task, whoever claims it. @param {Claim | null} claim */
const taskRole = (claim) => !claim || claim.role === "target";
/** The one scope rule: a record of the pair's collection that is no log record. @param {Scanned} s */
const inScope = (s) => s.inPair && taskRole(s.claim);
/** @param {Seg[]} s */
const asSegs = (s) => /** @type {PluginLineItemSegment[]} */ (/** @type {unknown} */ (s));

// ---------------------------------------------------------------- the store

/** @param {Sdk} sdk @returns {ThymerStore} */
export function createTaskStore(sdk) {
  const data = sdk.data;
  const collection = (/** @type {Pair} */ pair) => collectionOf(data, pair);
  /** The records the scans saw claimed by a log role: no task write goes there (bj6.280, bj6.282). @type {Set<string>} */
  const logs = new Set();
  /** @param {Pair} pair */
  const scanPair = async (pair) => {
    const all = await scan(data, pair);
    for (const s of all) {
      if (inScope(s)) logs.delete(s.rec.guid);
      else logs.add(s.rec.guid);
    }
    return all;
  };
  /** @param {PluginRecord} rec @param {PluginLineItem | null} parent @param {PluginLineItem | null} after @param {PluginLineItemType} type @param {Seg[]} segs @param {PluginLineItemProps | null} props */
  const createLine = (rec, parent, after, type, segs, props) => rec.createLineItem(parent, after, type, asSegs(segs), props);
  /** The title a line stands for (`untitled`); null for a blank line with no link. @param {PluginLineItem} line */
  const titleOf = (line) => untitled(readLine(sdk, line, []).task, readMeta(line.props?.[META_KEY]), line.props?.[META_KEY])?.title ?? null;
  /** @param {string} op @param {PluginCollectionAPI} col @param {string} name */
  function newRecord(op, col, name) {
    const guid = col.createRecord(name);
    const rec = guid ? data.getRecord(guid) : null;
    if (!rec) throw storeError(op, `the record "${name}" was not created`);
    return rec;
  }
  /**
   * A record that holds nothing: blank lines only, no role, nothing that links to it and no field value of the user's.
   * The title, what Thymer writes itself and the plugin's own five fields are not the user's. @param {PluginRecord} rec
   */
  async function isSpare(rec) {
    const lines = await rec.getLineItems(false);
    if (claimOf(lines) || !lines.every(isBlankLine) || (await rec.getBackReferenceRecords()).length) return false;
    const fields = new Set((await data.getAllCollections()).flatMap((c) => c.getConfiguration()?.fields ?? [])
      .filter((f) => !f.read_only && f.id !== "title" && !FIELDS_ADDED.some((x) => x.id === f.id)).map((f) => f.id));
    return !rec.getAllProperties().some((p) => fields.has(p.guid) && p.count() > 0);
  }
  /** What a task leaves behind goes to the trash when it holds nothing. @param {PluginRecord} rec @returns {Promise<boolean>} true: the record stays */
  async function trashIfEmpty(rec) {
    if (!(await isSpare(rec))) return true;
    rec.trash();
    return false;
  }
  /**
   * Move a line, its meta and the lines below it into a record of its own. A spare record of that name is used first:
   * a crash between an earlier create and its move left one (thymer-todo-tgp). A failed move leaves no new record.
   * @param {PluginLineItem} line @param {PluginCollectionAPI} col @param {string} name
   */
  async function moveOut(line, col, name) {
    /** @type {PluginRecord | undefined} */ let spare;
    for (const r of await col.getAllRecords()) {
      if (r.getName() !== name || !(await isSpare(r))) continue;
      spare = r;
      break;
    }
    const rec = spare ?? newRecord("migrate", col, name);
    try {
      ok("migrate", [await line.move(rec, null)]);
    } catch (e) {
      if (!spare) await trashIfEmpty(rec); // a line that did arrive stays
      throw e;
    }
  }
  /**
   * Write a log line and the lines below it again as text lines, after it (thymer-todo-33l: a line's type cannot be
   * changed). `flip` runs when the copy is whole; the old lines are the caller's to delete, after it (thymer-todo-65i).
   * @param {PluginRecord} rec @param {Map<string | null, PluginLineItem[]>} kids @param {PluginLineItem} line
   * @param {PluginLineItem | null} parent @param {PluginLineItem | null} after @param {PluginLineItemProps | null} props
   * @param {(copy: PluginLineItem) => Promise<void>} [flip] @returns {Promise<PluginLineItem>}
   */
  async function asText(rec, kids, line, parent, after, props, flip) {
    const made = await createLine(rec, parent, after, "text", /** @type {Seg[]} */ (line.segments), props);
    ok("migrate", [made]);
    const copy = /** @type {PluginLineItem} */ (made);
    /** @type {PluginLineItem | null} */ let prev = null;
    for (const k of kids.get(line.guid) ?? []) prev = await asText(rec, kids, k, copy, prev, k.props);
    await flip?.(copy);
    return copy;
  }
  /** Add the plugin's fields and views to the pair's collection. The configuration is read just before the save. @param {string} op @param {Pair} pair @param {boolean} [upgrade] */
  async function addViews(op, pair, upgrade = false) {
    const col = await collection(pair);
    const next = completed(/** @type {any} */ (col.getConfiguration()), upgrade);
    if (next) ok(op, [await col.saveConfiguration(next)]);
  }
  /**
   * Mirroring is best effort: the fields are a view of the line, and no link write or task write may fail for them.
   * @param {PluginRecord} rec @param {Parameters<typeof mirrorNow>[1]} [o]
   */
  async function mirror(rec, o) {
    try {
      await mirrorNow(rec, o);
    } catch {
      // the stamp is as it was, so the next mirror compares again
    }
  }
  /**
   * The one place fields and stamp are written: the main task's line and fields get one value, a field the user edited
   * over an unchanged line, else the line's. `meta` is the one the line is about to get. `guid` names the line it must
   * be; `anew` ignores the stamp, so the line wins.
   * @param {PluginRecord} rec @param {{ guid?: string, meta?: Meta | null, anew?: boolean }} [o]
   */
  async function mirrorNow(rec, { guid, meta, anew } = {}) {
    if (guid !== undefined && (await notMain(rec, guid))) return;
    const lines = await linesNoting(rec);
    const line = mainOf(lines);
    if (!line || (guid !== undefined && line.guid !== guid)) return;
    // From here: compare and start every setter in one synchronous run, as `update`.
    const now = meta ?? readMeta(line.props?.[META_KEY]);
    const base = now?.base; // the link the line is about to get names the repeated hour (thymer-todo-2hs)
    const read = readLine(sdk, line, [], base).task;
    const mark = anew ? null : markOf(line, rec);
    const fields = readFields(rec, sdk.DateTime, base);
    if (!Object.keys(fields).length) return;
    const task = untitled(read, now, line.props?.[META_KEY]) ?? read;
    const own = !anew && ownFields(line, rec);
    const want = combine(task, fields, mark, own);
    const to = /** @type {Record<string, any>} */ (asFields(want));
    // Nothing stated: the field stays, a waiting priority conflict's value among them. Another line's value goes.
    if (to.priority === undefined) to.priority = own ? fields.priority : null;
    if (to.assignees === undefined) to.assignees = own ? fields.assignees : "";
    const tried = FIELD_KEYS.filter((k) => k in fields && !same(fields[k], to[k]) && !(k === "status" && userStatus(fields[k]) && to[k] === "open"));
    for (const k of tried) {
      try {
        writeField(rec, k, to[k], sdk.DateTime);
      } catch {
        // one refused field: the others, the line and the stamp still go
      }
    }
    const token = lineToken(rec);
    if (token && token.text() !== line.guid) token.set(line.guid);
    let segments = /** @type {Seg[]} */ (line.segments);
    if (want.start !== task.start || want.due !== task.due) segments = setDates(segments, want.start, want.due, sdk.DateTime);
    if (!same(want.labels, task.labels)) segments = setLabels(segments, want.labels);
    /** @type {Promise<unknown>[]} */ const jobs = [];
    if (!same(segments, line.segments)) jobs.push(line.setSegments(/** @type {any} */ (segments)));
    if (want.done !== task.done) jobs.push(line.setTaskStatus(want.done ? "done" : "none"));
    ok("setMeta", await Promise.all(jobs));
    // The stamp last: a failed line write leaves the field edit to be seen again.
    const held = /** @type {Record<string, any>} */ (readFields(rec, sdk.DateTime, base));
    // A write that did not take: the stamp holds the value meant, and beside it what the field still holds, so that one
    // is no edit, another one is, and the next `setMeta`, under the lease, tries again (thymer-todo-2wn).
    const failed = tried.filter((k) => !same(held[k], to[k]));
    // The stamp's dates are what the line reads as: a start the line cannot state, or drop, stays an edit in its field.
    // So is the priority: the link's, and absent while the link has none.
    const after = readLine(sdk, /** @type {PluginLineItem} */ (/** @type {unknown} */ ({ segments, getTaskStatus: () => null })), [], base).task;
    const shown = asFields(/** @type {Task} */ (untitled(after, now, line.props?.[META_KEY]) ?? after));
    const mine = JSON.stringify({
      rec: rec.guid, ...held, ...(userStatus(held.status) ? { status: "open" } : {}),
      ...Object.fromEntries(/** @type {const} */ (["start", "due", "priority"]).filter((k) => k in held).map((k) => [k, shown[k]])),
      ...Object.fromEntries(failed.map((k) => [k, to[k]])),
      ...(failed.length ? { pending: Object.fromEntries(failed.map((k) => [k, held[k]])) } : {}),
    });
    if (mine !== line.props?.[FIELDS_KEY]) ok("setMeta", [await line.setMetaProperty(FIELDS_KEY, mine)]);
    // Another line's stamp is of values the fields no longer hold.
    for (const l of lines) if (l.guid !== line.guid && stampOn(l, rec)) ok("setMeta", [await l.setMetaProperty(FIELDS_KEY, null)]);
  }
  /** Takes a lone date off the line where it is `start`, the 0.1.0 form of a start with no due date (thymer-todo-wy8).
   * The meta names the date first (`moving`), so a stop between reads the start from it.
   * @param {string} op @param {PluginLineItem} line @param {string | null} start @returns {Promise<boolean>} true: the line holds no lone date now */
  async function undate(op, line, start) {
    const { task } = readLine(sdk, line, []);
    if (task.start !== null || task.due === null) return task.due === null;
    if (task.due !== start) return false;
    ok(op, [await line.setMetaProperty(META_KEY, JSON.stringify({ ...json(line.props?.[META_KEY]), moving: start }))]);
    ok(op, [await line.setSegments(/** @type {any} */ (setDates(/** @type {Seg[]} */ (line.segments), null, null, sdk.DateTime)))]);
    return true;
  }
  /** Drops a line's link. The start and the priority the line may not state stay in its meta, which then reads as no
   * link (thymer-todo-icx, thymer-todo-dar). @param {string} op @param {PluginLineItem} line */
  async function unlink(op, line) {
    const stored = line.props?.[META_KEY];
    const read = readLine(sdk, line, []).task;
    const m = readMeta(stored);
    const { start, priority } = /** @type {Task} */ (untitled({ ...read, title: "x" }, m, stored));
    if (m?.v === 1 && startOnly(m) && read.start === null && read.due === start) await undate(op, line, start);
    const kept = { ...(start === null ? {} : { start }), ...(priority === undefined ? {} : { priority }) };
    ok(op, [await line.setMetaProperty(META_KEY, Object.keys(kept).length ? JSON.stringify({ v: META_VERSION, ...kept }) : null)]);
  }
  /** The task lines whose 0.1.0 start is still to move: it stands as the line's date, or a move stopped. @param {Scanned[]} all */
  const oldStarts = (all) => all.filter(inScope).flatMap((s) => s.lines).filter((l) => {
    const m = readMeta(l.props?.[META_KEY]);
    if (m?.v !== 1 || !startOnly(m) || l.getTaskStatus() === null) return false;
    const { start, due } = readLine(sdk, l, []).task;
    return due === null ? m.moving !== undefined : start === null && due === m.base.start;
  });
  /** The records of the pair's collection whose main task has no stamp for the fields it sits in. @param {Scanned[]} all */
  const unfilled = (all) => all.filter(inScope).filter((s) => {
    const line = mainOf(s.lines);
    if (!line) return false;
    const mark = markOf(line, s.rec);
    // only the fields a line states: the others come with the link, at its next sync
    return Object.keys(readFields(s.rec, sdk.DateTime)).some((k) => !mark || (!LINELESS.has(k) && !(k in mark)));
  });
  /** @param {string} op @param {string} guid */
  async function fresh(op, guid) {
    const line = await lineOf(data, guid);
    if (!line) throw storeError(op, `no line ${guid}`);
    return line;
  }
  /**
   * The task line as it is now, for `update` and `remove` to compare with their expect (thymer-todo-n19). One fresh read
   * of the line's own tree, not of its record (bj6.100), then the line itself again: not the snapshot fetched before
   * these awaits (bj6.199). A line getLineItem misses (bj6.16) reads its record and takes the line from that read. Only
   * a line with a stamp for this record, one a priority concerns, or one `fields` asks for, is read with its fields: is
   * it still the record's main task? null: the line is gone, no longer a task, or in another record.
   * @param {string} guid @param {PluginLineItem | null} hit what getLineItem gave @param {PluginLineItem} first the line
   * @param {PluginRecord} rec its record @param {boolean} fields
   */
  async function lineNow(guid, hit, first, rec, fields) {
    const main = (!!markOf(first, rec) || fields || priorityOf(readFields(rec, sdk.DateTime).priority) !== undefined) && !(await notMain(rec, guid))
      && mainOf(await linesNoting(rec))?.guid === guid;
    /** @type {string | null} */ let up;
    /** @type {PluginLineItem[]} */ let below;
    /** @type {PluginLineItem | null | undefined} */ let line;
    if (hit) {
      const tree = await hit.getTreeContext();
      up = tree.ancestors.find((a) => a.getTaskStatus() !== null)?.guid ?? null;
      below = tree.descendants;
      line = await data.getLineItem(guid);
    } else {
      below = await rec.getLineItems(false);
      line = below.find((l) => l.guid === guid);
      up = line ? taskAncestor(line, new Map(below.map((l) => [l.guid, l]))) : null;
    }
    if (!line || line.getTaskStatus() === null || line.getRecord().guid !== rec.guid) return null;
    const parents = parentSet(below);
    const notes = below.filter((l) => l.parent_guid === guid && isNote(l, parents));
    const meta = readMeta(line.props?.[META_KEY]); // read once for the line (thymer-todo-hnnv)
    const { task: read } = readLine(sdk, line, notes, meta?.base ?? null);
    const titled = untitled(read, meta, line.props?.[META_KEY]) ?? read;
    return { main, up, below, line, notes, read, now: main ? combined(titled, line, rec, sdk.DateTime, meta?.base ?? null) : titled };
  }
  /** @param {PluginLineItem[]} lines @param {string | null} parent @param {string} [except] */
  const lastChild = (lines, parent, except) => lines.filter((l) => parentOf(l) === parent && l.guid !== except).at(-1) ?? null;

  /** The workspace's lines by guid, built on the first `locate` miss of a run so N misses cost one scan (bj6.59). `list` drops it, so no run reads stale data: a present task read as gone would be deleted remotely in delete mode. @type {Map<string, PluginLineItem> | null} */
  let workspace = null;
  /** @param {string} guid @returns {Promise<PluginLineItem | null>} */
  async function located(guid) {
    const line = await data.getLineItem(guid);
    if (line) return line;
    if (!workspace) {
      const built = new Map(); // assigned only when whole: a failed scan must not leave a partial map
      for await (const l of workspaceLines(data)) built.set(l.guid, l);
      workspace = built;
    }
    return workspace.get(guid) ?? null;
  }

  /** Role record GUIDs per pair from the last scan; `roles` starts every run, so they live one run (bj6.41). @type {Map<string, Roles>} */
  const known = new Map();
  /** @param {Pair} pair @param {Scanned[]} all */
  const remember = (pair, all) => {
    const r = rolesOf(all, pair);
    known.set(pair.id, r);
    return r;
  };
  /** The record that claims the role: read alone while its claim holds, else found by a scan. @param {Pair} pair @param {Role} role @returns {Promise<Scanned | undefined>} */
  async function claimed(pair, role) {
    const guid = known.get(pair.id)?.[role][0];
    const rec = guid ? data.getRecord(guid) : null;
    if (rec) {
      const lines = await rec.getLineItems(false);
      const claim = claimOf(lines);
      // only an older build's claim depends on where its record is, so only that one costs the look
      const inPair = !!claim && claim.collectionGuid === undefined && (await inCollection(pair, rec.guid));
      const [mine] = claims([{ rec, lines, claim, inPair }], pair, role);
      if (mine) return mine;
    }
    const all = await scanPair(pair);
    remember(pair, all);
    return claims(all, pair, role)[0];
  }

  /** The last child of each parent (null: top level) in each record `create` appends to, read once per run and moved on by this run's own creates, so N creates cost one read and no rescan (bj6.95, bj6.215). `list`, `remove`, `forgetLinks` and an `update` that moves a line or edits its notes drop it: those reshape a tail, and a stale tail would misplace a line. @type {Map<string, { rec: PluginRecord, last: Map<string | null, PluginLineItem>, scoped: boolean }>} */
  const tails = new Map();
  /** The main task line of each record, by record GUID, as this run's last whole read of the record found it: N writes
   * to the lines of one note read it once, not N times (thymer-todo-g26a). Cleared beside `tails`. @type {Map<string, string>} */
  const mains = new Map();
  /** A record's lines, read whole; notes its main task. @param {PluginRecord} rec */
  async function linesNoting(rec) {
    const lines = await rec.getLineItems(false);
    const main = mainOf(lines);
    if (main) mains.set(rec.guid, main.guid);
    else mains.delete(rec.guid);
    return lines;
  }
  /** `guid` is not the record's main task: the noted main is another line, and read alone it still is one. A task line
   * put above it during the run goes unseen until the next run; mirroring is best effort. @param {PluginRecord} rec @param {string} guid */
  async function notMain(rec, guid) {
    const noted = mains.get(rec.guid);
    if (noted === undefined || noted === guid) return false;
    const line = await data.getLineItem(noted);
    if (line && line.getRecord().guid === rec.guid && parentOf(line) === null && line.getTaskStatus() !== null) return true;
    mains.delete(rec.guid);
    return false;
  }
  /** The pair collection's records that held no line of text at the run's `list`, by name: `create` looks here before it makes a record, at no read of its own (thymer-todo-qdz). @type {Map<string, PluginRecord[]>} */
  let blanks = new Map();
  /** @param {Pair} pair @param {string} name A spare record of that name: a crash between an earlier create and its line left one. */
  async function spareFor(pair, name) {
    for (const r of blanks.get(name) ?? []) if ((await inCollection(pair, r.guid, true)) && (await isSpare(r))) return r;
    return undefined;
  }
  /** @param {PluginRecord} rec @param {PluginLineItem[]} lines in tree order, so the last line seen per parent is its last child */
  const tailOf = (rec, lines) => ({ rec, last: new Map(lines.map((l) => [parentOf(l), l])), scoped: taskRole(claimOf(lines)) });

  // A record moved to another collection during a run is seen only by `remove`, which reads again. That loses nothing:
  // `update` writes only over content equal to `expect`, and the next run parks a created line `moved` (bj6.327).
  /** The record GUIDs of each collection, read on first use in a run and again on a miss, so a record added since is no false "outside", and again for each `remove` (bj6.264); `list` drops them (bj6.200). @type {Map<string, Set<string>>} */
  const members = new Map();
  /** @param {Pair} pair @param {string} recGuid Is the record in the pair's collection? @param {boolean} [fresh] read again: a record can move to another collection (moveToCollection, bj6.264) */
  async function inCollection(pair, recGuid, fresh = false) {
    if (!fresh && members.get(pair.collectionGuid)?.has(recGuid)) return true;
    const m = new Set((await (await collection(pair)).getAllRecords()).map((r) => r.guid));
    members.set(pair.collectionGuid, m);
    return m.has(recGuid);
  }
  /** The one scope rule for a task write: a log record, or a record outside the pair's collection. A deletion passes
   * `fresh`: it never trusts this run's cached members (thymer-todo-k6u). @param {Pair | undefined} pair @param {string} recGuid @param {boolean} [fresh] */
  const outside = async (pair, recGuid, fresh = false) => logs.has(recGuid) || (!!pair && !(await inCollection(pair, recGuid, fresh)));

  /** The record and last top-level line of each log role `log` appended to this run, so N appends cost one read (bj6.216). Only `log` reads it; `readLog` and `dropLog` read fresh, and `list` and every log deletion drop it. @type {Map<string, { rec: PluginRecord, last: PluginLineItem | null }>} */
  const logTails = new Map();
  /** @param {LogKind} kind @returns {Role} */
  const logRole = (kind) => (kind === "tombstone" ? "tombstones" : "conflicts");
  /** @param {Pair} pair @param {LogKind} kind */
  async function logHolder(pair, kind) {
    const role = logRole(kind);
    return { role, holder: await claimed(pair, role) };
  }
  /** The lines of every log record of the kind, the writing one first: another device can have made its own
   * (thymer-todo-p84). The others are those the last scan saw. @param {Pair} pair @param {LogKind} kind */
  async function logLines(pair, kind) {
    const { role, holder } = await logHolder(pair, kind);
    if (!holder) return [];
    const others = (known.get(pair.id)?.[role] ?? []).filter((g) => g !== holder.rec.guid);
    return [holder.lines, ...(await Promise.all(others.map(async (g) => (await data.getRecord(g)?.getLineItems(false)) ?? [])))];
  }
  /** Delete log entries with every line below them, children first; an id not in `lines` is ignored. @param {PluginLineItem[]} lines @param {string[]} ids @param {string} op */
  async function dropEntries(lines, ids, op) {
    logTails.clear();
    const byGuid = new Map(lines.map((l) => [l.guid, l]));
    const kids = groupBy(lines, (l) => l.parent_guid);
    for (const id of ids) {
      const line = byGuid.get(id);
      if (!line) continue;
      const seen = new Set([id]);
      /** @param {string} g @returns {PluginLineItem[]} */
      const below = (g) => (kids.get(g) ?? []).flatMap((l) => {
        if (seen.has(l.guid)) throw storeError(op, `parent cycle at line ${l.guid}`); // bj6.112: a cycle must not recurse forever
        seen.add(l.guid);
        return [...below(l.guid), l];
      });
      for (const l of [...below(id), line]) ok(op, [await l.delete()]);
    }
  }

  /** A scan of the pair for `list` and `read`: what this load cached of it goes first. @param {Pair} pair */
  async function rescanPair(pair) {
    workspace = null;
    tails.clear();
    mains.clear();
    members.clear();
    logTails.clear();
    return scanPair(pair);
  }
  /** The task lines of a scan, as `list` returns them. @param {Awaited<ReturnType<typeof scanPair>>} all */
  async function linesOf(all) {
    /** @type {LocalTask[]} */ const out = [];
    blanks = groupBy(all.filter((s) => s.inPair && !s.claim && s.lines.every(isBlankLine)).map((s) => s.rec), (r) => r.getName());
    for (const s of all) {
      if (!inScope(s)) continue;
      const parents = parentSet(s.lines);
      const byGuid = new Map(s.lines.map((l) => [l.guid, l]));
      const kids = groupBy(s.lines, (l) => l.parent_guid);
      const main = mainOf(s.lines);
      if (main) mains.set(s.rec.guid, main.guid);
      const filesOf = groupBy(s.lines.filter((l) => l.type === "file"), (l) => taskAncestor(l, byGuid));
      for (const l of s.lines) {
        if (l.getTaskStatus() === null) continue;
        const files = await Promise.all((filesOf.get(l.guid) ?? []).map(fileOf));
        const meta = readMeta(l.props?.[META_KEY]); // read once for the line (thymer-todo-hnnv)
        const { task, reserved } = readLine(sdk, l, (kids.get(l.guid) ?? []).filter((k) => isNote(k, parents)), meta?.base ?? null);
        let titled = untitled(task, meta, l.props?.[META_KEY]);
        if (titled && l === main) titled = combined(titled, l, s.rec, sdk.DateTime, meta?.base ?? null);
        if (titled) out.push({ guid: l.guid, recordGuid: s.rec.guid, parentGuid: taskAncestor(l, byGuid), task: titled, meta, reserved, ...restoresOf(l.props?.[META_KEY]), ...(files.length ? { files } : {}), ...knownOn(l) });
      }
    }
    return out;
  }

  const store = /** @satisfies {ThymerStore} */ ({
    async list(pair) {
      return linesOf(await rescanPair(pair));
    },

    /** The roles and the lines from one scan: a run reads the pair once (thymer-todo-6oa). */
    async read(pair) {
      let all = await rescanPair(pair);
      let roles = remember(pair, all);
      // A scan another device's migration tore can miss the target's claim: the pair is scanned again, and neither a
      // missing target nor the lines of a torn scan are reported (thymer-todo-s41, thymer-todo-jep).
      if (!roles.target.length) roles = remember(pair, (all = await rescanPair(pair)));
      return { roles, lines: await linesOf(all) };
    },

    async locate(pair, guid) {
      const line = await located(guid);
      if (!line) return "gone";
      const rec = line.getRecord();
      if (!(await inCollection(pair, rec.guid))) return "elsewhere";
      if (!taskRole(claimOf(await rec.getLineItems(false)))) return "elsewhere";
      // a line that is no task any more is a task that is gone (bj6.148); a task here is not (thymer-todo-s41)
      return line.getTaskStatus() === null ? "gone" : "in-scope";
    },

    async create(pair, task, meta, parentGuid, recordGuid) {
      let parent = null;
      /** @type {{ rec: PluginRecord, last: Map<string | null, PluginLineItem>, scoped: boolean } | undefined} */
      let tail;
      if (parentGuid) {
        parent = await fresh("create", parentGuid);
        if (parent.getTaskStatus() === null) throw storeError("create", `parent ${parentGuid} is no task line`);
        const rec = parent.getRecord();
        if (!(await inCollection(pair, rec.guid))) throw storeError("create", `parent ${parentGuid} is outside the pair's collection`); // bj6.200
        tail = tails.get(rec.guid) ?? tailOf(rec, await rec.getLineItems(false));
        if (!tail.scoped) throw storeError("create", `parent ${parentGuid} is in a log record`);
      } else if (recordGuid && (await inCollection(pair, recordGuid, true))) {
        // a restore goes back to its record while that is in the collection and claims no role
        const rec = data.getRecord(recordGuid);
        const lines = rec ? await rec.getLineItems(false) : [];
        if (rec && !claimOf(lines)) tail = tailOf(rec, lines);
      }
      // A top-level task with no record to go back to gets its own, named as the task: a spare one, else a new one.
      const spare = tail ? undefined : await spareFor(pair, task.title);
      const own = tail || spare ? null : newRecord("create", await collection(pair), task.title);
      const { rec, last } = tail ?? (tail = tailOf(/** @type {PluginRecord} */ (spare ?? own), []));
      const under = parent ? parent.guid : null;
      /** @type {PluginLineItem} */ let made;
      try {
        const line = await createLine(rec, parent, last.get(under) ?? null, "task", taskSegments(task, sdk.DateTime), meta ? { [META_KEY]: JSON.stringify(meta) } : null); // null meta: an unlinked line
        ok("create", [line]);
        made = /** @type {PluginLineItem} */ (line);
        if (task.done) ok("create", [await made.setTaskStatus("done")]);
      } catch (e) {
        own?.trash(); // no half-written note stays behind
        throw e;
      }
      if (own) members.get(pair.collectionGuid)?.add(rec.guid);
      tails.set(rec.guid, tail);
      last.set(under, made);
      /** @type {PluginLineItem | null} */ let prev = null;
      for (const text of noteTexts(task.description)) {
        prev = await createLine(rec, made, prev, "text", noteSegments(text), null);
        ok("create", [prev]);
        last.set(made.guid, /** @type {PluginLineItem} */ (prev));
      }
      return made.guid;
    },

    /** @param {Pair} [pair] known: a line or a new parent outside the pair's collection is out of scope (bj6.111, bj6.200) */
    async update(guid, changed, expect, parentGuid, pair) {
      const hit = await data.getLineItem(guid);
      const first = hit ?? (await rescan(data, guid));
      if (!first || first.getTaskStatus() === null) return "stale";
      const rec = first.getRecord();
      if (await outside(pair, rec.guid)) return "stale"; // bj6.200, bj6.282
      // The move's lookups come first, so the last reads before the compare are the line's tree and the line itself (bj6.199).
      /** @type {{ np: PluginLineItem | PluginRecord, room: PluginLineItem[] } | null} */
      let dest = null;
      if (parentGuid !== undefined) {
        const np = parentGuid === null ? null : await lineOf(data, parentGuid);
        if (parentGuid !== null && (!np || np.getTaskStatus() === null)) return "stale";
        const home = np ? np.getRecord() : rec;
        const room = await home.getLineItems(false);
        // A log record, or a record outside the pair's collection, is out of scope (bj6.111).
        if (!taskRole(claimOf(room))) return "stale";
        if (np && pair && !(await inCollection(pair, home.guid))) return "stale";
        dest = { np: np ?? rec, room };
      }
      const at = await lineNow(guid, hit, first, rec, changed.priority !== undefined || changed.assignees !== undefined);
      // From here: compare and start every setter in one synchronous run (the stale-write window).
      if (!at || !sameTask(at.now, normalize(expect), false)) return "stale";
      const { main, up, below, notes, read, now } = at;
      let { line } = at;
      const move = dest && parentGuid !== up ? { np: dest.np, after: lastChild(dest.room, /** @type {string | null} */ (parentGuid), guid) } : null;
      let segments = /** @type {Seg[]} */ (line.segments);
      if (changed.title !== undefined) segments = setTitle(segments, changed.title);
      if (changed.start !== undefined || changed.due !== undefined) segments = setDates(segments, changed.start !== undefined ? changed.start : now.start, changed.due !== undefined ? changed.due : now.due, sdk.DateTime);
      if (changed.labels !== undefined) segments = setLabels(segments, changed.labels);
      if (move || changed.description !== undefined) { // moves and note edits reshape the cached tails, and a move the mains
        tails.clear();
        mains.clear();
      }
      /** @type {Promise<unknown>[]} */ const jobs = [];
      // Dates written under a 0.1.0 start's meta are read as today's: only the date it replaces is still that start.
      // Thymer takes that mark before the line is written, or the line stays (thymer-todo-kn2).
      const link = readMeta(line.props?.[META_KEY]);
      if (link?.v === 1 && startOnly(link) && (changed.start !== undefined || changed.due !== undefined)) {
        const stored = line.props?.[META_KEY];
        ok("update", [await line.setMetaProperty(META_KEY, JSON.stringify({ ...json(stored), moving: link.moving ?? (read.start === null ? read.due : null) ?? "" }))]);
        // The wait opens the stale-write window again: the line as it is now, or nothing is written.
        const again = await lineOf(data, guid);
        if (!again || !same(again.segments, line.segments) || again.getTaskStatus() !== line.getTaskStatus()) {
          if (again) ok("update", [await again.setMetaProperty(META_KEY, stored)]);
          return "stale";
        }
        line = again;
      }
      if (!same(segments, line.segments)) jobs.push(line.setSegments(/** @type {any} */ (segments)));
      const status = line.getTaskStatus();
      const finished = status === "done" || status === "canceled";
      if (changed.done === true && !finished) jobs.push(line.setTaskStatus("done"));
      if (changed.done === false && finished) jobs.push(line.setTaskStatus("none"));
      // The line states no priority: its field takes it here, or the old value would read as an edit.
      if (main && changed.priority !== undefined && "priority" in readFields(rec, sdk.DateTime)) writeField(rec, "priority", String(changed.priority), sdk.DateTime);
      // so are the assignees: an edit in their field is written over (thymer-todo-6sa)
      if (main && changed.assignees !== undefined && "assignees" in readFields(rec, sdk.DateTime)) writeField(rec, "assignees", changed.assignees, sdk.DateTime);
      /** @type {string[]} */ let more = [];
      if (changed.description !== undefined) {
        const texts = noteTexts(changed.description);
        notes.forEach((n, i) => {
          // a note with files below it is emptied: delete() is refused for a line with children, and the files stay
          if (i >= texts.length) jobs.push(below.some((l) => l.parent_guid === n.guid) ? n.setSegments([]) : n.delete());
          else if (plain(n) !== texts[i]) jobs.push(n.setSegments(/** @type {any} */ (noteSegments(/** @type {string} */ (texts[i])))));
        });
        more = texts.slice(notes.length);
      }
      ok("update", await Promise.all(jobs));

      /** @type {PluginLineItem | null} */ let prev = notes.at(-1) ?? null; // before the subtasks, where `create` puts notes (bj6.316)
      for (const text of more) {
        prev = await createLine(rec, line, prev, "text", noteSegments(text), null);
        ok("update", [prev]);
      }
      if (move) {
        ok("update", [await line.move(move.np, move.after)]);
        const stays = rec.getName() !== now.title || (await trashIfEmpty(rec));
        // the task that is the note's main task now takes the fields over, never with the moved one's values (thymer-todo-s56)
        if (stays && lineToken(rec)?.text() === guid) await mirror(rec, { anew: true });
      }
      return "done";
    },

    async setMeta(guid, meta) {
      const line = await fresh("setMeta", guid);
      // A waiting title conflict leaves the base without a title: the last synced one is kept aside until it has one again.
      const was = readMeta(line.props?.[META_KEY])?.base.title ?? json(line.props?.[NAMED_KEY]);
      const title = meta?.base.title;
      if (meta && title === undefined && was) ok("setMeta", [await line.setMetaProperty(NAMED_KEY, JSON.stringify(was))]);
      const rec = line.getRecord();
      // A note named as its task follows the task's title; a note the user renamed keeps its name. Renamed first: a
      // failed meta write is retried, and the old base no longer has to match.
      if (was && title && title !== was && rec.getName() === was && !(await notMain(rec, guid)) && mainOf(await linesNoting(rec))?.guid === guid) {
        try {
          rec.prop("title")?.set(title);
        } catch {
          // the name stays: the link's meta must not wait for it (thymer-todo-4ne)
        }
      }
      // A 0.1.0 start on the line comes off before the meta stops saying so. It stays `v: 1` where it cannot yet.
      const old = readMeta(line.props?.[META_KEY]);
      if (meta && old?.v === 1 && startOnly(old)) {
        const shown = untitled(readLine(sdk, line, []).task, old)?.start;
        if (old.moving === undefined && shown !== meta.base.start && startOnly(meta)) meta = { ...meta, v: 1 };
        else await undate("setMeta", line, /** @type {string | null} */ (meta.base.start));
      }
      if (!meta) return unlink("setMeta", line);
      // The base of a waiting conflict holds no start or priority: what the line read as stays beside it, where the
      // line cannot state it, or the next read has none (thymer-todo-6no).
      const read = readLine(sdk, line, []).task;
      const before = untitled({ ...read, title: "x" }, old, line.props?.[META_KEY]);
      const aside = {
        ...(meta.base.start === undefined && read.start === null && typeof before?.start === "string" ? { start: before.start } : {}),
        ...(meta.base.priority === undefined && before?.priority !== undefined ? { priority: before.priority } : {}),
      };
      const stored = JSON.stringify({ ...meta, ...aside });
      if (parentOf(line) === null) await mirror(rec, { guid, meta });
      ok("setMeta", [await line.setMetaProperty(META_KEY, stored)]);
    },

    /** @param {Pair} [pair] known: a line outside the pair's collection or in a log record is not written (bj6.280) */
    async park(guid, kind, pair) {
      const home = (await fresh("park", guid)).getRecord().guid;
      if (await outside(pair, home)) return "stale";
      // Read again after the scope check's own reads, so the write starts from the line as it is now (as `update`, bj6.199).
      const line = await fresh("park", guid);
      if (line.getRecord().guid !== home) return "stale";
      const segments = /** @type {Seg[]} */ (line.segments);
      const next = kind === null
        ? without(segments, (s) => s.type === "hashtag" && reservedKind(tagName(s)) !== null)
        : segments.some((s) => s.type === "hashtag" && tagName(s) === `vikunja-${kind}`) ? segments : withTag(segments, `vikunja-${kind}`);
      // Sequential: the tag first, so a failed meta write leaves the tag, never a line with neither (a duplicate on the next run, bj6.92).
      if (!same(next, segments)) ok("park", [await line.setSegments(/** @type {any} */ (next))]);
      if (kind !== null) await unlink("park", line);
      return "done";
    },

    /** @param {Pair} [pair] known: a line moved out of the pair's collection or into a log record is not deleted (bj6.241)
     * @param {Task} [expect] the line as listed: one edited since is not deleted (thymer-todo-n19) */
    async remove(guid, pair, expect) {
      tails.clear();
      mains.clear();
      const line = await fresh("remove", guid);
      const rec = line.getRecord();
      if (pair && !(await inCollection(pair, rec.guid, true))) return "stale"; // a deletion never trusts this run's cached members
      const lines = await rec.getLineItems(false);
      if (pair && !taskRole(claimOf(lines))) return "stale";
      const parents = parentSet(lines);
      const kids = lines.filter((l) => l.parent_guid === guid);
      const title = titleOf(line);
      const above = parentOf(line);
      const up = above ? await fresh("remove", above) : rec;
      // the last reads before the first write: a line edited since the listing stays, as in update
      if (expect) {
        const at = await lineNow(guid, await data.getLineItem(guid), line, rec, true);
        if (!at || !sameTask(at.now, normalize(expect), false)) return "stale";
      }
      // Everything but a leaf note or file line moves up one level; those go with the task.
      const own = (/** @type {PluginLineItem} */ k) => isNote(k, parents) || (k.type === "file" && !parents.has(k.guid));
      /** @type {PluginLineItem | null} */ let after = line;
      for (const k of kids) {
        if (own(k)) continue;
        after = await k.move(up, after);
        ok("remove", [after]);
      }
      const gone = kids.filter(own);
      // the file lines below a note go first: delete() is refused for a line with children (thymer-todo-592)
      ok("remove", await Promise.all(lines.filter((l) => gone.some((k) => k.guid === l.parent_guid)).map((l) => l.delete())));
      ok("remove", await Promise.all(gone.map((k) => k.delete())));
      // Last look: delete() is refused for a line with children, and must never be tried.
      if ((await rec.getLineItems(false)).some((l) => l.parent_guid === guid)) throw storeError("remove", `line ${guid} still has children`);
      const wasMain = mainOf(lines)?.guid === guid;
      ok("remove", [await line.delete()]);
      const stays = rec.getName() !== title || (await trashIfEmpty(rec));
      // the promoted task takes the fields over with its own values, never the removed one's
      if (wasMain && stays) await mirror(rec, { anew: true });
      return "done";
    },

    async lease(pair) {
      const target = await claimed(pair, "target");
      const l = json(target?.claim?.line.props?.[LEASE_KEY]);
      return l && typeof l.instance === "string" && typeof l.until === "number" ? { instance: l.instance, until: l.until, server: serverOn(target?.claim) } : null;
    },

    async setLease(pair, lease) {
      // what was looked up before the lease was held may be another device's half-done write (thymer-todo-s41)
      workspace = null;
      members.clear();
      const target = await claimed(pair, "target");
      if (!target?.claim) throw storeError("setLease", "target record missing");
      ok("setLease", [await target.claim.line.setMetaProperty(LEASE_KEY, lease ? JSON.stringify(lease) : null)]);
    },

    async log(pair, kind, entry) {
      const key = `${pair.id}\n${logRole(kind)}`;
      const e = /** @type {any} */ (entry);
      const text = kind === "tombstone" ? `Deleted in ${e.side}: ${e.survivor.title} (${e.reason})` : kind === "conflict" ? `Conflict on ${e.field} of ${e.guid}` : `Kept ${e.field} of ${e.guid}: Thymer ${shown(e.local)}, Vikunja ${shown(e.remote)}`;
      const add = (/** @type {{ rec: PluginRecord, last: PluginLineItem | null }} */ t) => createLine(t.rec, null, t.last, "text", [tx(text)], { [ENTRY_KEY]: JSON.stringify({ kind, entry }) });
      let tail = logTails.get(key);
      // The user may have deleted the cached tail line during the run: a failed create rescans once (bj6.263).
      let line = tail ? await add(tail).catch(() => null) : null;
      if (!line || !tail) {
        const { role, holder } = await logHolder(pair, kind);
        if (!holder) throw storeError("log", `no ${role} record`);
        tail = { rec: holder.rec, last: lastChild(holder.lines, null) };
        line = await add(tail);
      }
      const rec = tail.rec;
      ok("log", [line]);
      const made = /** @type {PluginLineItem} */ (line);
      logTails.set(key, { rec, last: made });
      if (kind === "conflict") {
        const local = await createLine(rec, made, null, "text", [tx(`Thymer: ${shown(e.local)}`)], { [CHOICE_KEY]: "local" });
        ok("log", [local]);
        ok("log", [await createLine(rec, made, local, "text", [tx(`Vikunja: ${shown(e.remote)}`)], { [CHOICE_KEY]: "remote" })]);
        // A waiting conflict writes no meta, so no `setMeta` stamps the line edit that opened it: mirror the task here,
        // and a later field edit counts against the stamp.
        const task = await lineOf(data, e.guid);
        if (task && parentOf(task) === null && (await inCollection(pair, task.getRecord().guid))) await mirror(task.getRecord(), { guid: e.guid });
      }
      return made.guid;
    },

    async readLog(pair, kind) {
      return (await logLines(pair, kind)).flatMap((lines) => logRows(lines, kind));
    },

    async pick(pair, kind, id, side) {
      const line = (await logLines(pair, kind)).flat().find((l) => l.guid === id && json(l.props?.[ENTRY_KEY])?.kind === kind);
      if (!line) throw storeError("pick", "the entry is gone");
      ok("pick", [await line.setMetaProperty(PICK_KEY, JSON.stringify(side ?? true))]);
    },

    async dropLog(pair, kind, ids) {
      // a copy goes with the old line it replaced, which would surface again
      for (const lines of await logLines(pair, kind)) await dropEntries(lines, [...ids, ...twins(lines).filter(([, copy]) => ids.includes(copy.guid)).map(([old]) => old.guid)], "dropLog");
    },

    async server(pair) {
      return serverOn((await claimed(pair, "target"))?.claim);
    },

    async setServer(pair, url) {
      const target = await claimed(pair, "target");
      if (!target?.claim) throw storeError("setServer", "target record missing");
      ok("setServer", [await target.claim.line.setMetaProperty(SERVER_KEY, url === null ? null : JSON.stringify(url))]);
    },

    /**
     * Forget every link of the pair (bj6.196: the new address is another server). No task line goes; a tombstone keeps
     * its row with Vikunja id 0, so a restore makes a new task. The stored server is FORGETTING first and FORGOTTEN
     * last: an interruption at any point leaves a marker, and every automatic run stays halted (bj6.267).
     */
    async forgetLinks(pair) {
      tails.clear();
      mains.clear();
      const all = await scanPair(pair);
      const line = claims(all, pair, "target")[0]?.claim?.line;
      /** @param {string} v */
      const stamp = async (v) => { if (line) ok("forgetLinks", [await line.setMetaProperty(SERVER_KEY, JSON.stringify(v))]); };
      await stamp(FORGETTING);
      for (const s of all.filter(inScope)) {
        // A restore mark stays: it names a tombstone row, not a Vikunja task, and without it a retry makes a second line (bj6.250).
        for (const l of s.lines) {
          // the other server's attachment IDs name nothing here
          for (const key of [ATTACHMENT_KEY, KNOWN_KEY]) if (l.props?.[key] !== undefined) ok("forgetLinks", [await l.setMetaProperty(key, null)]);
          if (l.props?.[META_KEY] !== undefined && !restoresOf(l.props[META_KEY]).restores) await unlink("forgetLinks", l);
        }
      }
      for (const s of claims(all, pair, "tombstones")) {
        for (const l of s.lines) {
          const e = entryOf(l);
          if (e?.kind === "tombstone" && e.entry?.vikunjaId !== 0) ok("forgetLinks", [await l.setMetaProperty(ENTRY_KEY, JSON.stringify({ ...e, entry: { ...e.entry, vikunjaId: 0 } }))]);
        }
      }
      for (const s of claims(all, pair, "conflicts")) await dropEntries(s.lines, s.lines.filter((l) => entryOf(l)?.kind === "conflict").map((l) => l.guid), "forgetLinks");
      await stamp(FORGOTTEN);
    },

    async roles(pair) {
      return remember(pair, await scanPair(pair));
    },

    async ensureRecords(pair, opts = {}) {
      const have = rolesOf(await scanPair(pair), pair);
      for (const role of ROLES) {
        if (have[role].length || (role === "target" && !opts.activate)) continue;
        const rec = newRecord("ensureRecords", await dataCollection(data, "ensureRecords"), `Vikunja sync: ${role === "target" ? "state" : role}`);
        ok("ensureRecords", [await createLine(rec, null, null, "text", [tx(`Vikunja sync (${role}): reserved line, do not edit`)], { [ROLE_KEY]: claimJson(role, pair, role === "target") })]);
      }
      if (opts.activate) await addViews("ensureRecords", pair);
      return remember(pair, await scanPair(pair));
    },

    /**
     * What an older build left in the pair's collection. Each top-level task line of the old target record moves into a
     * record of its own; the claim line, with lease and server, into a record of the data collection; the log records
     * move there whole. One move per claim, so there are never zero or two of them.
     */
    async migrate(pair, hold = async () => {}, now = Date.now) {
      tails.clear();
      mains.clear();
      logTails.clear();
      const col = await collection(pair);
      let all = await scanPair(pair);
      // A claim line names the record it left until that one is dealt with, so a crash between the two is repaired.
      const left = (/** @type {Scanned[]} */ from) => claims(from, pair, "target").map((s) => /** @type {Claim} */ (s.claim).line).filter((l) => l.props?.[FROM_KEY] !== undefined);
      // An older build's records may sit in the data collection already, their lines still tasks.
      const logRecords = (/** @type {Scanned[]} */ from) => [...claims(from, pair, "conflicts"), ...claims(from, pair, "tombstones")];
      // At load the fields and views go only into a collection that has none of the fields: a view or field the user
      // deleted stays deleted, and Activate pair adds it again (thymer-todo-au1).
      const conf = /** @type {any} */ (col.getConfiguration());
      const bare = !(conf.fields ?? []).some((/** @type {any} */ f) => FIELDS_ADDED.some((x) => x.id === f.id));
      // A collection with the older fields gets the newer ones, once.
      const older = !bare && conf.custom?.[NEWER_KEY] !== 2;
      // Nothing an older build left and every field filled: no hold, so a load writes no lease.
      if (!bare && !older && !unfilled(all).length && !oldStarts(all).length && !left(all).length && !ROLES.some((role) => claims(all, pair, role).some((s) => s.inPair)) && !logRecords(all).some((s) => taskEntries(s.lines).length || twins(s.lines).length)) return;
      await hold();
      all = await scanPair(pair); // another device may have moved it while the hold was taken
      if (bare || older) await addViews("migrate", pair, older);
      /** @param {PluginLineItem} line the claim line @param {PluginRecord | null} rec the record it left */
      const leave = async (line, rec) => {
        if (rec) await trashIfEmpty(rec); // the user's own lines keep it
        ok("migrate", [await line.setMetaProperty(FROM_KEY, null)]);
      };
      for (const line of left(all)) {
        const from = json(line.props?.[FROM_KEY]);
        await leave(line, typeof from === "string" && (await inCollection(pair, from, true)) ? data.getRecord(from) : null);
      }
      /** A restore mark names its tombstone by the line's guid. @param {string} from @param {string} to */
      const repoint = async (from, to) => {
        for (const l of all.filter(inScope).flatMap((x) => x.lines)) {
          const mark = json(l.props?.[META_KEY]);
          if (mark?.restores === from) ok("migrate", [await l.setMetaProperty(META_KEY, JSON.stringify({ ...mark, restores: to }))]);
        }
      };
      for (const s of logRecords(all)) {
        const kids = groupBy(s.lines, (l) => l.parent_guid);
        const gone = new Set();
        for (const [old, copy] of twins(s.lines)) {
          await hold();
          await repoint(old.guid, copy.guid);
          await dropEntries(s.lines, [old.guid], "migrate");
          gone.add(old.guid);
        }
        for (const old of taskEntries(s.lines).filter((l) => !gone.has(l.guid))) {
          const e = entryOf(old);
          // the old line's tick is its pick
          const picked = logRows(s.lines, e.kind).find((r) => r.id === old.guid)?.picked;
          const { [ENTRY_KEY]: entry, ...props } = old.props ?? {};
          if (picked === true || picked === "local" || picked === "remote") props[PICK_KEY] = JSON.stringify(picked);
          props[WAS_KEY] = JSON.stringify(old.guid);
          await hold();
          // A copy a crash left before it took the entry may lack lines: it goes, and the old lines are written again.
          await dropEntries(s.lines, s.lines.filter((l) => !entryOf(l) && json(l.props?.[WAS_KEY]) === old.guid).map((l) => l.guid), "migrate");
          // The old line gives up the entry last: until then a crash leaves both, and `twins` tells them apart. Its lines
          // go after that, so no crash leaves an entry without them (thymer-todo-65i).
          await asText(s.rec, kids, old, null, old, props, async (copy) => {
            ok("migrate", [await copy.setMetaProperty(ENTRY_KEY, /** @type {string} */ (entry))]);
            await repoint(old.guid, copy.guid);
            ok("migrate", [await old.setMetaProperty(ENTRY_KEY, null)]);
          });
          await dropEntries(s.lines, [old.guid], "migrate");
        }
      }
      for (const role of ROLES) {
        let todo = claims(all, pair, role);
        const [winner] = todo;
        // A moved line gets a new record GUID and with it a new rank, so one target claim stays, and the others give up
        // theirs first: a crash never leaves a loser to take over (thymer-todo-khb).
        todo = role === "target" && todo.some((x) => x.inPair) ? todo.reverse() : todo.filter((x) => x.inPair);
        for (const s of todo) {
          const claim = /** @type {Claim} */ (s.claim);
          if (role === "target" && s.inPair) {
            // What the user indented under the reserved line would leave for the data collection with it: up first.
            /** @type {PluginLineItem | null} */ let after = claim.line;
            for (const k of s.lines.filter((l) => l.parent_guid === claim.line.guid)) {
              await hold();
              after = await k.move(s.rec, after);
              ok("migrate", [after]);
            }
            // before the moves: a device that sees a line leave and not yet its note waits (thymer-todo-d9e)
            ok("migrate", [await /** @type {Claim} */ (winner.claim).line.setMetaProperty(MIGRATED_KEY, JSON.stringify(now()))]);
            for (const l of await s.rec.getLineItems(false)) {
              if (parentOf(l) !== null || l.getTaskStatus() === null) continue;
              const title = titleOf(l);
              if (title === null) continue;
              await hold();
              await moveOut(l, col, title);
            }
          }
          await hold();
          if (role === "target" && s !== winner) {
            ok("migrate", [await claim.line.setMetaProperty(ROLE_KEY, null)]);
            continue;
          }
          if (!s.inPair) continue;
          const home = await dataCollection(data, "migrate");
          // the claim names its collection before it leaves it
          ok("migrate", [await claim.line.setMetaProperty(ROLE_KEY, claimJson(role, pair, claim.rebuild))]);
          if (role === "target") {
            ok("migrate", [await claim.line.setMetaProperty(FROM_KEY, JSON.stringify(s.rec.guid))]);
            await moveOut(claim.line, home, "Vikunja sync: state");
            await leave(claim.line, s.rec);
          } else ok("migrate", [await s.rec.moveToCollection(home)]);
        }
      }
      // A 0.1.0 start leaves the line, then the meta gets `v`. A line whose date is not that start, or that has none, was
      // edited since: it keeps `v: 1` and is read as before until a sync.
      for (const l of oldStarts(await scanPair(pair))) {
        await hold();
        const stored = json(l.props?.[META_KEY]);
        if (await undate("migrate", l, /** @type {Meta} */ (readMeta(l.props?.[META_KEY])).base.start)) ok("migrate", [await l.setMetaProperty(META_KEY, JSON.stringify({ ...stored, moving: undefined, v: META_VERSION }))]);
      }
      // every main task without a stamp for its record gets its fields filled from the line
      for (const s of unfilled(await scanPair(pair))) {
        await hold();
        await mirror(s.rec);
      }
      members.clear();
    },

    async files(pair, taskGuid) {
      const task = await lineOf(data, taskGuid);
      if (!task || task.getTaskStatus() === null || (await outside(pair, task.getRecord().guid))) return null;
      const lines = await task.getRecord().getLineItems(false);
      const byGuid = new Map(lines.map((l) => [l.guid, l]));
      return { files: await Promise.all(lines.filter((l) => l.type === "file" && taskAncestor(l, byGuid) === taskGuid).map(fileOf)), ...knownOn(task) };
    },

    async readFile(guid) {
      const blob = await (await fresh("readFile", guid)).getBlob();
      const bytes = blob ? await blob.download() : null;
      return blob && bytes ? { name: blob.fileName, mime: blob.contentType, data: bytes, blob: blob.guid } : null;
    },

    async addFile(pair, taskGuid, file, held) {
      // the upload first: no line stands without its file
      const blob = await data.uploadBlob(new File([file.data], file.name, { type: file.mime }));
      if (!blob) throw storeError("addFile", `"${file.name}" was not uploaded`);
      if (held && !(await held())) return "stale"; // the upload outlasted the lease: another device may add the line (thymer-todo-awh)
      const task = await lineOf(data, taskGuid);
      if (!task || task.getTaskStatus() === null) return "stale";
      const rec = task.getRecord();
      if (await outside(pair, rec.guid)) return "stale";
      const lines = await rec.getLineItems(false);
      const parents = parentSet(lines);
      const kids = lines.filter((l) => l.parent_guid === taskGuid);
      const sub = kids.findIndex((l) => l.getTaskStatus() !== null);
      // with the notes and files before the subtasks (bj6.316)
      const after = kids.slice(0, sub < 0 ? kids.length : sub).filter((l) => l.type === "file" || isNote(l, parents)).at(-1) ?? null;
      tails.clear();
      mains.clear();
      const line = await createLine(rec, task, after, "file", [], null);
      ok("addFile", [line]);
      const made = /** @type {PluginLineItem} */ (line);
      try {
        // the stamp last: a stamped line with no file would read as a file that was here
        ok("addFile", [await made.setBlob(blob)]);
        ok("addFile", [await made.setMetaProperty(ATTACHMENT_KEY, JSON.stringify({ id: file.id, blob: blob.guid }))]);
      } catch (e) {
        await made.delete();
        throw e;
      }
      return "done";
    },

    async stampFile(pair, guid, id, blob) {
      const line = await lineOf(data, guid);
      if (!line || line.type !== "file" || (await outside(pair, line.getRecord().guid))) return "stale";
      // another file on the line since it was read: that one is not the attachment's
      if ((await line.getBlob())?.guid !== blob) return "stale";
      ok("stampFile", [await line.setMetaProperty(ATTACHMENT_KEY, JSON.stringify({ id, blob }))]);
      return "done";
    },

    async removeFile(pair, guid, id, taskGuid) {
      const line = await lineOf(data, guid);
      if (!line) return "done";
      const rec = line.getRecord();
      // only the file the stamp names: a replaced one was never uploaded (thymer-todo-ce9)
      if (line.type !== "file" || stampOf(line)?.id !== id || stampOf(line)?.blob !== (await line.getBlob())?.guid || (await outside(pair, rec.guid, true))) return "stale";
      const lines = await rec.getLineItems(false);
      // delete() is refused for a line with children, and must never be tried. A line moved to another task since
      // the plan is that task's file now (thymer-todo-7dl).
      // the parent as just read: `line` was taken before the reads above
      const byGuid = new Map(lines.map((l) => [l.guid, l]));
      const now = byGuid.get(guid);
      if (!now || lines.some((l) => l.parent_guid === guid) || taskAncestor(now, byGuid) !== taskGuid) return "stale";
      tails.clear();
      mains.clear();
      ok("removeFile", [await line.delete()]);
      return "done";
    },

    async setKnown(taskGuid, known) {
      const line = await lineOf(data, taskGuid);
      if (line) ok("setKnown", [await line.setMetaProperty(KNOWN_KEY, JSON.stringify(known))]);
    },

    async clearRebuild(pair) {
      const target = await claimed(pair, "target");
      if (!target?.claim) throw storeError("clearRebuild", "target record missing");
      if (target.claim.rebuild) ok("clearRebuild", [await target.claim.line.setMetaProperty(ROLE_KEY, claimJson("target", pair, false))]);
    },

    /** The title of each named line, one line read each, as `list` reads it; a line not found is left out. */
    async titles(guids) {
      /** @type {Map<string, string>} */ const out = new Map();
      for (const guid of new Set(guids)) {
        const line = await data.getLineItem(guid);
        const title = line ? titleOf(line) : null;
        if (title !== null) out.set(guid, title);
      }
      return out;
    },
  });

  return /** @type {ThymerStore} */ (Object.fromEntries(Object.entries(store).map(([op, fn]) => [op, guarded(op, /** @type {any} */ (fn))])));
}
