// @ts-check
// The second adapter of each port (design file 11): in-memory TaskStore and
// TaskRemote with fault injection, barriers and request counting.

/**
 * @typedef {import("../src/engine.js").Task} Task
 * @typedef {import("../src/engine.js").Pair} Pair
 * @typedef {import("../src/engine.js").Meta} Meta
 * @typedef {import("../src/engine.js").LocalTask} LocalTask
 * @typedef {import("../src/engine.js").RemoteTask} RemoteTask
 * @typedef {import("../src/engine.js").ReservedKind} ReservedKind
 * @typedef {import("../src/engine.js").TaskStore} TaskStore
 * @typedef {import("../src/engine.js").TaskRemote} TaskRemote
 * @typedef {import("../src/engine.js").RemoteError} RemoteError
 * @typedef {import("../src/engine.js").StoreError} StoreError
 * @typedef {{ op: string, from?: number, to?: number, error: string }} Fault
 * @typedef {Promise<void> & { resolve: () => void, reached: (n: number) => Promise<void> }} Barrier
 */

import { DATE_ONLY, FIELDS, FORGETTING, FORGOTTEN, HASHTAG, MAX_FILE_BYTES, comparable, normalize, sameTask } from "../src/engine.js";
import { readMeta, restoresOf } from "../src/thymer.js";

const RECORD_ROLES = /** @type {const} */ (["target", "conflicts", "tombstones"]);
/** The collection of the role records: plugin data, no pair's. A claim names its pair's collection. */
const DATA = "vikunja-data";

/** @param {unknown} x */
const clone = (x) => (x === undefined ? x : structuredClone(x));

/** @param {Partial<Task>} [over] @returns {Task} */
export function task(over = {}) {
  return { title: "t", done: false, due: null, start: null, labels: [], description: "", parent: null, ...over };
}

/** @param {string} op @param {string} message @returns {StoreError} */
function storeError(op, message) {
  return { class: "store", op, message };
}

/** @param {RemoteError["class"]} cls @param {string} [message] @returns {RemoteError} */
function remoteError(cls, message = cls) {
  const status = { auth: 401, rate: 429, server: 500, missing: 404 }[/** @type {"auth"} */ (cls)];
  return status ? { class: cls, status, message } : { class: cls, message };
}

/**
 * Shared fault and barrier machinery. `error` is an error class or
 * "lost-response" (the write is applied, then a typed error is thrown) or
 * "partial" (store only: create leaves the line without note lines, then throws).
 */
class Hooks {
  /** @param {boolean} isStore */
  constructor(isStore) {
    this.isStore = isStore;
    /** @type {Fault | null} */ this.fault = null;
    this.counts = new Map();
    /** @type {Map<string, { promise: Promise<void>, resolve: () => void, waiting: number, waiters: Array<[number, () => void]> }>} */
    this.barriers = new Map();
    /** @type {string[]} */ this.calls = [];
    this.writes = 0;
    /** @type {(() => void) | null} */ this.afterWrite = null;
    /** @type {(() => Promise<void>) | null} */ this.before = null; // the remote's onRequest hook: one call per request (bj6.150)
  }

  /** @param {Fault | null} f */
  setFault(f) {
    this.fault = f;
    this.counts = new Map();
  }

  /** @param {string} name @returns {Barrier} */
  barrier(name) {
    /** @type {() => void} */ let resolve = () => {};
    const promise = new Promise((r) => (resolve = () => r(undefined)));
    const b = { promise, resolve, waiting: 0, waiters: /** @type {Array<[number, () => void]>} */ ([]) };
    this.barriers.set(name, b);
    return Object.assign(/** @type {Promise<void>} */ (promise), {
      resolve,
      reached: (/** @type {number} */ n) =>
        b.waiting >= n ? Promise.resolve() : new Promise((r) => b.waiters.push([n, () => r(undefined)])),
    });
  }

  /** @param {string} op @param {boolean} write @returns {Promise<"ok" | "lost" | "partial">} */
  async enter(op, write) {
    this.calls.push(op);
    const b = this.barriers.get(op);
    if (b) {
      b.waiting++;
      for (const [n, r] of b.waiters) if (b.waiting >= n) r();
      await b.promise;
    }
    if (this.before) await this.before();
    return this.hit(op, write);
  }

  /** @param {string} op @param {boolean} write @returns {"ok" | "lost" | "partial"} */
  hit(op, write) {
    const f = this.fault;
    if (!f) return "ok";
    const match = f.op === op || (f.op === "write" && write) || (f.op === "store" && this.isStore);
    if (!match) return "ok";
    const n = (this.counts.get(f.op) ?? 0) + 1;
    this.counts.set(f.op, n);
    if (n < (f.from ?? 1) || n > (f.to ?? Infinity)) return "ok";
    if (f.error === "lost-response") return "lost";
    if (f.error === "partial") return "partial";
    throw this.isStore ? storeError(op, `fault ${f.error}`) : remoteError(/** @type {RemoteError["class"]} */ (f.error));
  }

  lostError() {
    return this.isStore ? storeError("lost-response", "lost response") : remoteError("network", "lost response");
  }

  wrote() {
    this.writes++;
    this.afterWrite?.();
  }
}

/**
 * Merge `b` into `a` keeping getters and setters alive (Object.assign would call them).
 * @template A, B
 * @param {A} a
 * @param {B} b
 * @returns {A & B}
 */
function extend(a, b) {
  return /** @type {A & B} */ (Object.defineProperties(a, Object.getOwnPropertyDescriptors(b)));
}

/** @param {number} sec */
const iso = (sec) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");

/**
 * @typedef {{ guid: string, recordGuid: string, parentGuid: string | null, task: Task,
 *   meta: Meta | null, reserved: ReservedKind[], isTask: boolean,
 *   files?: Array<{ guid: string, name: string, size: number, mime: string, data: ArrayBuffer, id: number | null, blob: string, stamped?: string }>,
 *   known?: { vid: number, ids: number[] } }} Line `files`: the "file" lines under it, `id` their stamp, `blob` the
 *   file's own ID and `stamped` the one the stamp was made from: a stamp of another file is none (thymer-todo-ce9)
 * @typedef {{ guid: string, collectionGuid: string, claim?: string, role: string | null, title: string,
 *   lease: { instance: string, until: number } | null, server?: string | null,
 *   entries: Array<{ id: string, kind: string, entry: any, picked: any, incomplete?: true }>, rebuild?: boolean }} Rec
 */

export function fakeStore() {
  const hooks = new Hooks(true);
  let seq = 0;
  /** @type {Map<string, Rec>} */ const records = new Map();
  /** @type {Map<string, Line>} */ const lines = new Map();
  const nextGuid = (/** @type {string} */ p) => `${p}${String(++seq).padStart(6, "0")}`;
  const logRole = (/** @type {string} */ kind) => (kind === "tombstone" ? "tombstones" : "conflicts");
  /** Every log record of the kind, the writing one first, as thymer.js reads them (thymer-todo-p84). @param {Pair} pair @param {string} kind */
  const logRecs = (pair, kind) => roles(pair)[logRole(kind) === "tombstones" ? "tombstones" : "conflicts"].map((g) => /** @type {Rec} */ (records.get(g)));

  /** A role record added to a pair's collection is an older build's: its claim names no collection. @param {Pair} pair @param {string} role */
  const roleRecords = (pair, role) =>
    [...records.values()].filter((r) => (r.claim ?? r.collectionGuid) === pair.collectionGuid && r.role === role).sort((a, b) => (a.guid < b.guid ? -1 : 1));
  /** @param {Pair} pair */
  const roles = (pair) => ({
    target: roleRecords(pair, "target").map((r) => r.guid),
    conflicts: roleRecords(pair, "conflicts").map((r) => r.guid),
    tombstones: roleRecords(pair, "tombstones").map((r) => r.guid),
    rebuild: roleRecords(pair, "target").length > 0 && roleRecords(pair, "target").every((r) => r.rebuild === true),
    server: roleRecords(pair, "target")[0]?.server ?? null,
  });
  /** The line as the adapter reads it: a field the line has no value for comes from its link. @param {Line} l */
  const seen = (l) => normalize({ ...l.task, parent: null, priority: l.task.priority ?? l.meta?.base?.priority, assignees: l.meta?.base?.assignees });
  /** As the adapter's unlink: a priority the line states only through its link stays on it. @param {Line} l */
  const unlink = (l) => {
    const { priority } = seen(l);
    if (priority !== undefined) l.task.priority = priority;
    l.meta = null;
  };
  /** @param {Line} l @param {Pair} pair */
  const inScope = (l, pair) => {
    const r = records.get(l.recordGuid);
    return !!r && r.collectionGuid === pair.collectionGuid && r.role !== "conflicts" && r.role !== "tombstones";
  };
  /** @param {string} collectionGuid @param {string | null} role @param {string} title */
  const newRecord = (collectionGuid, role, title) => {
    const guid = nextGuid("r");
    records.set(guid, { guid, collectionGuid, role, title, lease: null, entries: [], rebuild: false });
    return guid;
  };
  /** The file line and the task line it is under. @param {string} guid */
  const fileAt = (guid) => {
    for (const line of lines.values()) {
      const file = line.files?.find((f) => f.guid === guid);
      if (file) return { line, file };
    }
    return null;
  };
  /** A moved line takes the lines below it along. @param {Line} l @param {string} recordGuid */
  const moveTree = (l, recordGuid) => {
    l.recordGuid = recordGuid;
    for (const c of lines.values()) if (c.parentGuid === l.guid) moveTree(c, recordGuid);
  };

  /** A file line as the adapter reads it: a stamp of another blob is none, and names what was replaced. @param {any} f */
  const localFile = ({ guid, name, size, id, blob, stamped }) => ({ guid, name, size, id: stamped === blob ? id : null, blob, ...(id !== null && stamped !== blob ? { was: id } : {}) });

  /** The pair's task lines as the adapter lists them. @param {Pair} pair */
  const listed = (pair) =>
    [...lines.values()]
        .filter((l) => l.isTask && inScope(l, pair))
        .map((l) => ({
          guid: l.guid, recordGuid: l.recordGuid, parentGuid: l.parentGuid, task: seen(l), // the normal form, as the adapter reads it (bj6.283)
          meta: readMeta(JSON.stringify(l.meta)), reserved: [...l.reserved], // stored as JSON, as Thymer does (bj6.33)
          ...restoresOf(l.meta),
          ...(l.files?.length ? { files: l.files.map(localFile) } : {}),
          ...(l.known ? { known: /** @type {{ vid: number, ids: number[] }} */ (clone(l.known)) } : {}),
        }));

  const api = /** @satisfies {import("../src/thymer.js").ThymerStore} */ ({
    async list(pair) {
      await hooks.enter("list", false);
      return listed(pair);
    },
    /** @param {string[]} guids */
    async titles(guids) {
      await hooks.enter("titles", false);
      return new Map(guids.flatMap((g) => {
        const l = lines.get(g);
        return l?.isTask ? [[g, seen(l).title]] : [];
      }));
    },
    async files(pair, taskGuid) {
      await hooks.enter("files", false);
      const l = lines.get(taskGuid);
      return l && l.isTask && inScope(l, pair) ? { files: (l.files ?? []).map(localFile), ...(l.known ? { known: /** @type {{ vid: number, ids: number[] }} */ (clone(l.known)) } : {}) } : null;
    },
    async readFile(guid) {
      await hooks.enter("readFile", false);
      const f = fileAt(guid)?.file;
      return f ? { name: f.name, mime: f.mime, data: f.data.slice(0), blob: f.blob } : null;
    },
    async addFile(pair, taskGuid, f, held) {
      const mode = await hooks.enter("addFile", true); // a barrier here is the upload
      if (held && !(await held())) return "stale";
      const l = lines.get(taskGuid);
      if (!l || !l.isTask || !inScope(l, pair)) return "stale";
      const blob = nextGuid("b");
      (l.files ??= []).push({ guid: nextGuid("f"), name: f.name, size: f.data.byteLength, mime: f.mime, data: f.data.slice(0), id: f.id, blob, stamped: blob });
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async stampFile(pair, guid, id, blob) {
      const mode = await hooks.enter("stampFile", true);
      const at = fileAt(guid);
      if (!at || !inScope(at.line, pair) || at.file.blob !== blob) return "stale";
      at.file.id = id;
      at.file.stamped = blob;
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async removeFile(pair, guid, id, taskGuid) {
      const mode = await hooks.enter("removeFile", true);
      const at = fileAt(guid);
      if (!at) return "done";
      if (!inScope(at.line, pair) || at.line.guid !== taskGuid || at.file.id !== id || at.file.stamped !== at.file.blob) return "stale";
      at.line.files = at.line.files?.filter((x) => x !== at.file);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async setKnown(taskGuid, known) {
      await hooks.enter("setKnown", true);
      const l = lines.get(taskGuid);
      if (!l) return;
      l.known = /** @type {{ vid: number, ids: number[] }} */ (clone(known));
      hooks.wrote();
    },
    async locate(pair, guid) {
      await hooks.enter("locate", false);
      const l = lines.get(guid);
      if (!l) return "gone";
      return !inScope(l, pair) ? "elsewhere" : l.isTask ? "in-scope" : "gone";
    },
    async create(pair, t, meta, parentGuid, recordGuid) {
      const mode = await hooks.enter("create", true);
      const parent = parentGuid ? lines.get(parentGuid) : undefined;
      if (parent && !inScope(parent, pair)) throw storeError("create", `parent ${parentGuid} is out of the pair's scope`); // bj6.200, bj6.306
      const back = recordGuid ? records.get(recordGuid) : undefined;
      // a restore goes back to its record while that is in the collection and claims no role; else a record of its own
      const rec = parent ? parent.recordGuid : back?.collectionGuid === pair.collectionGuid && back.role === null ? back.guid : newRecord(pair.collectionGuid, null, t.title);
      const guid = nextGuid("g");
      const partial = mode === "partial";
      lines.set(guid, {
        guid, recordGuid: rec, parentGuid: parent ? parentGuid : null, isTask: true,
        task: { .../** @type {Task} */ (clone(t)), parent: null, description: partial ? "" : t.description },
        meta: /** @type {Meta | null} */ (clone(meta)), reserved: [],
      });
      hooks.wrote();
      if (partial) throw storeError("create", "partial create");
      if (mode === "lost") throw hooks.lostError();
      return guid;
    },
    async update(guid, changed, expect, parentGuid, pair) {
      const mode = await hooks.enter("update", true);
      const l = lines.get(guid);
      if (!l || !l.isTask || !inScope(l, pair) || !sameTask(seen(l), expect, false)) return "stale";
      const np = parentGuid ? lines.get(parentGuid) : undefined;
      if (parentGuid && !(np?.isTask && inScope(np, pair))) return "stale"; // a new parent out of the pair's scope (bj6.111, bj6.306)
      const kept = l.task.labels.filter((x) => !HASHTAG.test(x)); // a tag that is no label stays on the line, as the adapter keeps it (bj6.283)
      for (const f of FIELDS) if (f !== "parent" && f in changed) /** @type {any} */ (l.task)[f] = clone(/** @type {any} */ (changed)[f]);
      if (changed.labels) l.task.labels = [...changed.labels, ...kept];
      if (parentGuid !== undefined) l.parentGuid = parentGuid;
      if (np) moveTree(l, np.recordGuid);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async setMeta(guid, meta) {
      const mode = await hooks.enter("setMeta", true);
      const l = lines.get(guid);
      if (!l) throw storeError("setMeta", `no line ${guid}`);
      if (meta) l.meta = /** @type {Meta} */ (clone(meta));
      else unlink(l);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
    },
    async park(guid, kind, pair) {
      const mode = await hooks.enter("park", true);
      const l = lines.get(guid);
      if (!l) throw storeError("park", `no line ${guid}`);
      if (pair && !inScope(l, pair)) return "stale"; // moved out of the pair's scope: not its to park (bj6.280)
      if (kind === null) l.reserved = [];
      else {
        if (!l.reserved.includes(kind)) l.reserved.push(kind);
        unlink(l);
      }
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async remove(guid, pair, expect) {
      const mode = await hooks.enter("remove", true);
      const l = lines.get(guid);
      if (!l) throw storeError("remove", `no line ${guid}`);
      if (pair && !inScope(l, pair)) return "stale"; // moved out of the pair's scope: not its to delete (bj6.241)
      if (expect && !sameTask(seen(l), expect, false)) return "stale"; // edited since the listing (thymer-todo-n19)
      for (const c of lines.values()) if (c.parentGuid === guid) c.parentGuid = l.parentGuid;
      lines.delete(guid);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async lease(pair) {
      await hooks.enter("lease", false);
      const r = records.get(roles(pair).target[0] ?? "");
      return r?.lease ? { .../** @type {{ instance: string, until: number }} */ (clone(r.lease)), server: r.server ?? null } : null;
    },
    async setLease(pair, lease) {
      await hooks.enter("setLease", true);
      const r = records.get(roles(pair).target[0] ?? "");
      if (!r) throw storeError("setLease", "target record missing");
      r.lease = /** @type {{ instance: string, until: number } | null} */ (clone(lease));
      hooks.wrote();
    },
    async log(pair, kind, entry) {
      const mode = await hooks.enter("log", true);
      const rec = records.get(roles(pair)[logRole(kind) === "tombstones" ? "tombstones" : "conflicts"][0] ?? "");
      if (!rec) throw storeError("log", `no ${logRole(kind)} record`);
      const id = nextGuid("e");
      rec.entries.push({ id, kind, entry: clone(entry), picked: kind === "tombstone" ? false : null });
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return id;
    },
    async readLog(pair, kind) {
      await hooks.enter("readLog", false);
      return logRecs(pair, kind).flatMap((rec) => rec.entries).filter((e) => e.kind === kind).map((e) => ({ id: e.id, entry: /** @type {any} */ (clone(e.entry)), picked: e.picked, ...(e.incomplete ? { incomplete: e.incomplete } : {}) }));
    },
    async dropLog(pair, kind, ids) {
      await hooks.enter("dropLog", true);
      for (const rec of logRecs(pair, kind)) rec.entries = rec.entries.filter((e) => !ids.includes(e.id));
      hooks.wrote();
    },
    async server(pair) {
      await hooks.enter("server", false);
      return records.get(roles(pair).target[0] ?? "")?.server ?? null;
    },
    async setServer(pair, url) {
      await hooks.enter("setServer", true);
      const r = records.get(roles(pair).target[0] ?? "");
      if (!r) throw storeError("setServer", "target record missing");
      r.server = url;
      hooks.wrote();
    },
    async forgetLinks(pair) {
      await hooks.enter("forgetLinks", true);
      const target = records.get(roles(pair).target[0] ?? "");
      if (target) target.server = FORGETTING;
      for (const l of lines.values()) {
        if (!inScope(l, pair)) continue;
        delete l.known;
        for (const f of l.files ?? []) f.id = null;
        if (l.meta === null || "restores" in l.meta) continue; // a restore mark stays (bj6.250)
        hooks.hit("forgetLine", true); // a fault here stops the call midway, as thymer.js can stop between two lines
        unlink(l);
      }
      for (const e of logRecs(pair, "tombstone").flatMap((r) => r.entries)) if (e.kind === "tombstone") e.entry.vikunjaId = 0;
      for (const r of logRecs(pair, "conflict")) r.entries = r.entries.filter((e) => e.kind !== "conflict");
      if (target) target.server = FORGOTTEN;
      hooks.wrote();
    },
    async roles(pair) {
      await hooks.enter("roles", false);
      return roles(pair);
    },
    /** As the adapter: one read of its own, so the engine must watch `read` as it watches `list` (thymer-todo-df7). @param {Pair} pair */
    async read(pair) {
      await hooks.enter("roles", false);
      const r = roles(pair);
      await hooks.enter("list", false);
      return { roles: r, lines: listed(pair) };
    },
    async ensureRecords(pair, opts = {}) {
      await hooks.enter("ensureRecords", true);
      for (const role of RECORD_ROLES) {
        if (roles(pair)[role].length || (role === "target" && !opts.activate)) continue;
        const guid = newRecord(DATA, role, `Vikunja sync: ${role === "target" ? "state" : role}`);
        Object.assign(/** @type {Rec} */ (records.get(guid)), { claim: pair.collectionGuid, rebuild: role === "target" });
        hooks.wrote();
      }
      return roles(pair);
    },
    async migrate(pair, hold = async () => {}) {
      await hooks.enter("migrate", true);
      for (const role of RECORD_ROLES) {
        for (const old of roleRecords(pair, role).filter((r) => r.collectionGuid === pair.collectionGuid)) {
          if (role === "target") {
            for (const l of [...lines.values()]) {
              if (l.recordGuid !== old.guid || l.parentGuid !== null || !l.isTask) continue;
              await hold();
              moveTree(l, newRecord(pair.collectionGuid, null, l.task.title));
              hooks.wrote();
            }
            await hold();
            // the claim moves with its lease and server; the old record is a plain one now
            const state = newRecord(DATA, role, "Vikunja sync: state");
            Object.assign(/** @type {Rec} */ (records.get(state)), { claim: pair.collectionGuid, lease: old.lease, server: old.server, rebuild: old.rebuild });
            old.role = null;
          } else {
            await hold();
            Object.assign(old, { collectionGuid: DATA, claim: pair.collectionGuid });
          }
          hooks.wrote();
        }
      }
    },
    async pick(pair, kind, id, side) {
      await hooks.enter("pick", true);
      const e = logRecs(pair, kind).flatMap((r) => r.entries).find((x) => x.id === id && x.kind === kind);
      if (!e) throw storeError("pick", "the entry is gone");
      e.picked = side ?? true;
      hooks.wrote();
    },
    async clearRebuild(pair) {
      await hooks.enter("clearRebuild", true);
      const r = records.get(roles(pair).target[0] ?? "");
      if (!r) throw storeError("clearRebuild", "target record missing");
      if (!r.rebuild) return;
      r.rebuild = false;
      hooks.wrote();
    },
  });

  return extend(api, {
    hooks,
    /** @param {Fault | null} f */ fault: (f) => hooks.setFault(f),
    /** @param {string} name */ barrier: (name) => hooks.barrier(name),
    get writes() { return hooks.writes; },
    get calls() { return hooks.calls; },
    set afterWrite(/** @type {(() => void) | null} */ fn) { hooks.afterWrite = fn; },
    /** @param {string} op */ callCount: (op) => hooks.calls.filter((c) => c === op).length,
    resetCounters() { hooks.writes = 0; hooks.calls.length = 0; },
    // ----- test helpers: the user's actions in Thymer -----
    /** @param {string} collectionGuid @param {string | null} [role] @param {string} [title] */
    addRecord(collectionGuid, role = null, title = "") {
      return newRecord(collectionGuid, role, title);
    },
    /** An entry in a log record that `log` does not write to. @param {string} recordGuid @param {"conflict" | "tombstone"} kind @param {any} entry */
    seedEntry(recordGuid, kind, entry) {
      const id = nextGuid("e");
      /** @type {Rec} */ (records.get(recordGuid)).entries.push({ id, kind, entry: clone(entry), picked: kind === "tombstone" ? false : null });
      return id;
    },
    /** @param {string} guid */ deleteRecord(guid) {
      records.delete(guid);
      for (const [g, l] of lines) if (l.recordGuid === guid) lines.delete(g);
    },
    /** @param {string} recordGuid @param {Task} t @param {{ parentGuid?: string | null, meta?: Meta | null, reserved?: ReservedKind[] }} [o] */
    seed(recordGuid, t, o = {}) {
      const guid = nextGuid("g");
      lines.set(guid, { guid, recordGuid, parentGuid: o.parentGuid ?? null, isTask: true, task: { .../** @type {Task} */ (clone(t)) }, meta: /** @type {Meta | null} */ (clone(o.meta ?? null)), reserved: [...(o.reserved ?? [])] });
      return guid;
    },
    /** @param {string} guid */ line: (guid) => lines.get(guid),
    /** The user adds a file line under a task. @param {string} taskGuid @param {string} name @param {string} text @param {{ size?: number }} [o] `size`: what Thymer says, where it differs from the bytes */
    addFileLine(taskGuid, name, text, o = {}) {
      const l = /** @type {Line} */ (lines.get(taskGuid));
      const data = new TextEncoder().encode(text).buffer;
      const guid = nextGuid("f");
      (l.files ??= []).push({ guid, name, size: o.size ?? data.byteLength, mime: "text/plain", data, id: null, blob: nextGuid("b") });
      return guid;
    },
    /** @param {string} taskGuid The task's file lines as [name, stamp]. */
    fileLines: (taskGuid) => (lines.get(taskGuid)?.files ?? []).map((f) => [f.name, f.id]),
    /** @param {string} guid The user deletes a file line. */ deleteFileLine(guid) {
      const at = fileAt(guid);
      if (at) at.line.files = at.line.files?.filter((f) => f !== at.file);
    },
    /** @param {string} guid @param {string} taskGuid The user moves a file line under another task; its stamp goes along. */
    moveFileLine(guid, taskGuid) {
      const at = fileAt(guid);
      if (!at) return;
      at.line.files = at.line.files?.filter((f) => f !== at.file);
      (/** @type {Line} */ (lines.get(taskGuid)).files ??= []).push(at.file);
    },
    /** @param {string} guid @param {Partial<Task>} patch */ edit(guid, patch) {
      const l = lines.get(guid);
      if (l) Object.assign(l.task, clone(patch));
    },
    /** @param {string} guid */ deleteLine(guid) {
      const l = lines.get(guid);
      if (!l) return;
      for (const c of lines.values()) if (c.parentGuid === guid) c.parentGuid = l.parentGuid;
      lines.delete(guid);
    },
    /** @param {string} guid */ loseStatus(guid) {
      const l = lines.get(guid);
      if (l) l.isTask = false;
    },
    /** @param {string} guid @param {string} recordGuid */ moveLine(guid, recordGuid) {
      const l = lines.get(guid);
      if (l) l.recordGuid = recordGuid;
    },
    /** @param {string} guid @param {ReservedKind[]} reserved */ setReserved(guid, reserved) {
      const l = lines.get(guid);
      if (l) l.reserved = [...reserved];
    },
    /** @param {string} guid @param {string | null} parentGuid */ reparent(guid, parentGuid) {
      const l = lines.get(guid);
      if (l) l.parentGuid = parentGuid;
    },
    /** @param {string} guid @param {Meta | null} meta */ pokeMeta(guid, meta) {
      const l = lines.get(guid);
      if (l) l.meta = /** @type {Meta | null} */ (clone(meta));
    },
    /** @param {Pair} pair @param {{ instance: string, until: number } | null} lease */ pokeLease(pair, lease) {
      const r = records.get(roles(pair).target[0] ?? "");
      if (r) r.lease = lease;
    },
    /** @param {Pair} pair @param {string} kind @param {boolean | "local" | "remote" | "both" | null} picked @param {(e: any) => boolean} [which] */
    tick(pair, kind, picked, which = () => true) {
      const rec = records.get(roles(pair)[logRole(kind) === "tombstones" ? "tombstones" : "conflicts"][0] ?? "");
      for (const e of rec?.entries ?? []) if (e.kind === kind && which(e.entry)) e.picked = picked;
    },
    /** A conflict entry whose choice line was never written or was deleted (bj6.204). @param {Pair} pair @param {(e: any) => boolean} [which] */
    breakChoice(pair, which = () => true) {
      const rec = records.get(roles(pair).conflicts[0] ?? "");
      for (const e of rec?.entries ?? []) if (e.kind === "conflict" && which(e.entry)) e.incomplete = true;
    },
    /** Another device's entry in log record `recordGuid`. @param {string} recordGuid @param {string} kind @param {any} entry */
    logTo(recordGuid, kind, entry) {
      const id = nextGuid("e");
      records.get(recordGuid)?.entries.push({ id, kind, entry: clone(entry), picked: kind === "tombstone" ? false : null });
      return id;
    },
    /** @param {Pair} pair @param {string} kind */ entries(pair, kind) {
      return logRecs(pair, kind).flatMap((rec) => rec.entries).filter((e) => e.kind === kind).map((e) => ({ ...e, entry: /** @type {any} */ (clone(e.entry)) }));
    },
    /** @param {Pair} pair */ tasks(pair) {
      return [...lines.values()].filter((l) => l.isTask && inScope(l, pair));
    },
  });
}

/** @param {{ pageSize?: number, tick?: number, composite?: boolean, clock?: number }} [opts] `clock`: the first `updated`, in seconds */
export function fakeRemote(opts = {}) {
  const pageSize = opts.pageSize ?? 50;
  const tick = opts.tick ?? 1;
  const composite = opts.composite ?? true;
  const hooks = new Hooks(false);
  let nextId = 1;
  let clock = opts.clock ?? 1_700_000_000;
  let requests = 0;
  /** @typedef {{ id: number, projectId: number, updated: number, task: Task, markerGuid: string | null, reserved: ReservedKind[], rawDue: string | null, rawStart: string | null, rich?: boolean,
   *   files?: Array<{ id: number, name: string, mime: string, size: number, data: ArrayBuffer }> }} Row */
  /** @type {Map<number, Row>} */ const rows = new Map();

  /** @param {Row} r */ const bump = (r) => { r.updated = clock; clock += tick; };
  /** @param {string | null} d */ const raw = (d) => (d && DATE_ONLY.test(d) ? `${d}T12:00:00Z` : d);
  /** @param {Row} r @returns {RemoteTask} */
  const view = (r) => ({
    id: r.id, projectId: r.projectId, updated: iso(r.updated), task: /** @type {Task} */ ({ ...clone(r.task), labels: r.task.labels.filter((x) => HASHTAG.test(x)) }), // as toRemote reads them
    markerGuid: r.markerGuid, reserved: [...r.reserved],
    attachments: (r.files ?? []).map(({ data, ...a }) => a), // every task row carries them
  });
  let nextFile = 1;
  const api = /** @satisfies {TaskRemote} */ ({
    async download(id, fileId, projectId) {
      await hooks.enter("download", false);
      requests++;
      if (projectId !== undefined && rows.get(id) && rows.get(id)?.projectId !== projectId) return "stale"; // thymer-todo-7y1
      const f = rows.get(id)?.files?.find((x) => x.id === fileId);
      if (!f) throw remoteError("missing");
      return f.data.byteLength > MAX_FILE_BYTES ? null : f.data.slice(0); // the adapter reads no further
    },
    async attach(id, f, projectId) {
      const mode = await hooks.enter("attach", true);
      requests++;
      const r = rows.get(id);
      if (!r) throw remoteError("missing");
      if (r.projectId !== projectId) return "stale"; // thymer-todo-x56
      const file = { id: nextFile++, name: f.name, mime: f.mime, size: f.data.byteLength, data: f.data.slice(0) };
      (r.files ??= []).push(file);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return file.id;
    },
    async detach(id, fileId, projectId) {
      const mode = await hooks.enter("detach", true);
      requests++;
      const r = rows.get(id);
      if (!r) throw remoteError("missing");
      if (r.projectId !== projectId) return "stale"; // thymer-todo-x56
      r.files = r.files?.filter((x) => x.id !== fileId);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async check() {
      await hooks.enter("check", false);
      requests += 2;
      return { result: "ok", version: "v2.8.0", origin: "https://fake.example" };
    },
    async list(projectId, o = {}) {
      await hooks.enter("list", false);
      const all = [...rows.values()].filter((r) => r.projectId === projectId);
      if (o.since === undefined) {
        const pages = Math.max(1, Math.ceil(all.length / pageSize));
        for (let i = 0; i < pages; i++) {
          requests++;
          if (i > 0) hooks.hit("list", false);
        }
        const tasks = all.sort((a, b) => a.id - b.id).map(view);
        return { tasks, maxUpdated: all.length ? iso(Math.max(...all.map((r) => r.updated))) : null, onePage: all.length <= pageSize, needsFull: false };
      }
      const since = Date.parse(o.since) / 1000;
      const seen = new Map();
      let cursor = { u: since, id: -1 };
      let needsFull = false;
      let pages = 0;
      for (;;) {
        requests++;
        pages++;
        if (pages > 1) hooks.hit("list", false);
        const set = all
          .filter((r) => (composite && cursor.id >= 0 ? r.updated > cursor.u || (r.updated === cursor.u && r.id > cursor.id) : r.updated >= cursor.u))
          .sort((a, b) => a.updated - b.updated || a.id - b.id);
        const page = set.slice(0, pageSize);
        if (page.length && page.every((r) => seen.has(r.id))) { needsFull = true; break; }
        for (const r of page) seen.set(r.id, r);
        if (page.length < pageSize) break;
        const last = /** @type {Row} */ (page[page.length - 1]);
        cursor = { u: last.updated, id: last.id };
      }
      const got = [...seen.values()];
      // one full page is one page: the adapter reads the page count, the fake asks once more
      return { tasks: got.map(view), maxUpdated: got.length ? iso(Math.max(...got.map((r) => r.updated))) : null, onePage: got.length <= pageSize, needsFull };
    },
    async get(id) {
      await hooks.enter("get", false);
      requests++;
      const r = rows.get(id);
      if (!r) throw remoteError("missing");
      return view(r);
    },
    async create(projectId, t, markerGuid) {
      const mode = await hooks.enter("create", true);
      requests++;
      const id = nextId++;
      const r = /** @type {Row} */ ({ id, projectId, updated: 0, task: { ...t, labels: [], parent: null }, markerGuid, reserved: [], rawDue: raw(t.due), rawStart: raw(t.start) });
      rows.set(id, r);
      bump(r);
      hooks.wrote();
      if (t.labels.length) {
        await hooks.enter("label", false);
        r.task.labels = [...t.labels];
        bump(r);
      }
      if (t.parent !== null) {
        await hooks.enter("parent", false);
        r.task.parent = t.parent;
        bump(r);
      }
      if (mode === "lost") throw hooks.lostError();
      return id;
    },
    async update(id, changed, expect, markerGuid, projectId, force = false) {
      const mode = await hooks.enter("update", true);
      requests++;
      const r = rows.get(id);
      if (!r) throw remoteError("missing");
      if (projectId !== undefined && r.projectId !== projectId) return "stale"; // bj6.201
      // as the adapter: a marker write alone depends on no field, only on the task not being parked (thymer-todo-jdj)
      if (Object.keys(changed).length === 0 ? r.reserved.some((k) => k !== "unmatched") : !sameTask(comparable(view(r).task, expect), expect, true)) return "stale";
      // as the adapter: a rich description is not rewritten unless forced; every other field is (thymer-todo-7gj)
      const refused = !!r.rich && !force && changed.description !== undefined && changed.description !== r.task.description;
      const before = JSON.stringify([r.task, r.markerGuid]);
      for (const f of ["title", "done", "due", "start", "description", "priority"]) {
        if (!(f in changed) || (f === "description" && refused)) continue;
        /** @type {any} */ (r.task)[f] = /** @type {any} */ (changed)[f];
        if (f === "due") r.rawDue = raw(r.task.due);
        if (f === "start") r.rawStart = raw(r.task.start);
      }
      if (markerGuid !== undefined) r.markerGuid = markerGuid;
      if (JSON.stringify([r.task, r.markerGuid]) !== before) bump(r); // the adapter sends no request for no change
      hooks.wrote();
      if (changed.labels !== undefined) {
        await hooks.enter("label", false);
        r.task.labels = [...changed.labels, ...r.task.labels.filter((x) => !HASHTAG.test(x))]; // kept, as the adapter keeps them
        bump(r);
      }
      if ("parent" in changed) {
        await hooks.enter("parent", false);
        r.task.parent = changed.parent ?? null;
        bump(r);
      }
      if (mode === "lost") throw hooks.lostError();
      return refused ? "refused" : "done";
    },
    async park(id, kind, projectId) {
      const mode = await hooks.enter("park", true);
      requests++;
      const r = rows.get(id);
      if (!r && projectId !== undefined) return "done"; // gone: nothing to park, as the adapter answers (bj6.323)
      if (!r) throw remoteError("missing");
      if (projectId !== undefined && r.projectId !== projectId) return "stale"; // another project's task: not the pair's to park (bj6.201)
      if (kind === null) r.reserved = [];
      else {
        if (!r.reserved.includes(kind)) r.reserved.push(kind);
        r.markerGuid = null;
      }
      bump(r);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    async remove(id, projectId, expect) {
      const mode = await hooks.enter("remove", true);
      requests++;
      const r = rows.get(id);
      if (!r && projectId !== undefined) return "done"; // gone already, as the adapter answers (bj6.256)
      if (!r) throw remoteError("missing");
      if (projectId !== undefined && r.projectId !== projectId) return "stale"; // another project's task: not the pair's to delete (bj6.239)
      if (expect && !sameTask(comparable(view(r).task, expect), expect, true)) return "stale"; // edited since the listing (thymer-todo-n19)
      rows.delete(id);
      hooks.wrote();
      if (mode === "lost") throw hooks.lostError();
      return "done";
    },
    /** @param {(() => Promise<void>) | null} fn */
    onRequest(fn) {
      hooks.before = fn;
    },
  });
  // As the adapter: the hook runs once more after each answer (thymer-todo-hlx).
  for (const [k, f] of Object.entries(api)) {
    if (k !== "onRequest") /** @type {any} */ (api)[k] = async (/** @type {any[]} */ ...a) => {
      const r = await /** @type {any} */ (f)(...a);
      if (hooks.before) await hooks.before();
      return r;
    };
  }

  return extend(api, {
    hooks,
    /** @param {Fault | null} f */ fault: (f) => hooks.setFault(f),
    /** @param {string} name */ barrier: (name) => hooks.barrier(name),
    /** Port calls (and list pages), not HTTP requests: the request budget is measured at `fetch` (vikunja.test.js, G10). */
    get requests() { return requests; },
    get writes() { return hooks.writes; },
    get calls() { return hooks.calls; },
    set afterWrite(/** @type {(() => void) | null} */ fn) { hooks.afterWrite = fn; },
    resetCounters() { requests = 0; hooks.writes = 0; hooks.calls.length = 0; },
    // ----- test helpers: the user's actions in Vikunja -----
    /** @param {number} projectId @param {Task} t @param {{ markerGuid?: string | null, reserved?: ReservedKind[] }} [o] */
    seed(projectId, t, o = {}) {
      const id = nextId++;
      const r = /** @type {Row} */ ({ id, projectId, updated: 0, task: /** @type {Task} */ (clone(t)), markerGuid: o.markerGuid ?? null, reserved: [...(o.reserved ?? [])], rawDue: raw(t.due), rawStart: raw(t.start) });
      rows.set(id, r);
      bump(r);
      return id;
    },
    /** A due date as the server stores it, e.g. "2026-07-15T12:00:00Z" reads back as a date. */
    /** @param {number} id @param {string} due */ seedRawDue(id, due) {
      const r = rows.get(id);
      if (r) {
        r.rawDue = due;
        r.task.due = due.endsWith("T12:00:00Z") ? due.slice(0, 10) : due;
      }
    },
    /** @param {number} id */ rawDue: (id) => rows.get(id)?.rawDue,
    /** @param {number} id */ row: (id) => rows.get(id),
    /** @param {number} id @param {Partial<Task>} patch */ edit(id, patch) {
      const r = rows.get(id);
      if (!r) return;
      Object.assign(r.task, clone(patch));
      bump(r);
    },
    /** @param {number} id */ deleteTask(id) { rows.delete(id); },
    /** The user attaches a file in Vikunja. Whether that moves `updated` is unverified: here it does not. @param {number} id @param {string} name @param {string} text @param {{ size?: number }} [o] */
    addAttachment(id, name, text, o = {}) {
      const r = /** @type {Row} */ (rows.get(id));
      const data = new TextEncoder().encode(text).buffer;
      const file = { id: nextFile++, name, mime: "text/plain", size: o.size ?? data.byteLength, data };
      (r.files ??= []).push(file);
      return file.id;
    },
    /** @param {number} id @param {number} fileId */ removeAttachment(id, fileId) {
      const r = rows.get(id);
      if (r) r.files = r.files?.filter((x) => x.id !== fileId);
    },
    /** The task's attachments as [id, name]. @param {number} id */ attachments: (id) => (rows.get(id)?.files ?? []).map((f) => [f.id, f.name]),
    /** @param {number} id @param {number} projectId */ moveTask(id, projectId) {
      const r = rows.get(id);
      if (r) { r.projectId = projectId; bump(r); }
    },
    /** @param {number} id @param {ReservedKind[]} reserved */ setReserved(id, reserved) {
      const r = rows.get(id);
      if (r) { r.reserved = [...reserved]; bump(r); }
    },
    /** The task's description holds a link, an image or a checklist: an edit is refused unless forced (thymer-todo-7gj). @param {number} id */
    setRich(id) {
      const r = rows.get(id);
      if (r) r.rich = true;
    },
    /** @param {number} projectId */ tasks: (projectId) => [...rows.values()].filter((r) => r.projectId === projectId),
  });
}
