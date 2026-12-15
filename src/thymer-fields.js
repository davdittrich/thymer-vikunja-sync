// @ts-check
// The record fields and views of the Thymer store (table, board and calendar), and the mirroring of a note's main task
// into them. No cache lives here: thymer.js owns every cache and hands in what reads through one (moved out of
// thymer.js, thymer-todo-he73).

import { normalize, same } from "./engine.js";
import { FIELDS_KEY, META_KEY, dateOf, json, ok, parentOf, readLine, readMeta, setDates, setLabels, stamp, untitled } from "./thymer-line.js";

/**
 * @typedef {import("./engine.js").Task} Task
 * @typedef {import("./engine.js").Pair} Pair
 * @typedef {import("./engine.js").Meta} Meta
 * @typedef {import("./thymer-line.js").Sdk} Sdk
 * @typedef {import("./thymer-line.js").Seg} Seg
 */

// A note's main task, its first top-level task line, is mirrored into record fields. The line meta `fields` is the
// stamp: what the line read as, after the plugin last wrote the fields. A field counts as edited by the user only
// while the stamp names this record and the field differs from it; then it wins over a line that still equals the stamp.
// The priority has no place on the line, so its field wins whenever it differs from the stamp (`combine`). The
// assignees' field only shows the link's value: an edit in it is overwritten.

const FIELD_KEYS = /** @type {const} */ (["status", "due", "start", "labels", "priority", "assignees"]);
/** The fields whose value no line states. */
export const LINELESS = new Set(["priority", "assignees"]);
/** The plugin's field per key; fields are read and written by id, never by label. */
const FIELD_ID = { status: "vs_status", due: "vs_due", start: "vs_start", labels: "vs_labels", priority: "vs_priority", assignees: "vs_assignees" };
/** The field ids added after the first release: an older build's collection gets them once, at load. */
const NEWER_IDS = [FIELD_ID.priority, FIELD_ID.assignees];
/** The collection's custom key that says it has had the newer fields, so one the user deletes stays deleted. */
export const NEWER_KEY = "vikunjaSyncFields";
/** The record's side of the stamp: the guid of the main task the fields hold (thymer-todo-bcc). */
const LINE_FIELD = "vs_line";
/** @param {PluginRecord} rec */
export const lineToken = (rec) => rec.getAllProperties().find((p) => p.guid === LINE_FIELD);
/** @param {string} id @param {string} label @param {string} color */
const choice = (id, label, color) => ({ id, label, icon: "", color, active: true });
/** @param {string} id @param {string} label @param {string} type @param {object} [over] */
const field = (id, label, type, over = {}) => ({ id, label, type, icon: "ti-refresh", many: false, read_only: false, active: true, ...over });
export const FIELDS_ADDED = [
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
export const priorityOf = (v) => (typeof v === "string" && /^[0-5]$/.test(v) ? Number(v) : undefined);

/** A status choice the user added: it is no edit, stands in the stamp as open, and stays while the line is open (thymer-todo-b38). @param {unknown} status */
const userStatus = (status) => typeof status === "string" && status !== "open" && status !== "done";

/** @param {PluginRecord} rec @param {Sdk["DateTime"]} DT @param {Task} [base] the main line's link: its instants name the repeated hour (thymer-todo-2hs)
 * @returns {Record<string, any>} the plugin's fields by key; a field the record lacks has no entry */
export function readFields(rec, DT, base) {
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
export function writeField(rec, k, v, DT) {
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
export const markOf = (line, rec) => {
  const token = lineToken(rec);
  return !token || token.text() === line.guid ? stampOn(line, rec) : null;
};

/** @param {PluginLineItem[]} lines @returns {PluginLineItem | undefined} a record's main task */
export const mainOf = (lines) => lines.find((l) => parentOf(l) === null && l.getTaskStatus() !== null);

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
export const combined = (task, line, rec, DT, base = readMeta(line.props?.[META_KEY])?.base) => {
  const fields = readFields(rec, DT, base ?? undefined);
  const own = ownFields(line, rec);
  const t = combine(task, fields, markOf(line, rec), own);
  return own && task.assignees !== undefined && typeof fields.assignees === "string" ? { ...t, assignees: normalize({ assignees: fields.assignees }).assignees } : t;
};

/** The writes of fields, stamp and views. The three reads it is given are the store's: they go through its caches.
 * @param {Sdk} sdk
 * @param {{ collection: (pair: Pair) => Promise<PluginCollectionAPI>, linesNoting: (rec: PluginRecord) => Promise<PluginLineItem[]>,
 *   notMain: (rec: PluginRecord, guid: string) => Promise<boolean> }} store */
export function createFields(sdk, { collection, linesNoting, notMain }) {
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
  return { mirror, addViews };
}
