// @ts-check
// Adapter tests against a stand-in of the Thymer SDK objects the adapter calls.
// The stand-in models the recorded Thymer 1.0.20 facts: a fetched
// line is a snapshot (its `props` never show a later write), `delete()` of a line
// with children returns false, line GUIDs survive `move`, records expose `guid`.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTaskStore, recordCollection } from "../src/thymer.js";
import { storeContract } from "./contract.js";
import { audit, FORGOTTEN, newCache, ORPHAN_GRACE_MS, releaseLease, SHOWS_LINES, sync, takeLease } from "../src/engine.js";
import { fakeRemote, task } from "./fakes.js";

/**
 * @typedef {import("../src/engine.js").Task} Task
 * @typedef {import("../src/engine.js").Pair} Pair
 * @typedef {Awaited<ReturnType<typeof world>>} World
 * @typedef {ReturnType<typeof createTaskStore> & {
 *   park(guid: string, kind: any, pair?: Pair): Promise<"done" | "stale">,
 *   remove(guid: string, pair?: Pair, expect?: Task): Promise<"done" | "stale">,
 * }} LooseStore the adapter's own cases also call it without the arguments the port requires (thymer-todo-567a)
 */

const META = "davdittrich.vikunja-sync";
const ROLE = "davdittrich.vikunja-sync.role";
const LEASE = "davdittrich.vikunja-sync.lease";

// ---------------------------------------------------------------- the SDK stand-in

class FakeDateTime {
  /** @param {any} [v] */
  constructor(v) { this.v = v ?? {}; }
  /** @param {number} year @param {number} month @param {number} day */
  static dateOnly(year, month, day) { return new FakeDateTime({ year, month, day }); }
  /** @param {number} year @param {number} month @param {number} day @param {number} hours @param {number} minutes @param {number} seconds */
  static dateAndTime(year, month, day, hours, minutes, seconds) { return new FakeDateTime({ year, month, day, hours, minutes, seconds }); }
  value() { return this.v; }
  getParts() { const { end, ...p } = this.v; return p; }
  /** @param {FakeDateTime | null} e */
  setRangeEnd(e) { this.v = { ...this.v, end: e ? e.value() : undefined }; return this; }
  getRangeEnd() { return this.v.end ? new FakeDateTime(this.v.end) : null; }
}

/** @param {string} type @param {any} text */
const seg = (type, text) => ({ type, text });
/** @param {string} t */
const tx = (t) => seg("text", t);
/** @param {string} t */
const tag = (t) => seg("hashtag", t);
/** Human month (1-12) in, SDK month (0-11) stored: the real DateTime counts months from 0 (bj6.15). @param {number} y @param {number} m @param {number} d */
const day = (y, m, d) => seg("datetime", FakeDateTime.dateOnly(y, m - 1, d).value());

/**
 * @typedef {{ guid: string, rec: string, parent: string | null, type: string, segments: any[], props: Record<string, any>, status: string | null, blob?: any }} Raw
 */

function fakeSdk() {
  let seq = 0;
  const gid = (/** @type {string} */ p) => `${p}${String(++seq).padStart(4, "0")}`;
  /** @type {Array<{ guid: string, name: string, conf: any }>} */ const cols = [];
  /** @type {Map<string, { guid: string, name: string, col: string, kids: Map<string | null, string[]>, values?: Record<string, any> }>} */ const recs = new Map();
  /** @type {Map<string, Raw>} */ const lines = new Map();
  /** @type {Map<string, any>} */ const inject = new Map();
  /** Lines the record lists but data.getLineItem cannot find, as after an undo in the live app (bj6.16). @type {Set<string>} */ const hidden = new Set();
  /** @type {Array<{ op: string, guid: string | null }>} */ const calls = [];
  /** @type {Array<{ guid: string, hadChildren: boolean }>} */ const deletes = [];
  /** @type {Array<{ type: string, parent: string | null, props: any, segments: any }>} */ const created = [];
  /** @type {{ afterMove: null | ((raw: Raw) => void) }} */
  const hooks = { afterMove: null };
  /** Records that something links to. @type {Set<string>} */ const referred = new Set();
  /** Field ids whose writes throw. @type {Set<string>} */ const refused = new Set();
  /** Read counts: a full scan is one getAllRecords; lineSnapshots counts the line views that getLineItems, getLineItem and getTreeContext build (their real cost). */
  const reads = { getAllRecords: 0, getLineItems: 0, getTreeContext: 0, lineSnapshots: 0, parentGuid: 0 };

  /** @param {string} rec @param {string | null} parent */
  const kidsOf = (rec, parent) => {
    const m = /** @type {any} */ (recs.get(rec)).kids;
    if (!m.has(parent)) m.set(parent, []);
    return /** @type {string[]} */ (m.get(parent));
  };
  /** @param {string} rec @param {string | null} parent @returns {string[]} */
  const flat = (rec, parent = null) => kidsOf(rec, parent).flatMap((g) => [g, ...flat(rec, g)]);
  /** @param {string} op @param {string | null} guid @param {() => any} fn */
  const write = (op, guid, fn) => {
    calls.push({ op, guid });
    const inj = inject.get(op);
    if (inj instanceof Error) throw inj;
    if (typeof inj === "function") inj(guid); // it throws for the writes it picks
    else if (inj !== undefined) return inj;
    return fn();
  };
  /** @param {Raw} raw @param {string | null} parent @param {string | null} after */
  const place = (raw, parent, after) => {
    const sibs = kidsOf(raw.rec, parent);
    sibs.splice(after === null ? 0 : sibs.indexOf(after) + 1, 0, raw.guid);
    raw.parent = parent;
  };

  /** @param {Raw} raw @returns {any} */
  function view(raw) {
    const snapshot = Object.keys(raw.props).length ? structuredClone(raw.props) : null;
    const status = raw.status;
    const up = raw.parent ?? raw.rec;
    return {
      // The real SDK reports the record guid as parent_guid of a top-level line (bj6.12), never null.
      // Reading parent_guid counts: a scan over a record's lines is a read of it, however it loops (bj6.305).
      guid: raw.guid, type: raw.type, get parent_guid() { reads.parentGuid++; return up; }, props: snapshot, segments: structuredClone(raw.segments),
      getTaskStatus: () => (raw.type === "task" ? status : null),
      getRecord: () => recObj(raw.rec),
      // As types.d.ts documents it and the live app showed (2026-12-13): read fresh at the call; ancestors from the
      // immediate parent up to the top-level line, descendants depth-first (pre-order). The SDK has no getChildren.
      getTreeContext: async () => {
        reads.getTreeContext++;
        /** @type {string[]} */ const up = [];
        for (let p = raw.parent; p !== null; p = /** @type {Raw} */ (lines.get(p)).parent) up.push(p);
        const down = flat(raw.rec, raw.guid);
        reads.lineSnapshots += up.length + down.length;
        return { ancestors: up.map((g) => view(/** @type {Raw} */ (lines.get(g)))), descendants: down.map((g) => view(/** @type {Raw} */ (lines.get(g)))) };
      },
      setSegments: async (/** @type {any[]} */ s) => write("setSegments", raw.guid, () => { raw.segments = structuredClone(s); return true; }),
      // PluginBlob (types.d.ts): guid, fileName, contentType, fileSize, download()
      getBlob: async () => raw.blob ?? null,
      setBlob: async (/** @type {any} */ b) => write("setBlob", raw.guid, () => { raw.blob = b; return true; }),
      setTaskStatus: async (/** @type {string} */ s) => write("setTaskStatus", raw.guid, () => {
        // false if not a task or an invalid status (types.d.ts)
        if (raw.type !== "task" || !["none", "done", "started", "waiting", "billable", "important", "discuss", "alert", "starred", "canceled"].includes(s)) return false;
        raw.status = s;
        return true;
      }),
      setMetaProperty: async (/** @type {string} */ k, /** @type {any} */ v) => write("setMetaProperty", raw.guid, () => { if (v === null) delete raw.props[k]; else raw.props[k] = v; return true; }),
      delete: async () => write("delete", raw.guid, () => {
        if (lines.get(raw.guid) !== raw) return false; // gone already: the deletion failed (types.d.ts)
        const hadChildren = kidsOf(raw.rec, raw.guid).length > 0;
        deletes.push({ guid: raw.guid, hadChildren });
        if (hadChildren) return false;
        kidsOf(raw.rec, raw.parent).splice(kidsOf(raw.rec, raw.parent).indexOf(raw.guid), 1);
        lines.delete(raw.guid);
        return true;
      }),
      move: async (/** @type {any} */ np, /** @type {any} */ after) => write("move", raw.guid, () => {
        const parent = np === null ? raw.parent : np.type ? np.guid : null;
        const from = raw.rec;
        const to = np === null ? from : np.type ? lines.get(np.guid)?.rec : np.guid;
        // a gone line or target, or an `after` that is no sibling there: the move failed
        if (lines.get(raw.guid) !== raw || !recs.has(to) || (after && !kidsOf(/** @type {string} */ (to), parent).includes(after.guid))) return null;
        const below = flat(from, raw.guid).map((g) => /** @type {Raw} */ (lines.get(g)));
        kidsOf(raw.rec, raw.parent).splice(kidsOf(raw.rec, raw.parent).indexOf(raw.guid), 1);
        if (np) raw.rec = np.type ? /** @type {Raw} */ (lines.get(np.guid)).rec : np.guid; // a move under a line of another record changes the record
        place(raw, parent, after ? after.guid : null);
        // the lines below go along (probed on Thymer desktop, 2026-12-14)
        if (raw.rec !== from) {
          for (const l of below) {
            kidsOf(from, l.parent).splice(0);
            l.rec = raw.rec;
            place(l, l.parent, kidsOf(raw.rec, l.parent).at(-1) ?? null);
          }
        }
        const h = hooks.afterMove;
        hooks.afterMove = null;
        h?.(raw);
        return view(raw);
      }),
    };
  }

  /** A record object lives as long as the app does; its line objects are snapshots. @type {Map<string, any>} */
  const recObjs = new Map();
  /**
   * Record objects fetched before their collection saved its configuration. As the live app showed (thymer-todo-jx4g):
   * the migration loop read no lines through such an object after the save, and the same load still found the record
   * not empty. So its next read gives no lines and later ones do; an object fetched after the save reads right.
   * @type {WeakSet<object>}
   */
  const stale = new WeakSet();
  /** @param {string} guid @returns {any} */
  function recObj(guid) {
    const r = /** @type {any} */ (recs.get(guid));
    if (!recObjs.has(guid)) recObjs.set(guid, makeRec(guid, r));
    return recObjs.get(guid);
  }
  /** @param {string} guid @param {any} r */
  function makeRec(guid, r) {
    const self = {
      guid, getName: () => r.name,
      prop: (/** @type {string} */ name) => (name === "title" ? { set: (/** @type {string} */ v) => write("setTitle", guid, () => { r.name = v; }) } : null),
      // A trashed record and its lines are gone to getRecord and getLineItem (probed on Thymer desktop, 2026-12-14).
      trash: () => write("trash", guid, () => {
        for (const [g, l] of lines) if (l.rec === guid) lines.delete(g);
        recs.delete(guid);
        recObjs.delete(guid);
      }),
      moveToCollection: async (/** @type {any} */ col) => write("moveToCollection", guid, () => { r.col = col.getGuid(); return true; }),
      getBackReferenceRecords: async () => (referred.has(guid) ? [{}] : []),
      // The collection's active fields; a property is read and written by its field id.
      getAllProperties: () => (/** @type {any[]} */ (cols.find((c) => c.guid === r.col)?.conf.fields ?? [])).filter((f) => f.active !== false).map((f) => {
        const put = (/** @type {any} */ v) => write("setValue", guid, () => {
          if (refused.has(f.id)) throw new Error(`refused ${f.id}`);
          r.values = { ...r.values, [f.id]: v };
        });
        return {
          guid: f.id, name: f.label,
          count: () => [r.values?.[f.id] ?? []].flat().length,
          choice: () => r.values?.[f.id] ?? null,
          datetime: () => (r.values?.[f.id] ? new FakeDateTime(structuredClone(r.values[f.id])) : null),
          texts: () => [r.values?.[f.id] ?? []].flat(),
          text: () => [r.values?.[f.id] ?? []].flat()[0] ?? null,
          set: put,
          setChoice: (/** @type {string} */ label) => {
            const c = f.choices?.find((/** @type {any} */ x) => x.label === label);
            if (c) put(c.id);
            return !!c;
          },
        };
      }),
      getLineItems: async (/** @type {boolean} */ expand) => {
        // the real default includes referenced lines (types.d.ts), which the stand-in does not model (thymer-todo-t8n)
        if (expand !== false) throw new Error("references not modelled");
        reads.getLineItems++;
        if (stale.has(self)) {
          stale.delete(self);
          return [];
        }
        const all = flat(guid);
        reads.lineSnapshots += all.length;
        return all.map((g) => view(/** @type {Raw} */ (lines.get(g))));
      },
      createLineItem: async (/** @type {any} */ parent, /** @type {any} */ after, /** @type {string} */ type, /** @type {any} */ segments, /** @type {any} */ props) =>
        write("createLineItem", null, () => {
          created.push({ type, parent: parent ? parent.guid : null, props, segments });
          /** @type {Raw} */
          const raw = { guid: gid("g"), rec: guid, parent: null, type, segments: structuredClone(segments ?? []), props: structuredClone(props ?? {}), status: type === "task" ? "none" : null };
          lines.set(raw.guid, raw);
          place(raw, parent ? parent.guid : null, after ? after.guid : null);
          return view(raw);
        }),
    };
    return self;
  }

  /** A collection object keeps the configuration it was made with, also after its own save (src/thymer.js, dataCollection).
   * @param {{ guid: string, name: string, conf: any }} c */
  const colObj = (c, seen = c.conf) => ({
    getGuid: () => c.guid, getName: () => c.conf.name ?? c.name,
    getConfiguration: () => structuredClone(seen),
    saveConfiguration: async (/** @type {any} */ conf) => write("saveConfiguration", c.guid, () => {
      c.conf = structuredClone(conf);
      for (const [g, o] of recObjs) {
        if (recs.get(g)?.col !== c.guid) continue;
        stale.add(o);
        recObjs.delete(g);
      }
      return true;
    }),
    getAllRecords: async () => (reads.getAllRecords++, [...recs.values()]).filter((r) => r.col === c.guid).map((r) => recObj(r.guid)),
    createRecord: (/** @type {string} */ name) => write("createRecord", c.guid, () => {
      const g = gid("r");
      recs.set(g, { guid: g, name, col: c.guid, kids: new Map() });
      return g;
    }),
  });

  /** @param {string} fileName @param {string} contentType @param {ArrayBuffer} bytes @param {number} [fileSize] the size is a client's hint */
  const blob = (fileName, contentType, bytes, fileSize = bytes.byteLength) => ({ guid: gid("b"), fileName, contentType, fileSize, download: async () => bytes.slice(0) });

  const data = {
    uploadBlob: async (/** @type {File} */ f) => {
      const bytes = await f.arrayBuffer();
      return write("uploadBlob", null, () => blob(f.name, f.type, bytes));
    },
    getAllCollections: async () => cols.map((c) => colObj(c)),
    createCollection: async () => write("createCollection", null, () => {
      const c = { guid: gid("c"), name: "New collection", conf: { custom: {} } };
      cols.push(c);
      return colObj(c);
    }),
    getRecord: (/** @type {string} */ g) => (recs.has(g) ? recObj(g) : null),
    getLineItem: async (/** @type {string} */ g) => { const r = lines.get(g); if (!r || hidden.has(g)) return null; reads.lineSnapshots++; return view(r); },
  };

  return {
    sdk: { data, DateTime: FakeDateTime },
    data, calls, deletes, created, hooks, reads,
    /** @param {string} op @param {any} v  false or null makes the setter fail; an Error makes it throw; undefined clears */
    inject: (op, v) => (v === undefined ? inject.delete(op) : inject.set(op, v)),
    reset: () => { calls.length = 0; deletes.length = 0; created.length = 0; },
    /** @param {string} guid */ addCollection(guid) { cols.push({ guid, name: guid, conf: { custom: {} } }); },
    /** The collections marked as plugin data. */ dataCollections: () => cols.filter((c) => c.conf.custom?.vikunjaSyncData === true),
    /** @param {string} rec */ colOf: (rec) => recs.get(rec)?.col,
    /** @param {string} guid */ hide(guid) { hidden.add(guid); },
    /** Another device deletes the line. @param {string} guid */ vanish(guid) {
      const l = /** @type {Raw} */ (lines.get(guid));
      kidsOf(l.rec, l.parent).splice(kidsOf(l.rec, l.parent).indexOf(guid), 1);
      lines.delete(guid);
    },
    /** PluginRecord.moveToCollection (types.d.ts), done by the user. @param {string} rec @param {string} col */ moveRecord(rec, col) { /** @type {any} */ (recs.get(rec)).col = col; },
    /** @param {string} col @param {string} [name] */ addRecord(col, name = "rec") { const g = gid("r"); recs.set(g, { guid: g, name, col, kids: new Map() }); return g; },
    /** @param {string} rec @param {{ type?: string, segments?: any[], status?: string | null, parent?: string | null, props?: Record<string, any> }} [o] */
    addLine(rec, o = {}) {
      const type = o.type ?? "task";
      /** @type {Raw} */
      const raw = { guid: gid("g"), rec, parent: null, type, segments: structuredClone(o.segments ?? [tx("t")]), props: structuredClone(o.props ?? {}), status: type === "task" ? (o.status ?? "none") : null };
      lines.set(raw.guid, raw);
      const sibs = kidsOf(rec, o.parent ?? null);
      place(raw, o.parent ?? null, sibs.at(-1) ?? null);
      return raw.guid;
    },
    /** The user drops a file under a line. @param {string} rec @param {string | null} parent @param {string} name @param {string} text @param {{ type?: string, size?: number }} [o] */
    addFile(rec, parent, name, text, o = {}) {
      const guid = this.addLine(rec, { type: o.type ?? "file", parent, segments: [] });
      /** @type {Raw} */ (lines.get(guid)).blob = blob(name, "text/plain", new TextEncoder().encode(text).buffer, o.size);
      return guid;
    },
    /** The user puts another file on a file line (setBlob); its meta stays. @param {string} guid @param {string} name @param {string} text */
    replaceBlob(guid, name, text) {
      /** @type {Raw} */ (lines.get(guid)).blob = blob(name, "text/plain", new TextEncoder().encode(text).buffer);
    },
    /** The user moves a line, with the lines below it, to the end of another record. @param {string} guid @param {string} rec */
    moveLine(guid, rec) {
      const raw = /** @type {Raw} */ (lines.get(guid));
      const below = flat(raw.rec, guid);
      const tree = below.map((g) => [g, /** @type {Raw} */ (lines.get(g)).parent]);
      kidsOf(raw.rec, raw.parent).splice(kidsOf(raw.rec, raw.parent).indexOf(guid), 1);
      raw.rec = rec;
      place(raw, null, kidsOf(rec, null).at(-1) ?? null);
      for (const [g, p] of tree) {
        const l = /** @type {Raw} */ (lines.get(/** @type {string} */ (g)));
        l.rec = rec;
        place(l, /** @type {string} */ (p), kidsOf(rec, /** @type {string} */ (p)).at(-1) ?? null);
      }
    },
    /** The user links to a record from elsewhere. @param {string} rec */ refer(rec) { referred.add(rec); },
    /** Thymer refuses writes of these fields; none: writes work again. @param {...string} ids */ refuse(...ids) {
      refused.clear();
      for (const id of ids) refused.add(id);
    },
    /** The user drags a line to the top of its level. @param {string} guid */ toTop(guid) {
      const raw = /** @type {Raw} */ (lines.get(guid));
      const sibs = kidsOf(raw.rec, raw.parent);
      sibs.splice(sibs.indexOf(guid), 1);
      sibs.unshift(guid);
    },
    /** @param {string} col The collection's configuration, as it is now. */ conf: (col) => /** @type {any} */ (cols.find((c) => c.guid === col)).conf,
    /** @param {string} rec @param {string} field @param {any} v The user sets a field of a record. */ setValue(rec, field, v) { const r = /** @type {any} */ (recs.get(rec)); r.values = { ...r.values, [field]: v }; },
    /** @param {string} rec */ values: (rec) => recs.get(rec)?.values ?? {},
    /** @param {string} guid */ raw: (guid) => /** @type {Raw} */ (lines.get(guid)),
    /** @param {string} rec The record's name; undefined once it is trashed. */ name: (rec) => recs.get(rec)?.name,
    /** @param {string} rec @param {string} name The user renames a record. */ rename(rec, name) { /** @type {any} */ (recs.get(rec)).name = name; },
    /** @param {string} rec @param {string | null} [parent] */ kids: (rec, parent = null) => [...kidsOf(rec, parent)],
    /** @param {string} rec @param {string} role @param {number} [projectId] */
    claim(rec, role, projectId = 1) { return this.addLine(rec, { type: "text", props: { [ROLE]: JSON.stringify({ role, projectId }) } }); },
  };
}

/** @param {{ noTarget?: boolean }} [o] */
async function world(o = {}) {
  const t = fakeSdk();
  t.addCollection("C1");
  t.addCollection("C2");
  const store = /** @type {LooseStore} */ (createTaskStore(/** @type {any} */ (t.sdk)));
  /** @type {Pair} */
  const pair = { id: "p", collectionGuid: "C1", projectId: 1, deleteMode: "flag", prefer: "none", active: true };
  await store.ensureRecords(pair, o.noTarget ? {} : { activate: true });
  const roles = await store.roles(pair);
  // `target`: a record of the pair's collection to put lines in; `state`: the record that claims the target role
  const target = t.addRecord("C1", "Inbox");
  return { t, store, pair, target, state: /** @type {string} */ (roles.target[0]), top: () => t.kids(target), conflicts: /** @type {string} */ (roles.conflicts[0]), tombstones: /** @type {string} */ (roles.tombstones[0]) };
}

/** @param {World} w @param {string} guid */
const row = async (w, guid) => /** @type {any} */ ((await w.store.list(w.pair)).find((l) => l.guid === guid));
/** @param {World} w @param {string} guid */
const cur = async (w, guid) => (await row(w, guid)).task;
/** @param {any} e @param {string} cls */
const isStore = (e, cls = "store") => typeof e === "object" && e !== null && e.class === cls && typeof e.op === "string" && typeof e.message === "string";
/** @param {World} w @param {string} guid */
const segs = (w, guid) => w.t.raw(guid).segments;
/** A log line as an older build wrote it, ticked: a task line, done. @param {World} w @param {string} guid */
const oldTick = (w, guid) => Object.assign(w.t.raw(guid), { type: "task", status: "done" });
/** @param {World} w @param {string} guid */
const writesTo = (w, guid) => w.t.calls.filter((c) => c.guid === guid).map((c) => c.op);

describe("Thymer adapter: reading", () => {
  it("title joins text, bold, italic, code, link and ref segments; dates and hashtags are not title", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("Pay "), seg("bold", "the"), tx("  "), seg("italic", "rent"), tx(" "), seg("code", "now"), tx(" "), seg("link", "https://x.io"), tx(" "), seg("ref", { guid: "rr", title: "Flat" }), seg("mention", "u1"), day(2026, 3, 1), tag("#home")] });
    const t = await cur(w, g);
    assert.equal(t.title, "Pay the rent now https://x.io Flat");
    assert.equal(t.due, "2026-03-01");
    assert.deepEqual(t.labels, ["home"]);
    assert.equal(t.parent, null);
  });

  it("the first datetime is due; later ones are ignored", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("a "), day(2026, 3, 1), tx(" "), day(2026, 4, 1)] });
    const t = await cur(w, g);
    assert.equal(t.due, "2026-03-01");
    assert.equal(t.start, null);
  });

  it("a range gives start and due", async () => {
    const w = await world();
    const range = new FakeDateTime({ year: 2026, month: 2, day: 1 }).setRangeEnd(FakeDateTime.dateOnly(2026, 2, 5)).value();
    const g = w.t.addLine(w.target, { segments: [tx("a "), seg("datetime", range)] });
    const t = await cur(w, g);
    assert.equal(t.start, "2026-03-01");
    assert.equal(t.due, "2026-03-05");
  });

  it("a date with a time reads as a UTC date-time to the second", async () => {
    const w = await world();
    const v = FakeDateTime.dateAndTime(2026, 2, 1, 15, 30, 0).value();
    const g = w.t.addLine(w.target, { segments: [tx("a "), seg("datetime", v)] });
    assert.equal((await cur(w, g)).due, new Date(2026, 2, 1, 15, 30, 0).toISOString().replace(".000Z", "Z"));
  });

  it("bj6.142: a time of exactly 12:00 UTC reads as its date, as Vikunja reads it back, so no run writes a date over it", async () => {
    const w = await world();
    const noon = new Date(Date.UTC(2026, 2, 1, 12)); // local parts of that instant, in whatever zone the test runs
    const v = FakeDateTime.dateAndTime(noon.getFullYear(), noon.getMonth(), noon.getDate(), noon.getHours(), noon.getMinutes(), noon.getSeconds()).value();
    const g = w.t.addLine(w.target, { segments: [tx("a "), seg("datetime", v)] });
    assert.equal((await cur(w, g)).due, "2026-03-01");
  });

  it("January and December dates keep their day, in both directions (bj6.15)", async () => {
    const w = await world();
    /** @type {Array<[number, number, string]>} */
    const cases = [[1, 15, "2026-01-15"], [12, 30, "2026-12-30"]];
    for (const [m, d, iso] of cases) {
      const g = w.t.addLine(w.target, { segments: [tx("a "), day(2026, m, d)] });
      assert.equal((await cur(w, g)).due, iso);
      const made = await w.store.create(w.pair, task({ title: `b${m}`, due: iso }), { v: 1, vikunjaId: m, base: task() }, null);
      assert.deepEqual(w.t.raw(made).segments.find((s) => s.type === "datetime")?.text, FakeDateTime.dateOnly(2026, m - 1, d).value());
    }
  });

  it("bj6.141: create with null meta stores no meta property, not the string null", async () => {
    const w = await world();
    const g = await w.store.create(w.pair, task({ title: "U" }), null, null);
    assert.equal(META in w.t.raw(g).props, false);
    assert.equal((await row(w, g)).meta, null);
  });

  it("hashtags are labels; reserved tags are not", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("a "), tag("#Home"), tx(" "), tag("#vikunja-deleted"), tag("#a/b")] });
    const l = await row(w, g);
    assert.deepEqual(l.task.labels, ["a/b", "home"]);
    assert.deepEqual(l.reserved, ["deleted"]);
  });

  it("bj6.36: Vikunja's reserved names are no labels in any case, and a relabel keeps them", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("a "), tag("#Thymer-Moved"), tx(" "), tag("#thymer-unmatched"), tx(" "), tag("#home")] });
    const l = await row(w, g);
    assert.deepEqual(l.task.labels, ["home"]);
    assert.deepEqual(l.reserved, []);
    await w.store.update(g, { labels: ["new"] }, l.task, undefined, w.pair);
    assert.deepEqual(segs(w, g), [tx("a "), tag("#Thymer-Moved"), tx(" "), tag("#thymer-unmatched"), tx(" "), tag("#new")]);
  });

  it("done and canceled read as done; other statuses as not done; lines without a task status are skipped", async () => {
    const w = await world();
    const gs = ["none", "done", "canceled", "started", "important"].map((status) => w.t.addLine(w.target, { status }));
    w.t.addLine(w.target, { type: "text", segments: [tx("note")] });
    w.t.addLine(w.target, { type: "heading", segments: [tx("h")] });
    const l = (await w.store.list(w.pair)).filter((x) => gs.includes(x.guid));
    assert.deepEqual(l.map((x) => x.task.done), [false, true, true, false, false]);
    assert.equal((await w.store.list(w.pair)).length, 5);
  });

  it("description is the plain leaf note lines directly under the task", async () => {
    const w = await world();
    const g = w.t.addLine(w.target);
    w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("line "), seg("bold", "1")] });
    w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("line 2")] });
    w.t.addLine(w.target, { parent: g, segments: [tx("a sub task")] });
    const group = w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("group")] });
    w.t.addLine(w.target, { type: "text", parent: group, segments: [tx("deep")] });
    w.t.addLine(w.target, { type: "image", parent: g, segments: [] });
    assert.equal((await cur(w, g)).description, "line 1\nline 2");
  });

  it("parentGuid is the nearest ancestor task line", async () => {
    const w = await world();
    const a = w.t.addLine(w.target);
    const group = w.t.addLine(w.target, { type: "text", parent: a });
    const b = w.t.addLine(w.target, { parent: group });
    const c = w.t.addLine(w.target, { parent: a });
    const top = w.t.addLine(w.target);
    const l = await w.store.list(w.pair);
    const p = (/** @type {string} */ g) => l.find((x) => x.guid === g)?.parentGuid;
    assert.equal(p(b), a);
    assert.equal(p(c), a);
    assert.equal(p(a), null);
    assert.equal(p(top), null);
    assert.equal(l.find((x) => x.guid === a)?.recordGuid, w.target);
  });

  it("bj6.112: a parent cycle of plain lines above a task still lists (bounded walk)", async () => {
    const w = await world();
    const x = w.t.addLine(w.target, { type: "text" });
    const t = w.t.addLine(w.target, { parent: x });
    const y = w.t.addLine(w.target, { type: "text" });
    w.t.raw(x).parent = y;
    w.t.raw(y).parent = x;
    let reads = 0;
    // runaway trap: an unbounded walk reads `type` forever; fail instead of hanging
    for (const g of [x, y]) Object.defineProperty(w.t.raw(g), "type", { get() { if (++reads > 10000) throw new Error("unbounded walk"); return "text"; } });
    const l = await w.store.list(w.pair);
    assert.equal(l.find((r) => r.guid === t)?.parentGuid, null);
    assert.ok(reads <= 10000);
  });

  it("meta is parsed from the line's property; broken meta reads as none", async () => {
    const w = await world();
    const base = task({ title: "b" });
    const ok = w.t.addLine(w.target, { props: { [META]: JSON.stringify({ v: 1, vikunjaId: 9, base }) } });
    const bad = w.t.addLine(w.target, { props: { [META]: "{nope" } });
    const wrong = w.t.addLine(w.target, { props: { [META]: JSON.stringify({ v: "1", vikunjaId: 9, base }) } });
    const noBase = w.t.addLine(w.target, { props: { [META]: JSON.stringify({ v: 1, vikunjaId: 9 }) } });
    assert.deepEqual((await row(w, ok)).meta, { v: 1, vikunjaId: 9, base });
    for (const g of [bad, wrong, noBase]) assert.equal((await row(w, g)).meta, null);
  });

  it("meta is read from freshly fetched lines: a later write shows, an earlier snapshot does not", async () => {
    const w = await world();
    const t = task();
    const guid = await w.store.create(w.pair, t, { v: 1, vikunjaId: 1, base: t }, null);
    const snapshot = (await w.t.data.getLineItem(guid));
    assert.equal((await row(w, guid)).meta.vikunjaId, 1);
    await w.store.setMeta(guid, { v: 1, vikunjaId: 2, base: t });
    assert.equal(JSON.parse(snapshot.props[META]).vikunjaId, 1, "the stand-in keeps the recorded stale-object behaviour");
    assert.equal((await row(w, guid)).meta.vikunjaId, 2);
    await w.store.setMeta(guid, { v: 1, vikunjaId: 3, base: t });
    assert.equal((await row(w, guid)).meta.vikunjaId, 3);
  });

  it("scope: other collections, log records and the reserved lines are not listed; other records of the collection are", async () => {
    const w = await world();
    const mine = w.t.addLine(w.target);
    const other = w.t.addRecord("C1");
    const inOther = w.t.addLine(other);
    const foreign = w.t.addLine(w.t.addRecord("C2"));
    const inLog = w.t.addLine(w.conflicts);
    const inTomb = w.t.addLine(w.tombstones);
    const strayLog = w.t.addRecord("C1");
    w.t.claim(strayLog, "tombstones", 99);
    const inStray = w.t.addLine(strayLog);
    const guids = (await w.store.list(w.pair)).map((l) => l.guid);
    assert.deepEqual(guids.sort(), [mine, inOther].sort());
    for (const g of [foreign, inLog, inTomb, inStray]) assert.ok(!guids.includes(g));
  });
});

describe("Thymer adapter: lines the SDK lists but cannot look up, and blank lines (bj6.16, bj6.17)", () => {
  it("a line that the record lists but getLineItem misses is still found by every operation", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    w.t.hide(g);
    assert.equal(await w.store.locate(w.pair, g), "in-scope");
    assert.equal(await w.store.update(g, { title: "B" }, await cur(w, g), undefined, w.pair), "done");
    await w.store.park(g, "deleted");
    await w.store.remove(g);
    assert.equal(w.t.raw(g), undefined);
    assert.equal(await w.store.locate(w.pair, g), "gone");
  });

  it("a blank unlinked line is no task yet; a blank linked line keeps its last title", async () => {
    const w = await world();
    const blank = w.t.addLine(w.target, { segments: [] });
    const linked = w.t.addLine(w.target, { segments: [], props: { [META]: JSON.stringify({ v: 1, vikunjaId: 5, base: task({ title: "Kept" }) }) } });
    const rows = await w.store.list(w.pair);
    assert.equal(rows.find((r) => r.guid === blank), undefined);
    assert.equal(rows.find((r) => r.guid === linked)?.task.title, "Kept");
  });
});

describe("Thymer adapter: titled links (bj6.53)", () => {
  it("a linkobj segment is part of the title, and a linkobj-only line is listed", async () => {
    const w = await world();
    const mixed = w.t.addLine(w.target, { segments: [tx("See "), seg("linkobj", { link: "https://x.io", title: "docs" })] });
    const only = w.t.addLine(w.target, { segments: [seg("linkobj", { link: "https://x.io", title: "docs" })] });
    const rows = await w.store.list(w.pair);
    assert.equal(rows.find((r) => r.guid === mixed)?.task.title, "See docs");
    assert.equal(rows.find((r) => r.guid === only)?.task.title, "docs");
  });
});

describe("Thymer adapter: lookups of lines the SDK misses scan once per run (bj6.59)", () => {
  /** 5 collections x 10 records (plus the 3 role records in the data collection and the Inbox of `world`). */
  async function wide() {
    const w = await world();
    for (const c of ["C3", "C4", "C5"]) w.t.addCollection(c);
    for (const c of ["C1", "C2", "C3", "C4", "C5"]) for (let i = 0; i < 10; i++) w.t.addLine(w.t.addRecord(c));
    return w;
  }

  it("10 misses read the workspace once: getAllRecords <= 6 (one per collection), getLineItems <= 54 (one per record)", async () => {
    const w = await wide();
    w.t.reads.getAllRecords = 0;
    w.t.reads.getLineItems = 0;
    for (let i = 0; i < 10; i++) assert.equal(await w.store.locate(w.pair, `nope${i}`), "gone");
    assert.ok(w.t.reads.getAllRecords <= 6, `getAllRecords ${w.t.reads.getAllRecords}`);
    assert.ok(w.t.reads.getLineItems <= 54, `getLineItems ${w.t.reads.getLineItems}`);
  });

  it("the scan covers every collection: a hidden line of another collection is elsewhere, of this one in-scope", async () => {
    const w = await wide();
    const other = w.t.addLine(w.t.addRecord("C4"));
    const mine = w.t.addLine(w.target);
    w.t.hide(other);
    w.t.hide(mine);
    assert.equal(await w.store.locate(w.pair, other), "elsewhere");
    assert.equal(await w.store.locate(w.pair, mine), "in-scope");
  });

  it("a second list() rebuilds the map: a line deleted since is gone, not read from stale data", async () => {
    const w = await world();
    const g = w.t.addLine(w.target);
    w.t.hide(g);
    assert.equal(await w.store.locate(w.pair, g), "in-scope");
    const view = (await w.t.data.getRecord(w.target).getLineItems(false)).find((/** @type {any} */ l) => l.guid === g);
    assert.equal(await view.delete(), true);
    await w.store.list(w.pair);
    assert.equal(await w.store.locate(w.pair, g), "gone");
  });
});

describe("Thymer adapter: update", () => {
  it("a title change rewrites only the title segments; dates, hashtags and reserved tags stay", async () => {
    const w = await world();
    const when = day(2026, 3, 1);
    const g = w.t.addLine(w.target, { segments: [tx("Pay "), seg("bold", "rent"), tx(" "), when, tx(" "), tag("#home"), tag("#vikunja-moved")] });
    assert.equal(await w.store.update(g, { title: "Pay landlord" }, await cur(w, g), undefined, w.pair), "done");
    assert.deepEqual(segs(w, g), [tx("Pay landlord "), when, tx(" "), tag("#home"), tag("#vikunja-moved")]);
  });

  it("a title change on a line with no title segment puts the title first", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tag("#x")], props: { [META]: JSON.stringify({ v: 1, vikunjaId: 5, base: task({ title: "Old", labels: ["x"] }) }) } }); // linked: a blank unlinked line is not listed (bj6.17)
    await w.store.update(g, { title: "A" }, await cur(w, g), undefined, w.pair);
    assert.deepEqual(segs(w, g), [tx("A "), tag("#x")]);
  });

  it("only changed fields are written: a description change leaves the line's segments and status alone", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A "), seg("bold", "b"), tag("#x")], status: "started" });
    const before = structuredClone(segs(w, g));
    w.t.reset();
    assert.equal(await w.store.update(g, { description: "n" }, await cur(w, g), undefined, w.pair), "done");
    assert.deepEqual(segs(w, g), before);
    assert.deepEqual(writesTo(w, g), []);
    assert.equal(w.t.raw(g).status, "started");
  });

  it("a due date replaces the datetime segment, is appended when none exists, and is removed on null", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A"), tag("#x")] });
    await w.store.update(g, { due: "2026-04-02" }, await cur(w, g), undefined, w.pair);
    assert.deepEqual(segs(w, g), [tx("A"), tag("#x"), tx(" "), day(2026, 4, 2)]);
    assert.equal((await cur(w, g)).due, "2026-04-02");
    await w.store.update(g, { due: "2026-05-03" }, await cur(w, g), undefined, w.pair);
    assert.deepEqual(segs(w, g), [tx("A"), tag("#x"), tx(" "), day(2026, 5, 3)]);
    await w.store.update(g, { due: null }, await cur(w, g), undefined, w.pair);
    assert.deepEqual(segs(w, g), [tx("A"), tag("#x")]);
  });

  it("start and due together are written as a range, with a time as local time", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    await w.store.update(g, { start: "2026-03-01", due: "2026-03-05" }, await cur(w, g), undefined, w.pair);
    const t = await cur(w, g);
    assert.equal(t.start, "2026-03-01");
    assert.equal(t.due, "2026-03-05");
    const iso = new Date(2026, 5, 7, 8, 9, 10).toISOString().replace(".000Z", "Z");
    await w.store.update(g, { start: null, due: iso }, t, undefined, w.pair);
    const u = await cur(w, g);
    assert.equal(u.due, iso);
    assert.equal(u.start, null);
  });

  it("labels: removed tags go, new tags are appended, reserved tags stay", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A"), tx(" "), tag("#old"), tx(" "), tag("#keep"), tag("#vikunja-moved"), tag("#vikunja-duplicate")] });
    await w.store.update(g, { labels: ["keep", "new"] }, await cur(w, g), undefined, w.pair);
    assert.deepEqual(segs(w, g), [tx("A"), tx(" "), tag("#keep"), tag("#vikunja-moved"), tag("#vikunja-duplicate"), tx(" "), tag("#new")]);
    const l = await row(w, g);
    assert.deepEqual(l.task.labels, ["keep", "new"]);
    assert.deepEqual(l.reserved, ["moved", "duplicate"]);
  });

  it("status: done sets done; not done sets none; another local status is kept", async () => {
    const w = await world();
    const a = w.t.addLine(w.target);
    await w.store.update(a, { done: true }, await cur(w, a), undefined, w.pair);
    assert.equal(w.t.raw(a).status, "done");
    await w.store.update(a, { done: false }, await cur(w, a), undefined, w.pair);
    assert.equal(w.t.raw(a).status, "none");
    const b = w.t.addLine(w.target, { status: "canceled" });
    await w.store.update(b, { done: false }, await cur(w, b), undefined, w.pair);
    assert.equal(w.t.raw(b).status, "none");
    const c = w.t.addLine(w.target, { status: "started" });
    w.t.reset();
    assert.equal(await w.store.update(c, { done: false }, await cur(w, c), undefined, w.pair), "done");
    assert.equal(w.t.raw(c).status, "started");
    assert.ok(!writesTo(w, c).includes("setTaskStatus"));
    const d = w.t.addLine(w.target, { status: "important" });
    await w.store.update(d, { done: true }, await cur(w, d), undefined, w.pair);
    assert.equal(w.t.raw(d).status, "done");
  });

  it("description: changed lines are rewritten, new ones are appended, extra ones are deleted; other children stay", async () => {
    const w = await world();
    const g = w.t.addLine(w.target);
    const n1 = w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("one")] });
    const n2 = w.t.addLine(w.target, { type: "text", parent: g, segments: [seg("bold", "two")] });
    const sub = w.t.addLine(w.target, { parent: g, segments: [tx("sub task")] });
    const img = w.t.addLine(w.target, { type: "image", parent: g, segments: [] });
    w.t.reset();
    assert.equal(await w.store.update(g, { description: "one\nTWO\nthree" }, await cur(w, g), undefined, w.pair), "done");
    assert.deepEqual(writesTo(w, n1), [], "an unchanged line is not written");
    assert.deepEqual(segs(w, n2), [tx("TWO")]);
    assert.equal((await cur(w, g)).description, "one\nTWO\nthree");
    const kids = w.t.kids(w.target, g);
    assert.ok(kids.includes(sub) && kids.includes(img));
    assert.equal(kids.length, 5);
    await w.store.update(g, { description: "one" }, await cur(w, g), undefined, w.pair);
    assert.equal((await cur(w, g)).description, "one");
    await w.store.update(g, { description: "" }, await cur(w, g), undefined, w.pair);
    assert.equal((await cur(w, g)).description, "");
    assert.deepEqual(w.t.kids(w.target, g), [sub, img]);
    assert.deepEqual(w.t.deletes.filter((d) => d.hadChildren), []);
  });

  it("reparenting: under a task line, back to the top level; the GUID survives", async () => {
    const w = await world();
    const p = w.t.addLine(w.target);
    const first = w.t.addLine(w.target, { parent: p });
    const g = w.t.addLine(w.target);
    const last = w.t.addLine(w.target);
    assert.equal(await w.store.update(g, {}, await cur(w, g), p, w.pair), "done");
    assert.deepEqual(w.t.kids(w.target, p), [first, g]);
    assert.equal((await row(w, g)).parentGuid, p);
    assert.equal(await w.store.update(g, {}, await cur(w, g), null, w.pair), "done");
    assert.deepEqual(w.top(), [p, last, g]);
    assert.equal((await row(w, g)).parentGuid, null);
    w.t.reset();
    await w.store.update(g, { title: "x" }, await cur(w, g), undefined, w.pair);
    assert.ok(!writesTo(w, g).includes("move"), "no parent argument, no move");
  });

  it("bj6.111: a parent that lost its task status after list, or a log-record line, is stale: no move", async () => {
    const w = await world();
    const p = w.t.addLine(w.target);
    const c = w.t.addLine(w.target);
    const expect = await cur(w, c);
    w.t.raw(p).status = null;
    w.t.reset();
    assert.equal(await w.store.update(c, {}, expect, p, w.pair), "stale");
    assert.equal((await row(w, c)).parentGuid, null);
    assert.ok(!writesTo(w, c).includes("move"));
    // history entries are text lines; conflict and tombstone entries are task lines, so the status check does not see them
    const id = await w.store.log(w.pair, "history", { guid: "g1", vikunjaId: 3, field: "title", local: "a", remote: "b" });
    w.t.reset();
    assert.equal(await w.store.update(c, {}, expect, id, w.pair), "stale");
    assert.ok(!writesTo(w, c).includes("move"));
  });

  it("bj6.111: a parent in a log record or in another collection is out of scope: stale, no move; a move into another record of the collection still works", async () => {
    const w = await world();
    const c = w.t.addLine(w.target);
    const expect = await cur(w, c);
    // a conflict entry is a task line, so only the record's claim shows it is out of scope
    const entry = await w.store.log(w.pair, "conflict", { guid: "g1", vikunjaId: 3, field: "title", local: "a", remote: "b" });
    const away = w.t.addLine(w.t.addRecord("C2"));
    w.t.reset();
    assert.equal(await w.store.update(c, {}, expect, entry, w.pair), "stale");
    assert.equal(await w.store.update(c, {}, expect, away, w.pair), "stale");
    assert.ok(!writesTo(w, c).includes("move"));
    assert.deepEqual(w.top(), [c]);
    const other = w.t.addRecord("C1");
    const p = w.t.addLine(other);
    assert.equal(await w.store.update(c, {}, expect, p, w.pair), "done");
    assert.deepEqual(w.t.kids(other, p), [c]);
  });

  it("bj6.100: a note edited or added between list and update makes the update stale; the user's note stays", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const n = w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("one")] });
    const seen = await cur(w, g);
    w.t.raw(n).segments = [tx("user edit")];
    w.t.reset();
    assert.equal(await w.store.update(g, { description: "engine" }, seen, undefined, w.pair), "stale");
    assert.deepEqual(w.t.calls, []);
    assert.deepEqual(segs(w, n), [tx("user edit")]);
    const seen2 = await cur(w, g);
    const added = w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("two")] });
    assert.equal(await w.store.update(g, { description: "engine" }, seen2, undefined, w.pair), "stale");
    assert.deepEqual(w.t.calls, []);
    assert.deepEqual(w.t.kids(w.target, g), [n, added]);
  });

  it("bj6.100: updates read only the line's own tree: snapshots per update do not grow with the record, and no update reads the record", async () => {
    /** @param {number} n */
    const run = async (n) => {
      const w = await world();
      /** @type {string[]} */ const gs = [];
      for (let i = 0; i < n; i++) {
        const g = w.t.addLine(w.target, { segments: [tx(`T${i}`)] });
        w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("note")] });
        gs.push(g);
      }
      const seen = new Map((await w.store.list(w.pair)).map((l) => [l.guid, l.task]));
      w.t.reads.getLineItems = 0;
      w.t.reads.lineSnapshots = 0;
      for (const g of gs) assert.equal(await w.store.update(g, { title: `U${g}` }, /** @type {Task} */ (seen.get(g)), undefined, w.pair), "done");
      return { snaps: w.t.reads.lineSnapshots, calls: w.t.reads.getLineItems };
    };
    const a = await run(250);
    const b = await run(500);
    assert.ok(b.snaps / a.snaps <= 2.5, `snapshots ${a.snaps} -> ${b.snaps} (${(b.snaps / a.snaps).toFixed(2)}x)`);
    assert.equal(b.calls, 0, `getLineItems calls ${b.calls}`);
  });

  it("thymer-todo-g26a: setMeta on each top-level task of one note does not read the note each time; a deleted main task hands the fields on", async () => {
    /** @param {number} n */
    const run = async (n) => {
      const w = await world();
      const gs = Array.from({ length: n }, (_, i) => w.t.addLine(w.target, { segments: [tx(`T${i}`)] }));
      const seen = new Map((await w.store.list(w.pair)).map((l) => [l.guid, l.task]));
      w.t.reads.lineSnapshots = 0;
      for (const [i, g] of gs.entries()) await w.store.setMeta(g, { v: 1, vikunjaId: i + 1, base: /** @type {Task} */ (seen.get(g)) });
      return { w, gs, seen, snaps: w.t.reads.lineSnapshots };
    };
    const a = await run(250);
    const b = await run(500);
    assert.ok(b.snaps / a.snaps <= 2.5, `snapshots ${a.snaps} -> ${b.snaps} (${(b.snaps / a.snaps).toFixed(2)}x)`);
    const [main, next] = /** @type {[string, string]} */ ([a.gs[0], a.gs[1]]);
    assert.equal(a.w.t.values(a.w.target).vs_line, main);
    a.w.t.vanish(main); // another device deletes the main task: the next line is the note's main task now
    await a.w.store.setMeta(next, { v: 1, vikunjaId: 2, base: /** @type {Task} */ (a.seen.get(next)) });
    assert.equal(a.w.t.values(a.w.target).vs_line, next);
  });

  it("thymer-todo-qotu: titles reads each named line alone, as list titles it; a missing line is left out", async () => {
    const w = await world();
    const a = w.t.addLine(w.target, { segments: [tx("Buy milk")] });
    const b = w.t.addLine(w.target, { segments: [tx("Call")] });
    const listed = new Map((await w.store.list(w.pair)).map((l) => [l.guid, l.task.title]));
    w.t.reads.getLineItems = 0;
    const got = await w.store.titles([a, b, a, "gone"]);
    assert.deepEqual([[...got], w.t.reads.getLineItems], [[[a, listed.get(a)], [b, listed.get(b)]], 0]);
  });

  it("thymer-todo-hnnv: list parses each linked main task's meta once", async () => {
    const w = await world();
    for (let i = 0; i < 100; i++) {
      const t = task({ title: `T${i}` });
      w.t.addLine(w.t.addRecord("C1", `T${i}`), { segments: [tx(`T${i}`)], props: { [META]: JSON.stringify({ v: 2, vikunjaId: i + 1, base: t }) } });
    }
    const parse = JSON.parse;
    let calls = 0;
    JSON.parse = (/** @type {string} */ text, /** @type {any} */ reviver) => (calls++, parse(text, reviver));
    try {
      assert.equal((await w.store.list(w.pair)).filter((l) => l.meta).length, 100);
    } finally {
      JSON.parse = parse;
    }
    assert.ok(calls <= 400, `JSON.parse ${calls} calls for 100 lines`);
  });

  it("stale: a changed line, a missing line and a line that lost its task status", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const seen = await cur(w, g);
    w.t.raw(g).segments = [tx("A edited")];
    w.t.reset();
    assert.equal(await w.store.update(g, { title: "B" }, seen, undefined, w.pair), "stale");
    assert.deepEqual(w.t.calls, []);
    assert.equal(await w.store.update("nope", { title: "B" }, seen, undefined, w.pair), "stale");
    const plain = w.t.addLine(w.target, { type: "text" });
    assert.equal(await w.store.update(plain, { title: "B" }, seen, undefined, w.pair), "stale");
    const d = w.t.addLine(w.target, { segments: [tx("D")], status: "done" });
    const dSeen = await cur(w, d);
    w.t.raw(d).status = "none";
    assert.equal(await w.store.update(d, { title: "E" }, dSeen, undefined, w.pair), "stale");
  });

  it("a null or false setter result is a StoreError", async () => {
    const cases = /** @type {Array<[string, any, Partial<Task>, string | null | undefined]>} */ ([
      ["setSegments", false, { title: "B" }, undefined],
      ["setTaskStatus", null, { done: true }, undefined],
      ["createLineItem", null, { description: "note\nmore" }, undefined],
      ["delete", false, { description: "" }, undefined],
      ["move", null, {}, null],
    ]);
    for (const [op, value, changed, parent] of cases) {
      const w = await world();
      const g = w.t.addLine(w.target, { segments: [tx("A")] });
      const p = w.t.addLine(w.target);
      w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("note")] });
      const kid = w.t.addLine(w.target, { parent: p });
      const line = op === "move" ? kid : g;
      const seen = await cur(w, line);
      w.t.inject(op, value);
      await assert.rejects(w.store.update(line, changed, seen, parent, w.pair), (/** @type {any} */ e) => isStore(e) && e.op === "update", op);
    }
  });

  it("an exception from the SDK becomes a StoreError", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const seen = await cur(w, g);
    w.t.inject("setSegments", new Error("boom"));
    await assert.rejects(w.store.update(g, { title: "B" }, seen, undefined, w.pair), (/** @type {any} */ e) => isStore(e) && /boom/.test(e.message));
  });
});

describe("Thymer adapter: create", () => {
  it("the meta is set in the creating call, not afterwards", async () => {
    const w = await world();
    const t = task({ title: "A" });
    w.t.reset();
    const guid = await w.store.create(w.pair, t, { v: 1, vikunjaId: 7, base: t }, null);
    assert.equal(w.t.created.length, 1);
    assert.equal(w.t.created[0]?.type, "task");
    assert.deepEqual(JSON.parse(w.t.created[0]?.props[META]), { v: 1, vikunjaId: 7, base: t });
    assert.ok(!w.t.calls.some((c) => c.op === "setMetaProperty"));
    assert.equal(w.t.raw(guid).status, "none");
  });

  it("title, due, start, labels, done and the description round-trip through list", async () => {
    const w = await world();
    const t = task({ title: "Pay rent", start: "2026-03-01", due: "2026-03-05", labels: ["home", "a/b"], done: true, description: "x\ny" });
    const guid = await w.store.create(w.pair, t, { v: 1, vikunjaId: 7, base: { ...t, description: "" } }, null);
    const l = await row(w, guid);
    assert.deepEqual(l.task, { ...t, labels: ["a/b", "home"] });
    assert.equal(w.t.raw(guid).status, "done");
    assert.equal(l.meta.vikunjaId, 7);
    assert.equal(w.t.kids(l.recordGuid, guid).length, 2);
  });

  it("a top-level task gets its own record named as the task; under a parent it goes last under that parent in the parent's record", async () => {
    const w = await world();
    const t = task({ title: "Call Bob" });
    const g = await w.store.create(w.pair, t, { v: 1, vikunjaId: 1, base: t }, null);
    const own = (await row(w, g)).recordGuid;
    assert.deepEqual([w.t.name(own), w.t.kids(own), w.top()], ["Call Bob", [g], []]);
    const otherRec = w.t.addRecord("C1");
    const p = w.t.addLine(otherRec);
    const c1 = w.t.addLine(otherRec, { parent: p });
    const c2 = await w.store.create(w.pair, t, { v: 1, vikunjaId: 2, base: t }, p);
    assert.deepEqual(w.t.kids(otherRec, p), [c1, c2]);
    assert.equal((await row(w, c2)).parentGuid, p);
  });

  it("a given record is used when it belongs to the collection and claims no role; otherwise a new one", async () => {
    const w = await world();
    const t = task({ title: "R" });
    const meta = { v: 1, vikunjaId: 1, base: t };
    const other = w.t.addRecord("C1");
    assert.equal((await row(w, await w.store.create(w.pair, t, meta, null, other))).recordGuid, other);
    for (const bad of [w.t.addRecord("C2"), w.state, w.conflicts, w.tombstones, "nope", null]) {
      const rec = (await row(w, await w.store.create(w.pair, t, meta, null, bad))).recordGuid;
      assert.notEqual(rec, bad);
      assert.equal(w.t.name(rec), "R");
    }
  });

  it("a missing parent or a failed create call is a StoreError; a new record whose first line or status write fails is trashed", async () => {
    const t = task({ title: "A" });
    const meta = { v: 1, vikunjaId: 1, base: t };
    const w = await world();
    const count = async () => (await (await w.t.data.getAllCollections())[0]?.getAllRecords())?.length;
    const before = await count();
    await assert.rejects(w.store.create(w.pair, t, meta, "missing"), (/** @type {any} */ e) => isStore(e) && e.op === "create");
    w.t.inject("createLineItem", null);
    await assert.rejects(w.store.create(w.pair, t, meta, null), (/** @type {any} */ e) => isStore(e) && e.op === "create");
    w.t.inject("createLineItem", undefined);
    w.t.inject("setTaskStatus", false);
    await assert.rejects(w.store.create(w.pair, task({ done: true }), meta, null), (/** @type {any} */ e) => isStore(e) && e.op === "create");
    assert.equal(await count(), before);
    w.t.inject("createRecord", null);
    await assert.rejects(w.store.create(w.pair, t, meta, null), (/** @type {any} */ e) => isStore(e) && e.op === "create");
  });

  it("bj6.111: create under a plain line or under a log entry is a StoreError and writes nothing", async () => {
    const w = await world();
    const t = task();
    const meta = { v: 1, vikunjaId: 1, base: t };
    const text = w.t.addLine(w.target, { type: "text" });
    const entry = await w.store.log(w.pair, "conflict", { guid: "g1", vikunjaId: 3, field: "title", local: "a", remote: "b" });
    w.t.reset();
    for (const p of [text, entry]) await assert.rejects(w.store.create(w.pair, t, meta, p), (/** @type {any} */ e) => isStore(e) && e.op === "create", p);
    assert.deepEqual(w.t.created, []);
  });
});

describe("Thymer adapter: setMeta and park", () => {
  it("setMeta writes the JSON and null clears it", async () => {
    const w = await world();
    const t = task();
    const g = w.t.addLine(w.target, { segments: [tx("A "), tag("#x")] });
    await w.store.setMeta(g, { v: 1, vikunjaId: 5, base: t });
    assert.deepEqual(JSON.parse(w.t.raw(g).props[META]), { v: 1, vikunjaId: 5, base: t });
    assert.deepEqual(segs(w, g), [tx("A "), tag("#x")]);
    await w.store.setMeta(g, null);
    assert.equal(w.t.raw(g).props[META], undefined);
    await assert.rejects(w.store.setMeta("missing", null), (/** @type {any} */ e) => isStore(e) && e.op === "setMeta");
    w.t.inject("setMetaProperty", false);
    await assert.rejects(w.store.setMeta(g, { v: 1, vikunjaId: 5, base: t }), (/** @type {any} */ e) => isStore(e));
  });

  it("park adds the reserved tag once and clears the meta; null removes reserved tags and keeps the rest", async () => {
    const w = await world();
    const t = task();
    const g = w.t.addLine(w.target, { segments: [tx("A "), tag("#x")], props: { [META]: JSON.stringify({ v: 1, vikunjaId: 1, base: t }) } });
    await w.store.park(g, "moved");
    await w.store.park(g, "moved");
    assert.deepEqual(segs(w, g), [tx("A "), tag("#x"), tx(" "), tag("#vikunja-moved")]);
    assert.equal(w.t.raw(g).props[META], undefined);
    await w.store.park(g, "deleted");
    assert.deepEqual((await row(w, g)).reserved.sort(), ["deleted", "moved"]);
    await w.store.park(g, null);
    assert.deepEqual(segs(w, g), [tx("A "), tag("#x")]);
    assert.deepEqual((await row(w, g)).reserved, []);
    await assert.rejects(w.store.park("missing", "deleted"), (/** @type {any} */ e) => isStore(e) && e.op === "park");
    w.t.inject("setSegments", false);
    await assert.rejects(w.store.park(g, "duplicate"), (/** @type {any} */ e) => isStore(e));
  });

  it("bj6.92: park writes the tag before it clears the meta, so a failed meta write keeps the tag and a failed tag write keeps the meta", async () => {
    const w = await world();
    const t = task();
    const meta = JSON.stringify({ v: 1, vikunjaId: 1, base: t });
    const g = w.t.addLine(w.target, { segments: [tx("A")], props: { [META]: meta } });
    w.t.inject("setMetaProperty", false);
    await assert.rejects(w.store.park(g, "deleted"), (/** @type {any} */ e) => isStore(e) && e.op === "park");
    assert.deepEqual((await row(w, g)).reserved, ["deleted"]);
    w.t.inject("setMetaProperty", undefined);
    const h = w.t.addLine(w.target, { segments: [tx("B")], props: { [META]: meta } });
    w.t.inject("setSegments", false);
    await assert.rejects(w.store.park(h, "deleted"), (/** @type {any} */ e) => isStore(e) && e.op === "park");
    assert.equal(w.t.raw(h).props[META], meta);
    assert.deepEqual(writesTo(w, h), ["setSegments"]);
  });
});

describe("Thymer adapter: remove", () => {
  it("child task lines move up one level in order, leaf note lines are deleted, then the line is deleted", async () => {
    const w = await world();
    const top = w.t.addLine(w.target);
    const g = w.t.addLine(w.target, { parent: top });
    const after = w.t.addLine(w.target, { parent: top });
    const c1 = w.t.addLine(w.target, { parent: g });
    const note = w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("note")] });
    const c2 = w.t.addLine(w.target, { parent: g });
    await w.store.remove(g);
    assert.deepEqual(w.t.kids(w.target, top), [c1, c2, after]);
    assert.equal(w.t.raw(c1).parent, top);
    assert.equal(w.t.raw(note), undefined);
    assert.equal(w.t.raw(g), undefined);
    assert.deepEqual(w.t.deletes.map((d) => d.guid).sort(), [g, note].sort());
    assert.equal(await w.store.locate(w.pair, g), "gone");
  });

  it("at the top level the children become top-level lines right after the removed line", async () => {
    const w = await world();
    const a = w.t.addLine(w.target);
    const g = w.t.addLine(w.target);
    const z = w.t.addLine(w.target);
    const c = w.t.addLine(w.target, { parent: g });
    await w.store.remove(g);
    assert.deepEqual(w.top(), [a, c, z]);
    assert.equal((await row(w, c)).parentGuid, null);
  });

  it("a non-task child with its own children, or a non-text leaf, is moved up, never deleted", async () => {
    const w = await world();
    const g = w.t.addLine(w.target);
    const group = w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("group")] });
    const deep = w.t.addLine(w.target, { type: "text", parent: group, segments: [tx("deep")] });
    const img = w.t.addLine(w.target, { type: "image", parent: g, segments: [] });
    await w.store.remove(g);
    assert.deepEqual(w.top(), [group, img]);
    assert.deepEqual(w.t.kids(w.target, group), [deep]);
    assert.deepEqual(w.t.deletes.map((d) => d.guid), [g]);
  });

  it("a line never gets delete() while it has children, even when a child appears during the removal", async () => {
    const w = await world();
    const g = w.t.addLine(w.target);
    const c = w.t.addLine(w.target, { parent: g });
    w.t.hooks.afterMove = () => { w.t.addLine(w.target, { parent: g, segments: [tx("late")] }); };
    await assert.rejects(w.store.remove(g), (/** @type {any} */ e) => isStore(e) && e.op === "remove");
    assert.deepEqual(w.t.deletes.filter((d) => d.hadChildren), []);
    assert.ok(w.t.raw(g));
    assert.equal(w.t.raw(c).parent, null);
  });

  it("a missing line, a failed move and a failed delete are StoreErrors", async () => {
    const w = await world();
    await assert.rejects(w.store.remove("missing"), (/** @type {any} */ e) => isStore(e) && e.op === "remove");
    const g = w.t.addLine(w.target);
    w.t.addLine(w.target, { parent: g });
    w.t.inject("move", null);
    await assert.rejects(w.store.remove(g), (/** @type {any} */ e) => isStore(e) && e.op === "remove");
    assert.deepEqual(w.t.deletes, []);
    w.t.inject("move", undefined);
    w.t.inject("delete", false);
    await assert.rejects(w.store.remove(g), (/** @type {any} */ e) => isStore(e) && e.op === "remove");
  });

  it("thymer-todo-33p: a refused child move stops the removal before the next child is moved", async () => {
    const w = await world();
    const g = w.t.addLine(w.target);
    const kids = [w.t.addLine(w.target, { parent: g }), w.t.addLine(w.target, { parent: g })];
    w.t.reset();
    w.t.inject("move", null);
    await assert.rejects(w.store.remove(g), (/** @type {any} */ e) => isStore(e) && /refused/.test(e.message));
    assert.equal(w.t.calls.filter((c) => c.op === "move").length, 1);
    assert.deepEqual(w.t.kids(w.target, g), kids);
  });

  it("thymer-todo-dz7: a line that vanishes during remove is not reported deleted, and no sibling goes with it", async () => {
    const w = await world();
    const g = w.t.addLine(w.target);
    const sib = w.t.addLine(w.target);
    w.t.inject("delete", (/** @type {string} */ id) => { if (id === g) w.t.vanish(g); });
    await assert.rejects(w.store.remove(g), (/** @type {any} */ e) => isStore(e) && e.op === "remove");
    assert.deepEqual(w.t.kids(w.target), [sib]);
  });
});

describe("Thymer adapter: records, locate, lease", () => {
  it("hk8: a line in a log record inside the pair's collection is out of scope to every write and to locate", async () => {
    const w = await world();
    const rec = w.t.addRecord("C1");
    w.t.claim(rec, "conflicts");
    const g = w.t.addLine(rec, { segments: [tx("A")] });
    const mine = w.t.addLine(w.target);
    await w.store.list(w.pair);
    assert.equal(await w.store.park(g, "deleted", w.pair), "stale");
    assert.equal(await w.store.locate(w.pair, g), "elsewhere");
    await assert.rejects(w.store.create(w.pair, task(), null, g), (/** @type {any} */ e) => isStore(e) && e.op === "create");
    const made = await w.store.create(w.pair, task(), null, null, rec);
    assert.notEqual(w.t.raw(made).rec, rec, "a restore never goes back into a log record");
    assert.equal(await w.store.update(mine, {}, await cur(w, mine), g, w.pair), "stale");
    assert.equal(await w.store.remove(g, w.pair), "stale");
  });

  it("ensureRecords creates the missing log records, the state record only on activate, and nothing twice", async () => {
    const w = await world({ noTarget: true });
    assert.deepEqual((await w.store.roles(w.pair)).target, []);
    assert.equal((await w.store.roles(w.pair)).conflicts.length, 1);
    assert.equal((await w.store.roles(w.pair)).tombstones.length, 1);
    const r = await w.store.ensureRecords(w.pair, { activate: true });
    assert.equal(r.target.length, 1);
    const again = await w.store.ensureRecords(w.pair, { activate: true });
    assert.deepEqual(again, r);
    const names = await Promise.all([r.target[0], r.conflicts[0], r.tombstones[0]].map(async (g) => w.t.data.getRecord(/** @type {string} */ (g)).getName()));
    assert.deepEqual(names, ["Vikunja sync: state", "Vikunja sync: conflicts", "Vikunja sync: tombstones"]);
    const other = { ...w.pair, collectionGuid: "C2", projectId: 2 };
    assert.deepEqual((await w.store.roles(other)).target, []);
  });

  it("bj6.99: a target that ensureRecords creates carries the rebuild flag; clearRebuild removes it once; the log records alone do not set it", async () => {
    const w = await world({ noTarget: true });
    assert.equal((await w.store.roles(w.pair)).rebuild, false);
    assert.equal((await w.store.ensureRecords(w.pair, { activate: true })).rebuild, true);
    assert.equal((await w.store.roles(w.pair)).rebuild, true);
    await w.store.clearRebuild(w.pair);
    const roles = await w.store.roles(w.pair);
    assert.equal(roles.rebuild, false);
    assert.equal(roles.target.length, 1, "the claim stays");
    w.t.reset();
    await w.store.clearRebuild(w.pair);
    assert.deepEqual(w.t.calls, [], "nothing to clear: no write");
  });

  it("roles lists every claim, lowest GUID first, for this project only", async () => {
    const w = await world();
    const extra = w.t.addRecord("C1");
    w.t.claim(extra, "conflicts");
    const foreign = w.t.addRecord("C1");
    w.t.claim(foreign, "conflicts", 99);
    const roles = await w.store.roles(w.pair);
    assert.deepEqual(roles.conflicts, [w.conflicts, extra].sort());
  });

  it("ensureRecords with a missing record or collection is a StoreError", async () => {
    const w = await world({ noTarget: true });
    const ghost = { ...w.pair, collectionGuid: "nope" };
    await assert.rejects(w.store.ensureRecords(ghost, {}), (/** @type {any} */ e) => isStore(e));
    await assert.rejects(w.store.list(ghost), (/** @type {any} */ e) => isStore(e));
    const none = await world({ noTarget: true });
    none.t.inject("createRecord", null);
    await assert.rejects(none.store.ensureRecords(none.pair, { activate: true }), (/** @type {any} */ e) => isStore(e) && e.op === "ensureRecords");
  });

  it("locate: in-scope, elsewhere (other collection, log record) and gone", async () => {
    const w = await world();
    const mine = w.t.addLine(w.target);
    const other = w.t.addLine(w.t.addRecord("C1"));
    const foreign = w.t.addLine(w.t.addRecord("C2"));
    const inLog = w.t.addLine(w.conflicts);
    assert.equal(await w.store.locate(w.pair, mine), "in-scope");
    assert.equal(await w.store.locate(w.pair, other), "in-scope");
    assert.equal(await w.store.locate(w.pair, foreign), "elsewhere");
    assert.equal(await w.store.locate(w.pair, inLog), "elsewhere");
    assert.equal(await w.store.locate(w.pair, "nope"), "gone");
  });

  it("the lease lives on the target record's reserved line and is read fresh", async () => {
    const w = await world();
    assert.equal(await w.store.lease(w.pair), null);
    await w.store.setLease(w.pair, { instance: "A", until: 5 });
    assert.deepEqual(await w.store.lease(w.pair), { instance: "A", until: 5, server: null });
    const held = w.t.kids(w.state).map((g) => w.t.raw(g)).filter((r) => r.props[LEASE]);
    assert.equal(held.length, 1);
    assert.ok(held[0]?.props[ROLE]);
    await w.store.setLease(w.pair, { instance: "B", until: 9 });
    assert.deepEqual(await w.store.lease(w.pair), { instance: "B", until: 9, server: null });
    held[0].props[LEASE] = "{nope";
    assert.equal(await w.store.lease(w.pair), null);
    await w.store.setLease(w.pair, null);
    assert.equal(await w.store.lease(w.pair), null);
    assert.equal(held[0]?.props[LEASE], undefined);
  });

  it("without a target record: lease is null and setLease is a StoreError", async () => {
    const w = await world({ noTarget: true });
    assert.equal(await w.store.lease(w.pair), null);
    await assert.rejects(w.store.setLease(w.pair, { instance: "A", until: 1 }), (/** @type {any} */ e) => isStore(e) && e.op === "setLease");
  });
});

describe("Thymer adapter: logs", () => {
  const conflict = { guid: "g1", vikunjaId: 3, field: /** @type {const} */ ("title"), local: "mine", remote: "theirs" };
  const tomb = { guid: "g2", vikunjaId: 4, side: /** @type {const} */ ("thymer"), recordGuid: "r1", at: 7, reason: /** @type {const} */ ("deleted"), survivor: task({ title: "S" }), base: null, mode: /** @type {const} */ ("flag") };

  it("bj6.41: when the remembered log record lost its claim, the entry goes to the record that claims the role now", async () => {
    const w = await world();
    delete w.t.raw(/** @type {string} */ (w.t.kids(w.conflicts)[0])).props[ROLE];
    const now = w.t.addRecord("C1");
    w.t.claim(now, "conflicts");
    await w.store.log(w.pair, "conflict", conflict);
    assert.equal(w.t.kids(w.conflicts).length, 1);
    assert.equal(w.t.kids(now).length, 2);
  });

  it("a conflict is a text line in the conflict record with the two values below it; an old ticked task still reads as the pick", async () => {
    const w = await world();
    const id = await w.store.log(w.pair, "conflict", conflict);
    const [local, remote] = w.t.kids(w.conflicts, id);
    assert.equal(w.t.kids(w.conflicts, id).length, 2);
    assert.deepEqual([id, local, remote].map((g) => w.t.raw(/** @type {string} */ (g)).type), ["text", "text", "text"], "no task in Journal or Upcoming");
    const pick = async () => (await w.store.readLog(w.pair, "conflict"))[0];
    assert.deepEqual(await pick(), { id, entry: conflict, picked: null });
    oldTick(w, /** @type {string} */ (local));
    assert.equal((await pick())?.picked, "local");
    oldTick(w, /** @type {string} */ (remote));
    assert.equal((await pick())?.picked, "both");
    w.t.raw(/** @type {string} */ (local)).status = "none";
    assert.equal((await pick())?.picked, "remote");
    assert.deepEqual(await w.store.readLog(w.pair, "tombstone"), []);
  });

  it("bj6.118: readLog groups children once: parent_guid reads stay linear in the entries", async () => {
    /** @param {number} n */
    const run = async (n) => {
      const w = await world();
      for (let i = 0; i < n; i++) await w.store.log(w.pair, "conflict", conflict);
      w.t.reads.parentGuid = 0;
      assert.equal((await w.store.readLog(w.pair, "conflict")).length, n);
      return w.t.reads.parentGuid;
    };
    const a = await run(250);
    const b = await run(500);
    assert.ok(b <= 2.5 * a + 10, `parent_guid reads ${a} -> ${b}`);
  });

  it("history lines share the conflict record and never read as conflicts; entries keep their order", async () => {
    const w = await world();
    const a = await w.store.log(w.pair, "history", conflict);
    const b = await w.store.log(w.pair, "conflict", conflict);
    const c = await w.store.log(w.pair, "history", { ...conflict, field: "due" });
    assert.deepEqual((await w.store.readLog(w.pair, "history")).map((r) => r.id), [a, c]);
    assert.deepEqual((await w.store.readLog(w.pair, "conflict")).map((r) => r.id), [b]);
    assert.equal((await w.store.readLog(w.pair, "history"))[0]?.picked, null);
    assert.deepEqual(w.t.kids(w.conflicts).filter((g) => w.t.raw(g).props["davdittrich.vikunja-sync.entry"]), [a, b, c]);
  });

  it("a tombstone is a text line in the tombstone record; an old ticked task reads as picked", async () => {
    const w = await world();
    const id = await w.store.log(w.pair, "tombstone", tomb);
    assert.deepEqual([w.t.raw(id).rec, w.t.raw(id).type], [w.tombstones, "text"]);
    assert.deepEqual((await w.store.readLog(w.pair, "tombstone"))[0], { id, entry: tomb, picked: false });
    oldTick(w, id);
    assert.equal((await w.store.readLog(w.pair, "tombstone"))[0]?.picked, true);
  });

  it("pick is meta on the entry line, and wins over old ticks; a gone entry is a StoreError", async () => {
    const w = await world();
    const id = await w.store.log(w.pair, "conflict", conflict);
    const stone = await w.store.log(w.pair, "tombstone", tomb);
    oldTick(w, /** @type {string} */ (w.t.kids(w.conflicts, id)[0]));
    w.t.reset();
    await w.store.pick(w.pair, "conflict", id, "remote");
    await w.store.pick(w.pair, "tombstone", stone);
    assert.deepEqual(w.t.calls, [{ op: "setMetaProperty", guid: id }, { op: "setMetaProperty", guid: stone }]);
    assert.equal((await w.store.readLog(w.pair, "conflict"))[0]?.picked, "remote");
    assert.equal((await w.store.readLog(w.pair, "tombstone"))[0]?.picked, true);
    for (const [kind, gone] of /** @type {const} */ ([["conflict", "nope"], ["tombstone", id]])) {
      await assert.rejects(w.store.pick(w.pair, kind, gone), (/** @type {any} */ e) => isStore(e) && e.op === "pick", kind);
    }
  });

  it("log entries are never listed as tasks", async () => {
    const w = await world();
    await w.store.log(w.pair, "conflict", conflict);
    await w.store.log(w.pair, "tombstone", tomb);
    assert.deepEqual(await w.store.list(w.pair), []);
  });

  it("dropLog deletes children first and never a line with children; an unknown id is ignored", async () => {
    const w = await world();
    const id = await w.store.log(w.pair, "conflict", conflict);
    const kids = w.t.kids(w.conflicts, id);
    await w.store.dropLog(w.pair, "conflict", ["nope"]);
    assert.equal(w.t.deletes.length, 0);
    await w.store.dropLog(w.pair, "conflict", [id]);
    assert.deepEqual(w.t.deletes.map((d) => d.guid).slice(0, -1).sort(), [...kids].sort());
    assert.equal(w.t.deletes.at(-1)?.guid, id);
    assert.deepEqual(w.t.deletes.filter((d) => d.hadChildren), []);
    assert.deepEqual(await w.store.readLog(w.pair, "conflict"), []);
  });

  it("bj6.112: dropLog on a parent cycle is a StoreError, not a stack overflow, and deletes nothing", async () => {
    const w = await world();
    const id = await w.store.log(w.pair, "conflict", conflict);
    const [local] = w.t.kids(w.conflicts, id);
    w.t.raw(id).parent = /** @type {string} */ (local); // id -> local -> id; the record still lists both
    w.t.reset();
    await assert.rejects(w.store.dropLog(w.pair, "conflict", [id]), (/** @type {any} */ e) => isStore(e) && e.op === "dropLog" && !/call stack/i.test(e.message));
    assert.deepEqual(w.t.deletes, []);
  });

  it("log without its record is a StoreError; readLog without it is empty", async () => {
    const w = await world();
    const bare = fakeSdk();
    bare.addCollection("C1");
    const store = createTaskStore(/** @type {any} */ (bare.sdk));
    await assert.rejects(store.log(w.pair, "conflict", conflict), (/** @type {any} */ e) => isStore(e) && e.op === "log");
    assert.deepEqual(await store.readLog(w.pair, "conflict"), []);
    w.t.inject("createLineItem", null);
    await assert.rejects(w.store.log(w.pair, "tombstone", tomb), (/** @type {any} */ e) => isStore(e) && e.op === "log");
  });
});

/** The engine over this adapter and the fake Vikunja: full apply runs. @param {World} w */
function engine(w, baseUrl = "https://v.example") {
  const remote = fakeRemote();
  const box = { t: 1_800_000_000_000 };
  const config = { baseUrl, intervalMinutes: 5, fullMinutes: 60, pairs: [w.pair] };
  /** @type {import("../src/engine.js").Deps} */
  const deps = { store: w.store, remote, cache: newCache(), instance: "A", now: () => box.t, config, authBaseUrl: baseUrl, sleep: async (ms) => { box.t += ms; } };
  /** @param {Partial<import("../src/engine.js").Opts>} [o] */
  const go = (o = {}) => {
    return sync(w.pair, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false, ...o });
  };
  return { remote, go, box, deps };
}

describe("Thymer adapter under the engine", () => {
  it("bj6.41: a first sync that creates 200 lines scans the collection a fixed number of times", async () => {
    const w = await world();
    const e = engine(w);
    for (let i = 0; i < 200; i++) e.remote.seed(1, task({ title: `R${i}` }));
    w.t.reads.getAllRecords = 0;
    w.t.reads.getLineItems = 0;
    const r = await e.go();
    assert.equal(r.halted, undefined);
    assert.equal(r.counts.created, 200);
    assert.ok(w.t.reads.getAllRecords <= 4, `getAllRecords ${w.t.reads.getAllRecords}`); // a scan reads the pair's and the data collection
    assert.ok(w.t.reads.getLineItems <= 250, `getLineItems ${w.t.reads.getLineItems}`);
  });

  it("2hs: a due time in the hour repeated when daylight saving time ends reads back as its link's instant", async () => {
    const tz = process.env.TZ;
    process.env.TZ = "Europe/Berlin"; // 2026-10-25: 03:00 CEST goes back to 02:00 CET
    try {
      const w = await world();
      const at = (/** @type {string} */ due) => {
        const meta = JSON.stringify({ v: 2, vikunjaId: 1, base: task({ title: "T", due }) });
        // both passes of the hour show 02:30 on the wall clock
        const g = w.t.addLine(w.target, { segments: [tx("T "), seg("datetime", FakeDateTime.dateAndTime(2026, 9, 25, 2, 30, 0).value())], props: { [META]: meta } });
        return async () => (await w.store.list(w.pair)).find((l) => l.guid === g)?.task.due;
      };
      const second = at("2026-10-25T01:30:00Z");
      const first = at("2026-10-25T00:30:00Z");
      assert.deepEqual([await second(), await first()], ["2026-10-25T01:30:00Z", "2026-10-25T00:30:00Z"]);
      const other = at("2026-10-24T12:00:00Z"); // a base of another time: the line's own reading, the first pass
      assert.equal(await other(), "2026-10-25T00:30:00Z");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("6oa: an idle sync run scans the pair once: roles and lines come from one read", async () => {
    const w = await world();
    const e = engine(w);
    for (let i = 0; i < 3; i++) w.t.addLine(w.target, { segments: [tx(`T${i}`)] });
    await e.go();
    w.t.reads.getAllRecords = 0;
    const r = await e.go();
    assert.deepEqual([r.halted, r.counts.created, r.counts.updated], [undefined, 0, 0]);
    assert.equal(w.t.reads.getAllRecords, 2); // one scan: the pair's collection and the data collection
  });

  it("bj6.95: first-sync creates read line snapshots linearly: 2x tasks cost <= 2.5x, and 250 creates read the record <= 20 times", async () => {
    /** @param {number} n */
    const run = async (n) => {
      const w = await world();
      const e = engine(w);
      for (let i = 0; i < n; i++) e.remote.seed(1, task({ title: `R${i}` }));
      w.t.reads.getLineItems = 0;
      w.t.reads.lineSnapshots = 0;
      const r = await e.go();
      assert.equal(r.halted, undefined);
      assert.equal(r.counts.created, n);
      return { snaps: w.t.reads.lineSnapshots, calls: w.t.reads.getLineItems };
    };
    const a = await run(250);
    const b = await run(500);
    assert.ok(b.snaps / a.snaps <= 2.5, `snapshots ${a.snaps} -> ${b.snaps} (${(b.snaps / a.snaps).toFixed(2)}x)`);
    // Each new task has a note of its own, and its meta write reads that note once, to mirror the record fields (go4).
    assert.ok(a.calls <= 250 + 20, `getLineItems calls ${a.calls}`);
  });

  it("bj6.95: creates of one run keep order: note lines and children append after their earlier siblings", async () => {
    const w = await world();
    const p = w.t.addLine(w.target);
    const c1 = await w.store.create(w.pair, task({ title: "c1", description: "n" }), { v: 1, vikunjaId: 1, base: task() }, p);
    const c2 = await w.store.create(w.pair, task({ title: "c2" }), { v: 1, vikunjaId: 2, base: task() }, p);
    const d1 = await w.store.create(w.pair, task({ title: "d1" }), { v: 1, vikunjaId: 3, base: task() }, c1);
    const d2 = await w.store.create(w.pair, task({ title: "d2" }), { v: 1, vikunjaId: 4, base: task() }, c1);
    const c3 = await w.store.create(w.pair, task({ title: "c3" }), { v: 1, vikunjaId: 5, base: task() }, p);
    assert.deepEqual(w.t.kids(w.target, p), [c1, c2, c3]);
    const under = w.t.kids(w.target, c1);
    assert.deepEqual(under.map((g) => w.t.raw(g).type), ["text", "task", "task"]); // the note line stays first
    assert.deepEqual(under.slice(1), [d1, d2]);
  });

  it("bj6.95: a remove or a move between creates drops the cached tail, so the next create follows the lines that are left", async () => {
    const w = await world();
    const p = w.t.addLine(w.target);
    const m = () => ({ v: 1, vikunjaId: 1, base: task() });
    const a = await w.store.create(w.pair, task({ title: "A" }), m(), p);
    const b = await w.store.create(w.pair, task({ title: "B" }), m(), p);
    await w.store.remove(b);
    const c = await w.store.create(w.pair, task({ title: "C" }), m(), p);
    assert.deepEqual(w.t.kids(w.target, p), [a, c]);
    const d = await w.store.create(w.pair, task({ title: "D" }), m(), p);
    assert.equal(await w.store.update(d, {}, task({ title: "D" }), a, w.pair), "done");
    const e = await w.store.create(w.pair, task({ title: "E" }), m(), a);
    assert.deepEqual(w.t.kids(w.target, a), [d, e]);
  });

  it("bj6.95: a new run reads the record again, so a line added between runs is the sibling the next create follows", async () => {
    const w = await world();
    const p = w.t.addLine(w.target);
    await w.store.create(w.pair, task({ title: "1" }), { v: 1, vikunjaId: 1, base: task() }, p);
    const outside = w.t.addLine(w.target, { parent: p });
    await w.store.list(w.pair);
    const next = await w.store.create(w.pair, task({ title: "2" }), { v: 1, vikunjaId: 2, base: task() }, p);
    assert.equal(w.t.kids(w.target, p).at(-1), next);
    assert.equal(w.t.kids(w.target, p).at(-2), outside);
  });

  it("bj6.37: a line with a #vs-init-<id> hashtag stays unlinked; the task of that id keeps its title", async () => {
    const w = await world();
    const e = engine(w);
    const id = e.remote.seed(1, task({ title: "Remote A" }));
    const g = w.t.addLine(w.target, { segments: [tx("Local B "), tag(`#vs-init-${id}`)] });
    const r = await e.go();
    assert.equal(r.halted, undefined);
    assert.equal(e.remote.row(id)?.task.title, "Remote A");
    assert.notEqual(JSON.parse(w.t.raw(g).props[META]).vikunjaId, id);
  });

  it("bj6.22: a start-only task keeps start and no due over a round trip; a typed date is its due date; a range states both", async () => {
    const w = await world();
    const e = engine(w);
    const id = e.remote.seed(1, task({ title: "S", start: "2026-03-01" }));
    assert.equal((await e.go()).halted, undefined);
    const l = (await w.store.list(w.pair)).find((x) => x.meta?.vikunjaId === id);
    assert.equal(l?.task.start, "2026-03-01");
    assert.equal(l?.task.due, null);
    e.remote.resetCounters();
    await e.go();
    assert.equal(e.remote.writes, 0);
    assert.equal(e.remote.row(id)?.task.start, "2026-03-01");
    assert.equal(e.remote.row(id)?.task.due, null);
    const g = /** @type {string} */ (l?.guid);
    w.t.raw(g).segments = [tx("S "), day(2026, 3, 4)];
    await e.go();
    assert.equal(e.remote.row(id)?.task.start, "2026-03-01"); // a single date is the due date (thymer-todo-wy8)
    assert.equal(e.remote.row(id)?.task.due, "2026-03-04");
    e.remote.edit(id, { start: "2026-03-06", due: null });
    await e.go();
    assert.deepEqual([(await cur(w, g)).start, (await cur(w, g)).due], ["2026-03-06", null]);
    const range = FakeDateTime.dateOnly(2026, 2, 4).setRangeEnd(FakeDateTime.dateOnly(2026, 2, 9)).value();
    w.t.raw(g).segments = [tx("S "), seg("datetime", range)];
    await e.go();
    assert.equal(e.remote.row(id)?.task.start, "2026-03-04");
    assert.equal(e.remote.row(id)?.task.due, "2026-03-09");
  });
});

describe("Thymer adapter: round F (bj6.196, .199, .200, .203, .204, .215, .216)", () => {
  const conflict = { guid: "g1", vikunjaId: 3, field: /** @type {const} */ ("title"), local: "mine", remote: "theirs" };
  const tomb = { guid: "g2", vikunjaId: 4, side: /** @type {const} */ ("thymer"), recordGuid: "r1", at: 7, reason: /** @type {const} */ ("deleted"), survivor: task({ title: "S" }), base: null, mode: /** @type {const} */ ("flag") };
  const SERVER = "davdittrich.vikunja-sync.server";
  const CHOICE = "davdittrich.vikunja-sync.choice";
  /** @param {World} w @param {string} guid @returns {Promise<any>} */
  const view = async (w, guid) => w.t.data.getLineItem(guid);

  it("bj6.199: an edit or a removal while update awaits the tree read is seen: stale, nothing written", async () => {
    for (const act of ["edit", "hide"]) {
      const w = await world();
      const g = w.t.addLine(w.target, { segments: [tx("A")] });
      const seen = await cur(w, g);
      const data = /** @type {any} */ (w.t.data);
      const get = data.getLineItem;
      let armed = true;
      data.getLineItem = async (/** @type {string} */ id) => {
        const v = await get(id);
        if (!v || id !== g || !armed) return v;
        armed = false;
        const tree = v.getTreeContext;
        v.getTreeContext = async () => {
          if (act === "edit") w.t.raw(g).segments = [tx("A edited")];
          else w.t.hide(g);
          return tree();
        };
        return v;
      };
      w.t.reset();
      assert.equal(await w.store.update(g, { title: "B" }, seen, undefined, w.pair), "stale", act);
      assert.deepEqual(w.t.calls, [], act);
      assert.deepEqual(segs(w, g), [tx(act === "edit" ? "A edited" : "A")], act);
    }
  });

  it("bj6.199: for a line getLineItem misses, an edit while update reads the record is seen: stale", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const seen = await cur(w, g);
    w.t.hide(g);
    const rec = /** @type {any} */ (w.t.data.getRecord(w.target));
    const read = rec.getLineItems;
    let n = 0;
    rec.getLineItems = async (/** @type {boolean} */ f) => {
      if (++n >= 2) w.t.raw(g).segments = [tx("A edited")]; // the first read is the miss's workspace scan
      return read(f);
    };
    w.t.reset();
    assert.equal(await w.store.update(g, { title: "B" }, seen, undefined, w.pair), "stale");
    assert.deepEqual(w.t.calls, []);
    assert.deepEqual(segs(w, g), [tx("A edited")]);
  });

  it("bj6.200: a line moved to another collection is stale for update; create under a parent there is a StoreError; nothing is written", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const seen = await cur(w, g);
    const away = w.t.addRecord("C2");
    await (await view(w, g)).move(w.t.data.getRecord(away), null);
    const p = w.t.addLine(away);
    w.t.reset();
    assert.equal(await w.store.update(g, { title: "B" }, seen, undefined, w.pair), "stale");
    await assert.rejects(w.store.create(w.pair, task({ title: "C" }), { v: 1, vikunjaId: 9, base: task() }, p), (/** @type {any} */ e) => isStore(e) && e.op === "create");
    assert.deepEqual(w.t.calls, []);
    assert.deepEqual(segs(w, g), [tx("A")]);
    assert.deepEqual(w.t.kids(away, p), []);
  });

  it("bj6.200: the collection's records are read once per run for every update, create and locate", async () => {
    const w = await world();
    const p = w.t.addLine(w.target);
    const gs = Array.from({ length: 10 }, (_, i) => w.t.addLine(w.target, { segments: [tx(`T${i}`)] }));
    const seen = new Map((await w.store.list(w.pair)).map((l) => [l.guid, l.task]));
    w.t.reads.getAllRecords = 0;
    for (const g of gs) {
      assert.equal(await w.store.update(g, { title: `U${g}` }, /** @type {Task} */ (seen.get(g)), undefined, w.pair), "done");
      await w.store.create(w.pair, task({ title: `c${g}` }), { v: 1, vikunjaId: 1, base: task() }, p);
      assert.equal(await w.store.locate(w.pair, g), "in-scope");
    }
    assert.equal(w.t.reads.getAllRecords, 1);
  });

  it("bj6.241: remove of a line moved to another collection or into a log record is stale: nothing is moved or deleted; in place it is done", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const c = w.t.addLine(w.target, { parent: g });
    const away = w.t.addRecord("C2");
    await (await view(w, g)).move(w.t.data.getRecord(away), null);
    const h = w.t.addLine(w.target, { segments: [tx("B")] });
    await (await view(w, h)).move(w.t.data.getRecord(w.tombstones), null);
    w.t.reset();
    assert.equal(await w.store.remove(g, w.pair), "stale");
    assert.equal(await w.store.remove(h, w.pair), "stale");
    assert.deepEqual(w.t.calls, []);
    assert.deepEqual(w.t.deletes, []);
    assert.equal(w.t.raw(c).parent, g);
    const k = w.t.addLine(w.target);
    assert.equal(await w.store.remove(k, w.pair), "done");
    assert.equal(w.t.raw(k), undefined);
  });

  it("bj6.264: remove of a line whose record moved to another collection after this run read the collection is stale", async () => {
    const w = await world();
    const rec = w.t.addRecord("C1");
    const g = w.t.addLine(rec, { segments: [tx("A")] });
    assert.equal(await w.store.locate(w.pair, g), "in-scope"); // the run has read the collection's records
    w.t.moveRecord(rec, "C2");
    w.t.reset();
    assert.equal(await w.store.remove(g, w.pair), "stale");
    assert.deepEqual(w.t.deletes, []);
    assert.ok(w.t.raw(g));
  });

  it("bj6.203: a choice moved above the other keeps its side: ticking Vikunja reads remote; unmarked old entries read by position", async () => {
    const w = await world();
    const id = await w.store.log(w.pair, "conflict", conflict);
    const [local, remote] = w.t.kids(w.conflicts, id);
    await (await view(w, /** @type {string} */ (remote))).move(await view(w, id), null);
    assert.deepEqual(w.t.kids(w.conflicts, id), [remote, local]);
    oldTick(w, /** @type {string} */ (remote));
    assert.equal((await w.store.readLog(w.pair, "conflict"))[0]?.picked, "remote");
    for (const k of w.t.kids(w.conflicts, id)) delete w.t.raw(k).props[CHOICE];
    assert.equal((await w.store.readLog(w.pair, "conflict"))[0]?.picked, "local", "no side marks: the first choice is local");
  });

  it("bj6.204: a conflict entry with a choice missing reads as incomplete; a whole one does not", async () => {
    const w = await world();
    const id = await w.store.log(w.pair, "conflict", conflict);
    const whole = await w.store.log(w.pair, "conflict", conflict);
    const [, remote] = w.t.kids(w.conflicts, id);
    assert.equal(await (await view(w, /** @type {string} */ (remote))).delete(), true);
    const rows = await w.store.readLog(w.pair, "conflict");
    assert.deepEqual(rows.map((r) => [r.id, r.incomplete === true]), [[id, true], [whole, false]]);
    assert.equal(rows[0]?.picked, null);
  });

  it("bj6.215: creates find the last sibling without rescanning the record: parent_guid reads grow linearly", async (/** @type {any} */ t) => {
    /** @param {number} n */
    const run = async (n) => {
      const w = await world();
      const p = w.t.addLine(w.target);
      await w.store.list(w.pair);
      /** @type {string[]} */ const made = [];
      w.t.reads.parentGuid = 0;
      for (let i = 0; i < n; i++) made.push(await w.store.create(w.pair, task({ title: `T${i}` }), { v: 1, vikunjaId: i + 1, base: task() }, p));
      const visits = w.t.reads.parentGuid;
      assert.deepEqual(w.t.kids(w.target, p), made);
      return visits;
    };
    const a = await run(250);
    const b = await run(500);
    t.diagnostic(`parent_guid reads: 250 creates ${a}, 500 creates ${b}`);
    assert.ok(b <= 2.5 * a + 10 && a <= 20 * 250, `parent_guid reads ${a} -> ${b}`);
  });

  it("bj6.216: log appends do not reread the growing history: snapshots grow linearly, readLog still reads fresh", async (/** @type {any} */ t) => {
    /** @param {number} n */
    const run = async (n) => {
      const w = await world();
      await w.store.list(w.pair);
      w.t.reads.lineSnapshots = 0;
      w.t.reads.getLineItems = 0;
      for (let i = 0; i < n; i++) await w.store.log(w.pair, "history", conflict);
      const out = { snaps: w.t.reads.lineSnapshots, calls: w.t.reads.getLineItems };
      assert.equal((await w.store.readLog(w.pair, "history")).length, n);
      return out;
    };
    const a = await run(250);
    const b = await run(500);
    t.diagnostic(`log appends: 250 -> ${a.snaps} snapshots / ${a.calls} reads, 500 -> ${b.snaps} snapshots / ${b.calls} reads`);
    assert.ok(b.snaps / a.snaps <= 2.5 && a.calls <= 3, `snapshots ${a.snaps} -> ${b.snaps}, reads ${a.calls}`);
  });

  it("bj6.216: an append after a dropLog of the last entry follows the lines that are left", async () => {
    const w = await world();
    const a = await w.store.log(w.pair, "history", conflict);
    const b = await w.store.log(w.pair, "history", conflict);
    await w.store.dropLog(w.pair, "history", [b]);
    const c = await w.store.log(w.pair, "history", conflict);
    assert.deepEqual(w.t.kids(w.conflicts).slice(1), [a, c]);
  });

  it("bj6.263: the user deleted the cached tail line during the run: a create that fails on it rescans once and appends after the lines left", async () => {
    const w = await world();
    const a = await w.store.log(w.pair, "history", conflict);
    const b = await w.store.log(w.pair, "history", conflict);
    await (await w.t.data.getLineItem(b)).delete(); // the user, not the store: the cached tail stays
    const rec = w.t.data.getRecord(w.conflicts);
    const create = rec.createLineItem;
    // Whether Thymer refuses a deleted after-item is unknown: this fake rejects it.
    rec.createLineItem = async (/** @type {any} */ parent, /** @type {any} */ after, /** @type {any[]} */ ...rest) => {
      if (after && !w.t.raw(after.guid)) throw new Error("after item is deleted");
      return create(parent, after, ...rest);
    };
    w.t.reads.getLineItems = 0;
    const c = await w.store.log(w.pair, "history", conflict);
    assert.deepEqual(w.t.kids(w.conflicts).slice(1), [a, c]);
    assert.equal(w.t.reads.getLineItems, 1, "one rescan");
    const d = await w.store.log(w.pair, "history", conflict);
    assert.deepEqual([w.t.kids(w.conflicts).slice(1), w.t.reads.getLineItems], [[a, c, d], 1], "the new tail is cached again");
  });

  it("bj6.196: the server lives on the target's claim line under its own key, survives clearRebuild, and is null without a target", async () => {
    const w = await world();
    assert.equal(await w.store.server(w.pair), null);
    await w.store.setServer(w.pair, "https://v.example/api/v1");
    assert.equal(await w.store.server(w.pair), "https://v.example/api/v1");
    const claimLine = /** @type {string} */ (w.t.kids(w.state)[0]);
    assert.equal(JSON.parse(w.t.raw(claimLine).props[SERVER]), "https://v.example/api/v1");
    assert.ok(!w.t.raw(claimLine).props[ROLE].includes("v.example"), "never inside the role JSON");
    await w.store.clearRebuild(w.pair);
    assert.equal(await w.store.server(w.pair), "https://v.example/api/v1");
    await w.store.setServer(w.pair, null);
    assert.equal(await w.store.server(w.pair), null);
    const bare = await world({ noTarget: true });
    assert.equal(await bare.store.server(bare.pair), null);
    await assert.rejects(bare.store.setServer(bare.pair, "https://x"), (/** @type {any} */ e) => isStore(e) && e.op === "setServer");
  });

  it("bj6.196: forgetLinks clears the pair's sync meta, zeroes tombstone ids, drops conflicts, keeps tasks and history, then stores FORGOTTEN (bj6.267)", async () => {
    const w = await world();
    const m = (/** @type {number} */ id) => ({ v: 1, vikunjaId: id, base: task() });
    const a = await w.store.create(w.pair, task({ title: "A" }), m(1), null);
    const other = w.t.addRecord("C1");
    const b = w.t.addLine(other, { props: { [META]: JSON.stringify(m(2)) } });
    const r = await w.store.create(w.pair, task({ title: "R" }), { v: 1, restores: "x" }, null);
    const away = w.t.addLine(w.t.addRecord("C2"), { props: { [META]: JSON.stringify(m(3)) } });
    const stone = await w.store.log(w.pair, "tombstone", tomb);
    oldTick(w, stone);
    await w.store.log(w.pair, "conflict", conflict);
    const hist = await w.store.log(w.pair, "history", conflict);
    await w.store.setServer(w.pair, "https://old/api/v1");
    await w.store.forgetLinks(w.pair);
    const rows = await w.store.list(w.pair);
    assert.deepEqual(rows.map((l) => l.guid).sort(), [a, b, r].sort());
    assert.deepEqual([a, b, r].map((g) => rows.find((l) => l.guid === g)).map((l) => [l?.meta, l?.restores]), [[null, undefined], [null, undefined], [null, "x"]], "a restore mark stays (bj6.250)");
    assert.equal(JSON.parse(w.t.raw(away).props[META]).vikunjaId, 3, "another collection is not the pair's");
    assert.deepEqual(await w.store.readLog(w.pair, "tombstone"), [{ id: stone, entry: { ...tomb, vikunjaId: 0 }, picked: true }]);
    assert.deepEqual(await w.store.readLog(w.pair, "conflict"), []);
    assert.deepEqual((await w.store.readLog(w.pair, "history")).map((x) => x.id), [hist]);
    assert.deepEqual(w.t.deletes.filter((d) => d.hadChildren), []);
    assert.equal(await w.store.server(w.pair), FORGOTTEN);
  });

  it("bj6.242: a forgetLinks that stops midway leaves a server value that halts run() with no write, at the old and the new address", async () => {
    const [before, after] = ["https://old.example", "https://new.example"];
    for (const configured of [before, after]) {
      const w = await world();
      await w.store.create(w.pair, task({ title: "A" }), { v: 1, vikunjaId: 1, base: task() }, null);
      await w.store.log(w.pair, "conflict", conflict);
      await w.store.setServer(w.pair, before);
      w.t.inject("delete", false); // the conflict drop fails, after the line links went
      await assert.rejects(w.store.forgetLinks(w.pair), (/** @type {any} */ e) => isStore(e) && e.op === "forgetLinks");
      assert.equal((await w.store.list(w.pair))[0]?.meta, null, "stopped midway: the link is gone");
      w.t.inject("delete", undefined);
      w.t.reset();
      const e = engine(w, configured);
      const r = await e.go();
      assert.equal(r.halted, "server", configured);
      assert.deepEqual([w.t.calls, e.remote.writes], [[], 0], configured);
    }
  });
});

describe("Thymer adapter: round G", () => {
  const linked = () => ({ [META]: JSON.stringify({ v: 1, vikunjaId: 1, base: task({ title: "A" }) }) });

  it("bj6.280: park of a line moved to another collection or a log record is stale and writes nothing", async () => {
    for (const where of ["collection", "log"]) {
      const w = await world();
      const g = w.t.addLine(w.target, { segments: [tx("A")], props: linked() });
      const home = w.t.addLine(w.target, { segments: [tx("B")] });
      w.t.moveLine(g, where === "log" ? w.tombstones : w.t.addRecord("C2"));
      w.t.reset();
      assert.equal(await w.store.park(g, "deleted", w.pair), "stale", where);
      assert.deepEqual(w.t.calls, [], where);
      assert.equal(await w.store.park(home, "deleted", w.pair), "done", where);
    }
  });

  it("bj6.280: an edit made while park reads the collection's records is kept", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    await w.store.list(w.pair); // drops the members cache: park reads it
    const all = w.t.data.getAllCollections;
    w.t.data.getAllCollections = async () => {
      w.t.raw(g).segments = [tx("B")];
      return all();
    };
    assert.equal(await w.store.park(g, "moved", w.pair), "done");
    assert.deepEqual(segs(w, g), [tx("B"), tx(" "), tag("#vikunja-moved")]);
  });

  it("bj6.282: update of a line moved into a log record is stale", async () => {
    for (const role of /** @type {const} */ (["conflicts", "tombstones"])) {
      const w = await world();
      const g = w.t.addLine(w.target, { segments: [tx("A")] });
      const t = await cur(w, g);
      w.t.moveLine(g, w[role]);
      w.t.reset();
      assert.equal(await w.store.update(g, { title: "B" }, t, undefined, w.pair), "stale", role);
      assert.deepEqual(w.t.calls, [], role);
    }
  });

  it("bj6.283: a relabel keeps a tag that is no label", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A "), tag("#a_b"), tx(" "), tag("#old")] });
    assert.equal(await w.store.update(g, { labels: ["new"] }, await cur(w, g), undefined, w.pair), "done");
    assert.deepEqual(segs(w, g), [tx("A "), tag("#a_b"), tx(" "), tag("#new")]);
  });

  it("bj6.283: under the engine, a tag that is no label stays on the line and is not sent", async () => {
    const w = await world();
    const e = engine(w);
    const g = w.t.addLine(w.target, { segments: [tx("A "), tag("#a_b"), tx(" "), tag("#x")] });
    assert.equal((await e.go({ allowInitialMatch: true })).halted, undefined);
    const id = /** @type {number} */ ((await row(w, g)).meta?.vikunjaId);
    assert.deepEqual(e.remote.row(id)?.task.labels, ["x"]);
    e.remote.edit(id, { labels: ["y"] });
    assert.equal((await e.go()).halted, undefined);
    assert.deepEqual(segs(w, g), [tx("A "), tag("#a_b"), tx(" "), tag("#y")]);
  });

  it("bj6.290: a trim of k rows reads the log record once per chunk", async () => {
    const w = await world();
    /** @type {string[]} */ const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await w.store.log(w.pair, "history", { guid: "g", vikunjaId: 1, field: "title", local: "a", remote: "b" }));
    w.t.reads.getLineItems = 0;
    await w.store.dropLog(w.pair, "history", ids.slice(0, 5));
    assert.equal(w.t.reads.getLineItems, 1);
    assert.deepEqual((await w.store.readLog(w.pair, "history")).map((r) => r.id), ids.slice(5));
  });

  it("bj6.294: update of a hidden line asks getLineItem once", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const t = await cur(w, g);
    w.t.hide(g);
    const get = w.t.data.getLineItem;
    let asked = 0;
    w.t.data.getLineItem = async (guid) => (asked++, get(guid));
    assert.equal(await w.store.update(g, { title: "B" }, t, undefined, w.pair), "done");
    assert.equal(asked, 1);
  });

  it("bj6.296: a time alone is not the due date and a due write keeps it", async () => {
    const w = await world();
    const time = seg("datetime", { hours: 9, minutes: 30 });
    const g = w.t.addLine(w.target, { segments: [tx("A "), time, tx(" "), day(2026, 3, 1)] });
    assert.equal((await cur(w, g)).due, "2026-03-01");
    assert.equal(await w.store.update(g, { due: "2026-03-02" }, await cur(w, g), undefined, w.pair), "done");
    assert.deepEqual(segs(w, g), [tx("A "), time, tx(" "), day(2026, 3, 2)]);
  });

  it("bj6.297: a removed tag keeps the words apart", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [seg("bold", "A"), tx(" "), tag("#old"), seg("bold", "B")] });
    assert.equal(await w.store.update(g, { labels: [] }, await cur(w, g), undefined, w.pair), "done");
    assert.equal((await cur(w, g)).title, "A B");
  });

  it("bj6.297: a title after leading tags is rewritten in place", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tag("#a"), tx(" "), tag("#b"), tx(" "), tx("Buy")] });
    assert.equal(await w.store.update(g, { title: "Sell" }, await cur(w, g), undefined, w.pair), "done");
    assert.deepEqual(segs(w, g), [tag("#a"), tx(" "), tag("#b"), tx(" "), tx("Sell")]);
  });

  it("bj6.316: a new note line goes after the last note, before subtasks", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")] });
    const one = w.t.addLine(w.target, { type: "text", parent: g, segments: [tx("one")] });
    const sub = w.t.addLine(w.target, { parent: g, segments: [tx("sub")] });
    assert.equal(await w.store.update(g, { description: "one\ntwo" }, await cur(w, g), undefined, w.pair), "done");
    const kids = w.t.kids(w.target, g);
    assert.deepEqual([kids[0], kids[2], kids.length], [one, sub, 3]);
    assert.deepEqual(segs(w, /** @type {string} */ (kids[1])), [tx("two")]);
  });

  it("bj6.318: meta of a newer version keeps its version whatever its shape", async () => {
    const w = await world();
    const g = w.t.addLine(w.target, { segments: [tx("A")], props: { [META]: JSON.stringify({ v: 3, links: [] }) } });
    assert.equal((await row(w, g)).meta?.v, 3);
  });

  it("bj6.302: recordCollection finds the paired collection that holds a record", async () => {
    const w = await world();
    const away = w.t.addRecord("C2");
    const data = /** @type {any} */ (w.t.data);
    assert.equal(await recordCollection(data, ["C1", "C2"], away), "C2");
    assert.equal(await recordCollection(data, ["C1", "C2"], w.target), "C1");
    assert.equal(await recordCollection(data, ["C1"], away), undefined, "not a paired collection");
    w.t.reads.getAllRecords = 0;
    assert.equal(await recordCollection(data, ["C1", "C2"], undefined), undefined);
    assert.equal(w.t.reads.getAllRecords, 0);
  });
});

describe("Thymer adapter: one note per task (thymer-todo-64s)", () => {
  const m = (/** @type {Partial<Task>} */ over) => ({ v: 1, vikunjaId: 1, base: task(over) });
  /** A task the store created in its own note. @param {World} w @param {string} title */
  const own = async (w, title) => {
    const guid = await w.store.create(w.pair, task({ title }), m({ title }), null);
    return { guid, rec: /** @type {string} */ ((await row(w, guid)).recordGuid) };
  };

  it("the note follows the task's title; a note the user renamed keeps its name", async () => {
    const w = await world();
    const a = await own(w, "A");
    await w.store.setMeta(a.guid, m({ title: "B" }));
    assert.equal(w.t.name(a.rec), "B");
    w.t.rename(a.rec, "Mine");
    await w.store.setMeta(a.guid, m({ title: "C" }));
    assert.equal(w.t.name(a.rec), "Mine");
  });

  it("thymer-todo-548: the note still follows its task after a title conflict left the base without a title", async () => {
    const w = await world();
    const a = await own(w, "A");
    const b = await own(w, "A");
    w.t.rename(b.rec, "Mine");
    for (const { guid } of [a, b]) {
      await w.store.setMeta(guid, m({ title: undefined }));
      await w.store.setMeta(guid, m({ title: undefined })); // a later run while the conflict waits
      await w.store.setMeta(guid, m({ title: "B" }));
    }
    assert.deepEqual([w.t.name(a.rec), w.t.name(b.rec)], ["B", "Mine"]);
  });

  it("thymer-todo-4ne: a rename that fails does not block the meta write", async () => {
    const w = await world();
    const a = await own(w, "A");
    w.t.inject("setTitle", new Error("no rename"));
    await w.store.setMeta(a.guid, m({ title: "B" }));
    assert.deepEqual([w.t.name(a.rec), (await row(w, a.guid)).meta.base.title], ["A", "B"]);
  });

  it("a sub-task, or a later top-level task of the note, never renames the note", async () => {
    const w = await world();
    const a = await own(w, "A");
    const sub = await w.store.create(w.pair, task({ title: "A" }), m({ title: "A" }), a.guid);
    const second = w.t.addLine(a.rec, { props: { [META]: JSON.stringify(m({ title: "A" })) } });
    for (const g of [sub, second]) await w.store.setMeta(g, m({ title: "B" }));
    assert.equal(w.t.name(a.rec), "A");
  });

  it("remove trashes a note left with blank lines only and named as the task; any other note stays", async () => {
    const w = await world();
    const gone = await own(w, "A");
    w.t.addLine(gone.rec, { type: "text", segments: [tx("  ")] });
    const renamed = await own(w, "B");
    w.t.rename(renamed.rec, "Mine");
    const noted = await own(w, "C");
    w.t.addLine(noted.rec, { type: "text", segments: [tx("keep")] });
    const role = await own(w, "D");
    // a blank claim line: only the claim keeps D (thymer-todo-73z)
    w.t.addLine(role.rec, { type: "text", segments: [], props: { [ROLE]: JSON.stringify({ role: "conflicts", projectId: 1 }) } });
    for (const x of [gone, renamed, noted]) await w.store.remove(x.guid, w.pair);
    assert.deepEqual([gone, renamed, noted].map((x) => w.t.name(x.rec)), [undefined, "Mine", "C"]);
    await w.store.remove(role.guid);
    assert.equal(w.t.name(role.rec), "D", "a record with a role claim stays");
  });

  it("thymer-todo-39m: an emptied note with a field value of the user's stays; the plugin's and Thymer's own values do not count", async () => {
    const w = await world();
    const field = (/** @type {string} */ id, over = {}) => ({ id, label: id, type: "text", active: true, read_only: false, ...over });
    w.t.conf("C1").fields = [...(w.t.conf("C1").fields ?? []), field("title"), field("updated_at", { read_only: true }), field("vs_status"), field("mine")];
    const [kept, gone] = [await own(w, "A"), await own(w, "B")];
    for (const { rec } of [kept, gone]) for (const id of ["title", "updated_at", "vs_status"]) w.t.setValue(rec, id, "x");
    w.t.setValue(kept.rec, "mine", "keep me");
    for (const { guid } of [kept, gone]) await w.store.remove(guid, w.pair);
    assert.deepEqual([w.t.name(kept.rec), w.t.name(gone.rec)], ["A", undefined]);
  });

  it("thymer-todo-ozz: a user field whose id starts with vs_ keeps its note", async () => {
    const w = await world();
    w.t.conf("C1").fields.push({ id: "vs_mine", label: "Mine", type: "text", active: true, read_only: false });
    const a = await own(w, "A");
    w.t.setValue(a.rec, "vs_mine", "keep me");
    await w.store.remove(a.guid, w.pair);
    assert.equal(w.t.name(a.rec), "A");
  });

  it("a move under a task of another note trashes the emptied note; an unparented line stays in its note", async () => {
    const w = await world();
    const p = await own(w, "P");
    const c = await own(w, "C");
    assert.equal(await w.store.update(c.guid, {}, task({ title: "C" }), p.guid, w.pair), "done");
    assert.equal(w.t.name(c.rec), undefined);
    assert.equal((await row(w, c.guid)).parentGuid, p.guid);
    assert.equal(await w.store.update(c.guid, {}, task({ title: "C" }), null, w.pair), "done");
    assert.deepEqual([(await row(w, c.guid)).recordGuid, (await row(w, c.guid)).parentGuid], [p.rec, null]);
  });

  it("a trashed note reads as gone", async () => {
    const w = await world();
    const a = await own(w, "A");
    w.t.data.getRecord(a.rec).trash();
    assert.equal(await w.store.locate(w.pair, a.guid), "gone");
    assert.equal((await w.store.list(w.pair)).length, 0);
  });

  /** The layout an older build left: the three role records in the pair's collection, claims without a collection. */
  function legacy() {
    const t = fakeSdk();
    t.addCollection("C1");
    const store = createTaskStore(/** @type {any} */ (t.sdk));
    /** @type {Pair} */
    const pair = { id: "p", collectionGuid: "C1", projectId: 1, deleteMode: "flag", prefer: "none", active: true };
    const [target, conflicts, tombstones] = /** @type {const} */ ([["Vikunja: P", "target"], ["Vikunja sync: conflicts", "conflicts"], ["Vikunja sync: tombstones", "tombstones"]]).map(([name, role]) => {
      const rec = t.addRecord("C1", name);
      t.claim(rec, role);
      return rec;
    });
    return /** @type {World} */ (/** @type {unknown} */ ({ t, store, pair, target, conflicts, tombstones }));
  }
  const conflict = { guid: "g1", vikunjaId: 3, field: /** @type {const} */ ("title"), local: "mine", remote: "theirs" };

  /** A synced pair in the old layout: two top-level tasks, one with a note and a sub-task, in the target record. */
  async function old(mineToo = true) {
    const w = legacy();
    const e = engine(w);
    const claim = /** @type {string} */ (w.t.kids(w.target)[0]);
    const a = w.t.addLine(w.target, { segments: [tx("Alpha")] });
    w.t.addLine(w.target, { type: "text", parent: a, segments: [tx("note")] });
    const sub = w.t.addLine(w.target, { parent: a, segments: [tx("Sub")] });
    const b = w.t.addLine(w.target, { segments: [tx("Beta")] });
    const mine = mineToo ? w.t.addLine(w.target, { type: "text", segments: [tx("my note")] }) : "";
    assert.equal((await e.go({ allowInitialMatch: true })).halted, undefined);
    const entry = await w.store.log(w.pair, "conflict", conflict);
    await w.store.setLease(w.pair, { instance: "A", until: 5 });
    return { w, e, claim, a, sub, b, mine, entry };
  }
  /** @param {World} w */
  const count = async (w) => (await (await w.t.data.getAllCollections())[0]?.getAllRecords())?.length;

  it("migrate moves each top-level task line with its meta and children into its own note, once", async () => {
    const { w, e, a, sub, b, mine } = await old();
    const meta = w.t.raw(a).props[META];
    await w.store.migrate(w.pair);
    const [ra, rb] = [w.t.raw(a).rec, w.t.raw(b).rec];
    assert.deepEqual([w.t.name(ra), w.t.name(rb)], ["Alpha", "Beta"]);
    assert.deepEqual([w.t.colOf(ra), w.t.kids(ra), w.t.kids(rb)], ["C1", [a], [b]]);
    assert.equal(w.t.raw(a).props[META], meta);
    assert.equal(w.t.raw(sub).rec, ra);
    assert.equal(w.t.kids(ra, a).length, 2);
    assert.deepEqual([w.t.kids(w.target), w.t.name(w.target)], [[mine], "Vikunja: P"], "the user's own lines stay");
    w.t.reset();
    await w.store.migrate(w.pair);
    assert.deepEqual(w.t.calls, [], "the second time writes nothing");
    e.remote.resetCounters();
    const r = await e.go();
    assert.equal(r.halted, undefined);
    assert.deepEqual([w.t.calls, e.remote.writes, e.remote.tasks(1).length], [[], 0, 3]);
  });

  // thymer-todo-d9e: another device moved the line out, and this one has seen it leave but not yet the note it went to.
  for (const [when, migrated] of /** @type {const} */ ([["before migrate", null], ["after migrate", 0], ["24 h after migrate", 24 * 3600_000]])) {
    it(`thymer-todo-d9e: a line gone ${when} counts as gone only after this load found it missing for the grace time`, async () => {
      const { w, e, b } = await old(false);
      w.pair.deleteMode = "delete";
      if (migrated !== null) await w.store.migrate(w.pair, undefined, () => e.box.t - migrated);
      const beta = () => e.remote.tasks(1).some((/** @type {any} */ r) => r.task.title === "Beta");
      await /** @type {any} */ (await w.t.data.getLineItem(b))?.delete();
      const waits = migrated !== 24 * 3600_000;
      const r = await e.go();
      assert.deepEqual([r.halted, r.counts.deleted + r.counts.parked, beta()], [undefined, waits ? 0 : 1, waits]);
      e.box.t += ORPHAN_GRACE_MS - 1;
      assert.equal((await e.go()).counts.deleted, 0, "still within the grace time");
      e.box.t += 1;
      assert.deepEqual([(await e.go()).counts.deleted, beta()], [waits ? 1 : 0, false], "a real deletion syncs");
    });
  }

  it("thymer-todo-d9e: a line seen again starts a new wait, also when that run fails", async () => {
    const { w, e, b } = await old(false);
    w.pair.deleteMode = "delete";
    const { list, read, locate } = w.store;
    let hidden = true;
    const shown = (/** @type {import("../src/engine.js").LocalTask[]} */ lines) => lines.filter((l) => !hidden || l.guid !== b);
    w.store.list = async (p) => shown(await list(p));
    w.store.read = async (p) => {
      const r = await read(p);
      return { ...r, lines: shown(r.lines) };
    };
    w.store.locate = async (p, g) => (hidden && g === b ? "gone" : locate(p, g));
    assert.equal((await e.go()).counts.deleted, 0);
    hidden = false;
    e.box.t += ORPHAN_GRACE_MS - 1;
    e.remote.fault({ op: "list", from: 1, error: "network" });
    assert.notEqual((await e.go()).errors.length, 0);
    e.remote.fault(null);
    hidden = true;
    e.box.t += 2;
    assert.equal((await e.go()).counts.deleted, 0, "the first wait does not count");
  });

  it("thymer-todo-7bd: a gone line that the recheck finds in another collection parks its task, deletes nothing", async () => {
    const { w, e, b } = await old(false);
    w.pair.deleteMode = "delete";
    await w.store.migrate(w.pair, undefined, () => e.box.t - 24 * 3600_000);
    await /** @type {any} */ (await w.t.data.getLineItem(b))?.delete();
    const { locate } = w.store;
    let reads = 0;
    w.store.locate = async (p, g) => (g !== b ? locate(p, g) : reads++ ? "elsewhere" : "gone");
    const r = await e.go();
    assert.deepEqual([r.counts.deleted, r.counts.parked, e.remote.tasks(1).some((/** @type {any} */ x) => x.task.title === "Beta")], [0, 1, true]);
  });

  it("thymer-todo-d9e: a line an Audit sees starts a new wait", async () => {
    const { w, e, b } = await old(false);
    w.pair.deleteMode = "delete";
    const { list, read, locate } = w.store;
    let hidden = true;
    const shown = (/** @type {import("../src/engine.js").LocalTask[]} */ lines) => lines.filter((l) => !hidden || l.guid !== b);
    w.store.list = async (p) => shown(await list(p));
    w.store.read = async (p) => {
      const r = await read(p);
      return { ...r, lines: shown(r.lines) };
    };
    w.store.locate = async (p, g) => (hidden && g === b ? "gone" : locate(p, g));
    assert.equal((await e.go()).counts.deleted, 0);
    hidden = false;
    e.box.t += ORPHAN_GRACE_MS - 1;
    await audit(w.pair, e.deps);
    hidden = true;
    e.box.t += 2;
    assert.equal((await e.go()).counts.deleted, 0, "the first wait does not count");
  });

  it("thymer-todo-df7: the engine watches every store method that lists or locates lines", () => {
    const others = ["create", "update", "setMeta", "park", "remove", "lease", "setLease", "log", "readLog", "dropLog", "pick", "roles", "ensureRecords", "migrate", "clearRebuild", "server", "setServer", "forgetLinks", "readFile", "addFile", "stampFile", "removeFile", "setKnown",
      "titles"]; // the settings panel's, never the engine's (thymer-todo-qotu)
    assert.deepEqual(Object.keys(legacy().store).sort(), [...Object.keys(SHOWS_LINES), ...others].sort());
  });

  it("thymer-todo-d9e: an Audit does not restart the wait", async () => {
    const { w, e, b } = await old(false);
    w.pair.deleteMode = "delete";
    await /** @type {any} */ (await w.t.data.getLineItem(b))?.delete();
    assert.equal((await e.go()).counts.deleted, 0);
    e.box.t += ORPHAN_GRACE_MS - 1;
    await audit(w.pair, e.deps);
    e.box.t += 1;
    assert.equal((await e.go()).counts.deleted, 1);
  });

  it("thymer-todo-d9e: an older build's claim in a collection that is no longer paired holds no deletion back", async () => {
    const { w, e, b } = await old(false);
    w.pair.deleteMode = "delete";
    await w.store.migrate(w.pair, undefined, () => e.box.t - 24 * 3600_000);
    w.t.addCollection("C9");
    w.t.claim(w.t.addRecord("C9", "Vikunja: old"), "target");
    await /** @type {any} */ (await w.t.data.getLineItem(b))?.delete();
    assert.equal((await e.go()).counts.deleted, 1);
  });

  it("migrate moves the claim line with lease and server, and the log records, to the data collection", async () => {
    const { w, claim, entry } = await old(false);
    const { older, ...before } = await w.store.roles(w.pair);
    assert.equal(older, true);
    await w.store.migrate(w.pair, undefined, () => 7);
    const [data] = w.t.dataCollections();
    assert.ok(data);
    const state = w.t.raw(claim).rec;
    assert.deepEqual([w.t.name(state), w.t.colOf(state), w.t.name(w.target)], ["Vikunja sync: state", data.guid, undefined], "the emptied record is trashed");
    assert.deepEqual([w.t.colOf(w.conflicts), w.t.colOf(w.tombstones)], [data.guid, data.guid]);
    assert.deepEqual(await w.store.roles(w.pair), { ...before, target: [state], migrated: 7 });
    assert.deepEqual(await w.store.lease(w.pair), { instance: "A", until: 5, server: "https://v.example" });
    assert.deepEqual((await w.store.readLog(w.pair, "conflict")).map((x) => x.id), [entry]);
  });

  it("a lease taken before migrate is released after the claim line moved", async () => {
    const { w, claim } = await old(false);
    const deps = { store: w.store, instance: "A", now: () => 10, sleep: async () => {} };
    assert.ok(await takeLease(w.pair, deps));
    await w.store.migrate(w.pair);
    assert.equal((await w.store.lease(w.pair))?.instance, "A", "the lease travels with the claim line");
    await releaseLease(w.pair, deps);
    assert.equal(w.t.raw(claim).props[LEASE], undefined);
  });

  it("thymer-todo-f59: migrate calls the hold hook before each move, and a refusal stops the moves", async () => {
    const { w, a, b } = await old(false);
    let calls = 0;
    await assert.rejects(w.store.migrate(w.pair, async () => {
      if (++calls === 3) throw new Error("lost"); // the take, the first move, then the second
    }), (/** @type {any} */ e) => isStore(e) && e.message === "lost");
    assert.deepEqual([w.t.raw(a).rec === w.target, w.t.raw(b).rec === w.target], [false, true]);
    calls = 0;
    await w.store.migrate(w.pair, async () => void calls++);
    assert.ok(calls >= 4, `${calls}`); // one line, the claim line and two log records are left to move
  });

  it("thymer-todo-02h: no hold without work, and what moved while the hold was taken is not moved again", async () => {
    const { w, a } = await old(false);
    const other = createTaskStore(/** @type {any} */ (w.t.sdk));
    let ran = false;
    await w.store.migrate(w.pair, async () => {
      if (ran) return;
      ran = true;
      await other.migrate(w.pair);
      w.t.reset();
    });
    assert.deepEqual([ran, w.t.calls, w.t.name(w.t.raw(a).rec)], [true, [], "Alpha"]);
    let calls = 0;
    await w.store.migrate(w.pair, async () => void calls++);
    assert.equal(calls, 0);
  });

  it("thymer-todo-6ur: a crash before the emptied old record is trashed is repaired on the next load", async () => {
    for (const mine of [false, true]) {
      const { w, claim } = await old(mine);
      w.t.inject("trash", new Error("crash"));
      const crashed = await w.store.migrate(w.pair).then(() => false, () => true);
      assert.equal(crashed, !mine);
      w.t.inject("trash", undefined);
      await createTaskStore(/** @type {any} */ (w.t.sdk)).migrate(w.pair);
      assert.equal(w.t.name(w.target), mine ? "Vikunja: P" : undefined);
      assert.equal(w.t.raw(claim).props[`${META}.from`], undefined);
      w.t.reset();
      await w.store.migrate(w.pair);
      assert.deepEqual(w.t.calls, []);
    }
  });

  it("thymer-todo-w9c: tasks indented under the old reserved line stay visible, each in its own note", async () => {
    const { w, claim } = await old(false);
    const c = w.t.addLine(w.target, { parent: claim, segments: [tx("Under")] });
    const mine = w.t.addLine(w.target, { type: "text", parent: claim, segments: [tx("indented note")] });
    const sub = w.t.addLine(w.target, { parent: c, segments: [tx("Below")] });
    await w.store.migrate(w.pair);
    const listed = await w.store.list(w.pair);
    assert.deepEqual([c, sub].map((g) => listed.find((l) => l.guid === g)?.recordGuid), Array(2).fill(w.t.raw(c).rec));
    assert.deepEqual([w.t.name(w.t.raw(c).rec), w.t.kids(w.target)], ["Under", [mine]], "the user's text line stays behind");
    assert.equal(w.t.kids(w.t.raw(claim).rec, claim).length, 0);
  });

  it("thymer-todo-khb: of two target claims the winner stays the winner, and the other only gives up its tasks", async () => {
    const SERVER = `${META}.server`;
    for (const moved of [false, true]) {
      const { w, claim } = await old(false);
      if (moved) await w.store.migrate(w.pair); // the winner already sits in the data collection
      const second = w.t.addRecord("C1", "Vikunja: again");
      const other = w.t.claim(second, "target");
      w.t.raw(other).props[SERVER] = JSON.stringify("https://other.example");
      const g = w.t.addLine(second, { segments: [tx("Gamma")] });
      const winner = (await w.store.roles(w.pair)).target[0];
      assert.equal(winner, w.t.raw(claim).rec);
      await w.store.migrate(w.pair);
      const roles = await w.store.roles(w.pair);
      assert.deepEqual([roles.target, roles.server], [[w.t.raw(claim).rec], "https://v.example"]);
      assert.equal(w.t.raw(other).props[ROLE], undefined);
      assert.deepEqual([w.t.name(w.t.raw(g).rec), w.t.colOf(w.t.raw(g).rec), w.t.kids(second)], ["Gamma", "C1", [other]]);
    }
  });

  it("thymer-todo-jx4g: a task line left in the old record keeps the claim there, and the next load moves both", async () => {
    const { w, claim } = await old(false);
    let late = "";
    w.t.hooks.afterMove = () => void (late = w.t.addLine(w.target, { segments: [tx("Gamma")] })); // another device, during the moves
    await assert.rejects(w.store.migrate(w.pair), (/** @type {any} */ e) => isStore(e));
    assert.deepEqual([w.t.colOf(w.t.raw(claim).rec), w.t.raw(late).rec], ["C1", w.target], "the claim stays with the line");
    await w.store.migrate(w.pair);
    assert.deepEqual([w.t.name(w.t.raw(late).rec), w.t.colOf(w.t.raw(late).rec), w.t.name(w.target)], ["Gamma", "C1", undefined]);
    assert.notEqual(w.t.colOf(w.t.raw(claim).rec), "C1");
  });

  /**
   * What 0.2.0 left on a collection without the new fields (thymer-todo-jx4g), in the shape of the user's: the claim in
   * the data collection with its stamp, two linked tasks still in the old target record, one with a text and a file below.
   * @param {number} [ago] how long before the engine's clock that migration ran
   */
  async function stuck(ago = 0) {
    const { w, e, claim, a, sub, b } = await old(false);
    w.t.moveLine(claim, w.t.addRecord("C1", "aside")); // so the moves find no task line, as 0.2.0's did
    await w.store.migrate(w.pair, undefined, () => e.box.t - ago);
    w.t.rename(w.target, "Vikunja: Research");
    const file = w.t.addFile(w.target, a, "x.txt", "x");
    assert.deepEqual([w.t.colOf(w.t.raw(claim).rec) === "C1", typeof JSON.parse(w.t.raw(claim).props[`${META}.migrated`])], [false, "number"]);
    return { w, e, claim, a, sub, b, file };
  }

  it("thymer-todo-jx4g: a load moves the tasks a 0.2.0 migration left in the old note, and stamps the migration again", async () => {
    const { w, a, sub, b, file } = await stuck();
    await w.store.migrate(w.pair, undefined, () => 9);
    const [ra, rb] = [w.t.raw(a).rec, w.t.raw(b).rec];
    assert.deepEqual([w.t.name(ra), w.t.name(rb), w.t.colOf(ra), w.t.colOf(rb)], ["Alpha", "Beta", "C1", "C1"]);
    assert.deepEqual([w.t.raw(sub).rec, w.t.raw(file).rec, w.t.kids(ra, a).length], [ra, ra, 3]);
    assert.equal(w.t.name(w.target), undefined, "the emptied note is trashed");
    assert.equal((await w.store.roles(w.pair)).migrated, 9);
    w.t.reset();
    await w.store.migrate(w.pair);
    assert.deepEqual(w.t.calls, [], "the second time writes nothing");
  });

  it("thymer-todo-jx4g: after that repair a line seen gone waits as after a migration, so delete mode deletes nothing", async () => {
    const { w, e, b } = await stuck(48 * 3600_000);
    w.pair.deleteMode = "delete";
    await w.store.migrate(w.pair, undefined, () => e.box.t);
    await /** @type {any} */ (await w.t.data.getLineItem(b))?.delete();
    const r = await e.go();
    const beta = e.remote.tasks(1).some((/** @type {any} */ x) => x.task.title === "Beta");
    assert.deepEqual([r.halted, r.counts.deleted + r.counts.parked, beta], [undefined, 0, true]);
  });

  it("thymer-todo-jx4g: a note is repaired only when it can be shown to be the old target record", async () => {
    /** @type {Array<[string, (x: Awaited<ReturnType<typeof stuck>>) => void]>} */
    const shapes = [
      ["a task's own note named like the old one", (x) => {
        x.w.t.vanish(x.b);
        x.w.t.raw(x.a).segments = [tx("Vikunja: Research")];
      }],
      ["a task line with no link", (x) => void x.w.t.addLine(x.w.target, { segments: [tx("Delta")] })],
      ["a text line of the user's", (x) => void x.w.t.addLine(x.w.target, { type: "text", segments: [tx("my note")] })],
      ["another name", (x) => x.w.t.rename(x.w.target, "Research")],
      ["no migration stamp on the claim", (x) => void delete x.w.t.raw(x.claim).props[`${META}.migrated`]],
    ];
    for (const [shape, make] of shapes) {
      const x = await stuck();
      make(x);
      x.w.t.reset();
      await x.w.store.migrate(x.w.pair);
      assert.equal(x.w.t.raw(x.a).rec, x.w.target, shape);
      assert.equal(x.w.t.calls.some((c) => c.op === "move" || c.op === "createRecord"), false, shape);
    }
  });

  it("thymer-todo-33l: migrate writes old task log lines again as text lines, keeping order, props, picks and restore marks", async () => {
    for (const already of [false, true]) {
      const { w, a } = await old(false);
      if (already) await w.store.migrate(w.pair); // an earlier build moved the records and left their tasks
      const stone = { guid: "g", vikunjaId: 9, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: "Old" }), base: null, mode: "flag" };
      const [t1, t2] = [await w.store.log(w.pair, "tombstone", /** @type {any} */ (stone)), await w.store.log(w.pair, "tombstone", /** @type {any} */ ({ ...stone, at: 2 }))];
      const c2 = await w.store.log(w.pair, "conflict", { ...conflict, guid: "g2", field: "due" });
      await w.store.log(w.pair, "history", conflict);
      const rows = () => Promise.all(/** @type {const} */ (["tombstone", "conflict", "history"]).map((k) => w.store.readLog(w.pair, k)));
      const records = () => [w.t.raw(t1).rec, w.t.raw(c2).rec];
      const [tombs, confs] = records();
      /** @param {string} rec @param {string | null} [up] @returns {any[]} */
      const all = (rec, up = null) => w.t.kids(rec, up).flatMap((g) => [w.t.raw(g), ...all(rec, g)]);
      for (const l of [...all(tombs), ...all(confs)]) if (!l.props[ROLE]) Object.assign(l, { type: "task", status: "none" });
      w.t.raw(t1).status = "done";
      w.t.raw(/** @type {string} */ (w.t.kids(confs, c2)[1])).status = "done"; // the Vikunja choice
      w.t.raw(a).props[META] = JSON.stringify({ v: 1, restores: t1 });
      const strip = (/** @type {any[][]} */ r) => r.map((x) => x.map(({ id, ...rest }) => rest));
      const before = strip(await rows());
      await w.store.migrate(w.pair);
      assert.deepEqual(strip(await rows()), before);
      assert.deepEqual([...all(tombs), ...all(confs)].filter((l) => l.type === "task"), []);
      const [[first, second], conflicts] = await rows();
      assert.deepEqual([first?.picked, second?.picked, conflicts.find((r) => r.entry.guid === "g2")?.picked], [true, false, "remote"]);
      assert.equal(JSON.parse(w.t.raw(a).props[META]).restores, first?.id);
      assert.notEqual(second?.id, t2);
      w.t.reset();
      await w.store.migrate(w.pair);
      assert.deepEqual(w.t.calls, []);
    }
  });

  it("thymer-todo-tgp: after a crash between creating a note and moving the line, the next load uses that note", async () => {
    // the first move is a task line's; in the bare layout it is the claim line's, into the data collection
    for (const w of [(await old(false)).w, legacy()]) {
      const all = async () => (await Promise.all((await w.t.data.getAllCollections()).map((c) => c.getAllRecords()))).flat();
      const before = (await all()).length;
      w.t.inject("move", new Error("crash"));
      w.t.inject("trash", new Error("crash")); // the cleanup of a caught error does not run either
      await assert.rejects(w.store.migrate(w.pair));
      assert.equal((await all()).filter((r) => !w.t.kids(r.guid).length).length, 1, "the crash left an empty note");
      w.t.inject("move", undefined);
      w.t.inject("trash", undefined);
      await createTaskStore(/** @type {any} */ (w.t.sdk)).migrate(w.pair);
      assert.deepEqual((await all()).filter((r) => !w.t.kids(r.guid).length).map((r) => r.getName()), []);
      assert.ok((await all()).length >= before);
    }
  });

  it("thymer-todo-tgp: an empty note of the same name that holds a field value of the user's is not taken", async () => {
    const { w, a } = await old(false);
    w.t.conf("C1").fields = [{ id: "mine", label: "Mine", type: "text", active: true, read_only: false }];
    const card = w.t.addRecord("C1", "Alpha");
    w.t.setValue(card, "mine", "x");
    await w.store.migrate(w.pair);
    assert.notEqual(w.t.raw(a).rec, card);
    assert.deepEqual(w.t.kids(card), []);
  });

  it("thymer-todo-qdz: after a crash between creating a note and writing its line, the next run uses that note", async () => {
    const w = await world();
    const e = engine(w);
    e.remote.seed(1, task({ title: "A" }));
    const named = async () => (await (await w.t.data.getAllCollections())[0]?.getAllRecords() ?? []).filter((r) => r.getName() === "A");
    w.t.inject("createLineItem", new Error("crash"));
    w.t.inject("trash", new Error("crash")); // the cleanup of a caught error does not run either
    await e.go().catch(() => {});
    const [left] = await named();
    assert.ok(left && !w.t.kids(left.guid).length, "the crash left an empty note");
    w.t.inject("createLineItem", undefined);
    w.t.inject("trash", undefined);
    await e.go();
    assert.deepEqual([(await named()).map((r) => r.guid), (await w.store.list(w.pair)).map((l) => l.recordGuid)], [[left.guid], [left.guid]]);
  });

  it("thymer-todo-qdz: a new task takes no note with a field value of the user's, and a failed write trashes no note it did not make", async () => {
    const w = await world();
    w.t.conf("C1").fields = [{ id: "mine", label: "Mine", type: "text", active: true, read_only: false }];
    const card = w.t.addRecord("C1", "A");
    w.t.setValue(card, "mine", "x");
    const spare = w.t.addRecord("C1", "B");
    await w.store.list(w.pair);
    const a = await w.store.create(w.pair, task({ title: "A" }), null, null);
    assert.notEqual(w.t.raw(a).rec, card);
    w.t.inject("createLineItem", null);
    await assert.rejects(w.store.create(w.pair, task({ title: "B" }), null, null));
    assert.equal(w.t.name(spare), "B");
  });

  it("thymer-todo-6lc: an empty note with back references is not spare: not taken for a task, not trashed", async () => {
    const w = await world();
    const linked = w.t.addRecord("C1", "A");
    w.t.refer(linked);
    await w.store.list(w.pair);
    const a = await w.store.create(w.pair, task({ title: "A" }), null, null);
    assert.notEqual(w.t.raw(a).rec, linked);
    const b = await w.store.create(w.pair, task({ title: "B" }), null, null);
    const rec = w.t.raw(b).rec;
    w.t.refer(rec);
    await w.store.remove(b, w.pair);
    assert.equal(w.t.name(rec), "B");
  });

  it("thymer-todo-23xo: the `collection` property Thymer sets on every note is not the user's: an emptied note is trashed", async () => {
    const w = await world();
    w.t.conf("C1").fields = [{ id: "collection", label: "Collection", type: "record", active: true, read_only: false }];
    await w.store.list(w.pair);
    const b = await w.store.create(w.pair, task({ title: "B" }), null, null);
    const rec = w.t.raw(b).rec;
    w.t.setValue(rec, "collection", "C1"); // as the real SDK reports every note
    await w.store.remove(b, w.pair);
    assert.equal(w.t.name(rec), undefined, "the empty note is in the trash");
  });

  it("thymer-todo-9z8: a crash in the middle of rewriting an entry shows it once, and the next load leaves one line", async () => {
    for (const kind of /** @type {const} */ (["tombstone", "conflict"])) {
      const { w, a } = await old(false);
      const stone = { guid: "g", vikunjaId: 9, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: "Old" }), base: null, mode: "flag" };
      if (kind === "tombstone") await w.store.log(w.pair, kind, /** @type {any} */ (stone));
      const [row] = await w.store.readLog(w.pair, kind);
      const id = /** @type {string} */ (row?.id);
      const rec = w.t.raw(id).rec;
      Object.assign(w.t.raw(id), { type: "task", status: "done" });
      w.t.raw(a).props[META] = JSON.stringify({ v: 1, restores: id });
      w.t.inject("setMetaProperty", (/** @type {string} */ guid) => { if (guid === id) throw new Error("crash"); });
      await assert.rejects(w.store.migrate(w.pair));
      const entries = () => w.t.kids(rec).filter((g) => w.t.raw(g).props[`${META}.entry`] !== undefined);
      assert.equal(entries().length, 2, "both lines claim the entry");
      const rows = await w.store.readLog(w.pair, kind);
      assert.equal(rows.length, 1);
      w.t.inject("setMetaProperty", undefined);
      await createTaskStore(/** @type {any} */ (w.t.sdk)).migrate(w.pair);
      assert.deepEqual(entries(), [rows[0]?.id]);
      assert.equal(JSON.parse(w.t.raw(a).props[META]).restores, rows[0]?.id);
      if (kind === "tombstone") assert.equal(rows[0]?.picked, true);
    }
  });

  it("thymer-todo-65i: a crash while an entry's choice lines are written again keeps both choices and the pick, and leaves no copy", async () => {
    const { w, entry } = await old(false);
    const rec = w.t.raw(entry).rec;
    for (const g of [entry, ...w.t.kids(rec, entry)]) Object.assign(w.t.raw(g), { type: "task", status: "none" });
    w.t.raw(/** @type {string} */ (w.t.kids(rec, entry)[1])).status = "done"; // the Vikunja choice
    const before = await w.store.readLog(w.pair, "conflict");
    let made = 0;
    w.t.inject("createLineItem", () => { if (++made === 3) throw new Error("crash"); }); // the entry, its first choice, then the second
    await assert.rejects(w.store.migrate(w.pair));
    w.t.inject("createLineItem", undefined);
    await createTaskStore(/** @type {any} */ (w.t.sdk)).migrate(w.pair);
    const rows = await w.store.readLog(w.pair, "conflict");
    assert.deepEqual(rows.map(({ id, ...r }) => r), before.map(({ id, ...r }) => ({ ...r, picked: "remote" })));
    assert.equal(w.t.kids(w.t.raw(/** @type {string} */ (rows[0]?.id)).rec).length, 2, "the claim line and the entry");
  });

  for (const deleteMode of /** @type {const} */ (["flag", "delete"])) {
    it(`thymer-todo-s41: a migration on another device during this one's listing deletes nothing (${deleteMode})`, async () => {
      const { w, e, a, b, sub } = await old(); // a line of the user's own keeps the old record
      let armed = false;
      // the second device: its list takes the old record list, then the first device migrates before it reads the lines
      const stale = {
        ...w.t.data,
        getAllCollections: async () => (await w.t.data.getAllCollections()).map((c) => (c.getGuid() !== "C1" ? c : {
          ...c,
          getAllRecords: async () => {
            const records = await c.getAllRecords();
            if (armed) {
              armed = false;
              await w.store.migrate(w.pair);
            }
            return records;
          },
        })),
      };
      const store = createTaskStore(/** @type {any} */ ({ ...w.t.sdk, data: stale }));
      const read = store.read; // the run's one scan of the pair (thymer-todo-6oa)
      store.read = (pair) => ((armed = true), read(pair));
      w.pair.deleteMode = deleteMode;
      const box = { t: 1_800_000_000_000 };
      const config = { baseUrl: "https://v.example", intervalMinutes: 5, fullMinutes: 60, pairs: [w.pair] };
      const r = await sync(w.pair, { store, remote: e.remote, cache: newCache(), instance: "B", now: () => box.t, config, authBaseUrl: config.baseUrl, sleep: async (ms) => void (box.t += ms) }, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
      assert.deepEqual([r.halted, r.errors], [undefined, []]);
      assert.notEqual(w.t.raw(a).rec, w.target, "the migration ran");
      assert.deepEqual(e.remote.tasks(1).map((t) => t.reserved), [[], [], []]);
      assert.deepEqual([a, b, sub].map((g) => !!w.t.raw(g)), [true, true, true]);
    });
  }

  it("thymer-todo-jep: read takes the roles and the lines from the scan after a torn one", async () => {
    const { w, a, b, sub } = await old();
    let calls = 0;
    // Another device migrates after this one listed the records and before it read their lines. The first call looks
    // for the data collection's claim; the second lists the records.
    const stale = {
      ...w.t.data,
      getAllCollections: async () => (await w.t.data.getAllCollections()).map((c) => (c.getGuid() !== "C1" ? c : {
        ...c,
        getAllRecords: async () => {
          const records = [...(await c.getAllRecords())]; // the list as it was, without the notes the migration makes
          if (++calls === 2) await w.store.migrate(w.pair);
          return records;
        },
      })),
    };
    const { roles, lines } = await createTaskStore(/** @type {any} */ ({ ...w.t.sdk, data: stale })).read(w.pair);
    assert.equal(roles.target.length, 1);
    assert.deepEqual(lines.map((l) => l.guid).sort(), [a, b, sub].sort());
  });

  it("thymer-todo-s41: a task that is back by the time the lease is held is not parked", async () => {
    for (const how of /** @type {const} */ (["elsewhere", "gone"])) {
      const { w, e, b, claim } = await old(false); // b has no sub-task
      await w.store.migrate(w.pair);
      const rec = w.t.raw(b).rec;
      if (how === "elsewhere") w.t.moveLine(b, w.t.addRecord("C2"));
      else Object.assign(w.t.raw(b), { type: "text", status: null });
      w.t.inject("setMetaProperty", (/** @type {string} */ guid) => {
        if (guid !== claim) return; // the lease, on the claim line
        w.t.inject("setMetaProperty", undefined);
        if (how === "elsewhere") w.t.moveLine(b, rec);
        else Object.assign(w.t.raw(b), { type: "task", status: "none" });
      });
      const r = await e.go();
      assert.deepEqual([r.halted, r.errors, r.counts.parked, r.counts.stale], [undefined, [], 0, 1], how);
      assert.deepEqual(e.remote.tasks(1).map((t) => t.reserved), [[], [], []], how);
      assert.deepEqual(await w.store.readLog(w.pair, "tombstone"), [], how);
    }
  });

  it("thymer-todo-mkt: a crash after the old line gave up its entry leaves no orphaned task line", async () => {
    const { w } = await old(false);
    const id = await w.store.log(w.pair, "conflict", { ...conflict, guid: "g3" });
    const rec = w.t.raw(id).rec;
    Object.assign(w.t.raw(id), { type: "task", status: "none" });
    w.t.inject("delete", (/** @type {string} */ guid) => { if (guid === id) throw new Error("crash"); });
    await assert.rejects(w.store.migrate(w.pair));
    assert.equal(w.t.raw(id).props[`${META}.entry`], undefined, "the entry is released, the line is not deleted");
    w.t.inject("delete", undefined);
    await createTaskStore(/** @type {any} */ (w.t.sdk)).migrate(w.pair);
    assert.equal(w.t.raw(id), undefined);
    assert.deepEqual(w.t.kids(rec).filter((g) => w.t.raw(g).type === "task"), []);
    w.t.reset();
    await w.store.migrate(w.pair);
    assert.deepEqual(w.t.calls, []);
  });

  it("migrate that cannot move a line leaves it and no empty note", async () => {
    const { w, a } = await old(false);
    const before = await count(w);
    w.t.inject("move", null);
    await assert.rejects(w.store.migrate(w.pair), (/** @type {any} */ e) => isStore(e) && e.op === "migrate");
    assert.equal(w.t.raw(a).rec, w.target);
    assert.equal(await count(w), before);
    const bare = legacy(); // only the claim line to move
    w.t.inject("move", undefined);
    bare.t.inject("move", null);
    await assert.rejects(bare.store.migrate(bare.pair), (/** @type {any} */ e) => isStore(e) && e.op === "migrate");
    assert.deepEqual((await bare.store.roles(bare.pair)).target, [bare.target]);
    const [data] = await bare.t.data.getAllCollections().then((all) => all.filter((c) => c.getGuid() !== "C1"));
    assert.equal((await data?.getAllRecords())?.length, 0);
  });
});

describe("Thymer adapter: plugin data stays out of the user's collection (thymer-todo-ywe)", () => {
  it("the role records live in one hidden data collection, made once and shared by pairs", async () => {
    const w = await world();
    await w.store.ensureRecords({ ...w.pair, id: "q", collectionGuid: "C2" }, { activate: true });
    const marked = w.t.dataCollections();
    assert.equal(marked.length, 1);
    assert.deepEqual(marked[0]?.conf, { custom: { vikunjaSyncData: true }, name: "Vikunja Sync data", sidebar_display_mode: { mode: "hidden_completely" }, show_sidebar_items: false, show_cmdpal_items: false });
    assert.deepEqual([w.state, w.conflicts, w.tombstones].map((r) => w.t.colOf(r)), Array(3).fill(marked[0]?.guid));
  });

  it("thymer-todo-ctv: a data collection seen before its marker is known by its role claims", async () => {
    const w = await world();
    const [data] = w.t.dataCollections();
    Object.assign(/** @type {any} */ (data), { name: "New collection", conf: { custom: {} } });
    const second = createTaskStore(/** @type {any} */ (w.t.sdk)); // another device
    w.t.reset();
    assert.deepEqual((await second.roles(w.pair)).target, [w.state]);
    await second.ensureRecords(w.pair, { activate: true });
    assert.deepEqual(w.t.calls.filter((c) => c.op === "createCollection" || c.op === "createRecord"), []);
  });

  // Two devices that upgrade before either has synced can each make one: the SDK cannot say what is still on its way.
  it("thymer-todo-ctv: a second data collection, once synced, changes no task on either side", async () => {
    const w = await world();
    w.pair.deleteMode = "delete";
    const e = engine(w);
    w.t.addLine(w.target, { segments: [tx("Alpha")] });
    assert.equal((await e.go({ allowInitialMatch: true })).halted, undefined);
    w.t.addCollection("D2");
    await (await w.t.data.getAllCollections()).find((c) => c.getGuid() === "D2")?.saveConfiguration(/** @type {any} */ ({ custom: { vikunjaSyncData: true } }));
    const theirs = w.t.addRecord("D2", "Vikunja sync: state");
    w.t.addLine(theirs, { type: "text", props: { [ROLE]: JSON.stringify({ role: "target", projectId: 1, collectionGuid: "C1" }) } });
    assert.deepEqual((await w.store.roles(w.pair)).target, [w.state, theirs]);
    w.t.reset();
    e.remote.resetCounters();
    const r = await e.go();
    assert.deepEqual([r.halted, r.counts.deleted, r.counts.parked, r.counts.created, e.remote.writes], [undefined, 0, 0, 0, 0]);
    await w.store.ensureRecords(w.pair, { activate: true });
    assert.deepEqual(w.t.calls.filter((c) => c.op === "createCollection" || c.op === "createRecord"), []);
    assert.deepEqual((await audit(w.pair, e.deps)).roleConflicts, [theirs]);
  });

  // The other device's state record can have the lower GUID and win: it is new, so it asks for a rebuild and holds no server.
  it("thymer-todo-ctv: a winning state record that is new writes nothing until the server is confirmed", async () => {
    const w = await world();
    w.pair.deleteMode = "delete";
    const e = engine(w);
    w.t.addLine(w.target, { segments: [tx("Alpha")] });
    assert.equal((await e.go({ allowInitialMatch: true })).halted, undefined);
    const claim = /** @type {string} */ (w.t.kids(w.state)[0]);
    w.t.raw(claim).props = { [ROLE]: JSON.stringify({ role: "target", projectId: 1, collectionGuid: "C1", rebuild: true }) };
    e.remote.resetCounters();
    const r = await e.go();
    assert.deepEqual([r.halted, r.counts.deleted, r.counts.parked, r.counts.created, e.remote.writes, e.remote.tasks(1).length], ["server", 0, 0, 0, 0, 1]);
  });

  /** The pair's second role record, as another device's Activate makes it. @param {Awaited<ReturnType<typeof world>>} w @param {string} role @param {Record<string, any>} [props] */
  const second = async (w, role, props = {}) => {
    w.t.addCollection("D2");
    await (await w.t.data.getAllCollections()).find((c) => c.getGuid() === "D2")?.saveConfiguration(/** @type {any} */ ({ custom: { vikunjaSyncData: true } }));
    const rec = w.t.addRecord("D2", `Vikunja sync: ${role}`);
    w.t.addLine(rec, { type: "text", props: { [ROLE]: JSON.stringify({ role, projectId: 1, collectionGuid: "C1" }), ...props } });
    return rec;
  };

  it("thymer-todo-a8z: the migration time on any state record holds, not only the winning one's", async () => {
    const w = await world();
    await second(w, "target", { "davdittrich.vikunja-sync.migrated": "7" });
    assert.equal((await w.store.roles(w.pair)).migrated, 7);
  });

  it("thymer-todo-4s5: a rebuild is asked only when every state record asks it", async () => {
    const w = await world();
    assert.equal((await w.store.roles(w.pair)).rebuild, true);
    await second(w, "target");
    assert.equal((await w.store.roles(w.pair)).rebuild, false);
  });

  it("thymer-todo-p84: an entry in a second log record is read, picked and dropped", async () => {
    const w = await world();
    const tomb = { guid: "g2", vikunjaId: 4, side: /** @type {const} */ ("thymer"), recordGuid: "r1", at: 7, reason: /** @type {const} */ ("deleted"), survivor: task({ title: "S" }), base: null, mode: /** @type {const} */ ("flag") };
    const mine = await w.store.log(w.pair, "tombstone", tomb);
    const theirs = await second(w, "tombstones");
    const other = w.t.addLine(theirs, { type: "text", props: { "davdittrich.vikunja-sync.entry": JSON.stringify({ kind: "tombstone", entry: tomb }) } });
    await w.store.roles(w.pair); // every run starts with it
    const ids = async () => (await w.store.readLog(w.pair, "tombstone")).map((r) => r.id).sort();
    assert.deepEqual(await ids(), [mine, other].sort());
    await w.store.pick(w.pair, "tombstone", other, undefined);
    assert.equal((await w.store.readLog(w.pair, "tombstone")).find((r) => r.id === other)?.picked, true);
    await w.store.dropLog(w.pair, "tombstone", [other]);
    assert.deepEqual(await ids(), [mine]);
  });

  it("a claim belongs to the collection it names: two pairs on one project do not share records", async () => {
    const w = await world();
    const other = { ...w.pair, id: "q", collectionGuid: "C2" };
    assert.deepEqual((await w.store.roles(other)).target, []);
    const theirs = await w.store.ensureRecords(other, { activate: true });
    assert.deepEqual((await w.store.roles(w.pair)).target, [w.state]);
    assert.notEqual(theirs.target[0], w.state);
  });

  it("a task line in a data record is out of scope", async () => {
    const w = await world();
    const g = w.t.addLine(w.state, { segments: [tx("A")] });
    assert.deepEqual(await w.store.list(w.pair), []);
    assert.equal(await w.store.locate(w.pair, g), "elsewhere");
    assert.equal(await w.store.update(g, { title: "B" }, task({ title: "A" }), undefined, w.pair), "stale");
  });

  it("a data collection that Thymer refuses to mark is a StoreError", async () => {
    const t = fakeSdk();
    t.addCollection("C1");
    const store = createTaskStore(/** @type {any} */ (t.sdk));
    t.inject("saveConfiguration", false);
    const pair = /** @type {Pair} */ ({ id: "p", collectionGuid: "C1", projectId: 1 });
    await assert.rejects(store.ensureRecords(pair, { activate: true }), (/** @type {any} */ e) => isStore(e) && e.op === "ensureRecords");
  });
});

describe("Thymer adapter: table and board views (thymer-todo-go4)", () => {
  const FIELDS_META = `${META}.fields`;
  const date = (/** @type {number} */ d) => FakeDateTime.dateOnly(2026, 2, d).value(); // March
  /** A synced pair: the Vikunja tasks each in a note of their own. @param {Array<Partial<Task>>} tasks @param {Partial<Pair>} [over] */
  async function synced(tasks, over = {}) {
    const w = await world();
    Object.assign(w.pair, over);
    const e = engine(w);
    const ids = tasks.map((t) => e.remote.seed(1, task(t)));
    const run = async (/** @type {any} */ o = {}) => {
      const r = await e.go(o);
      assert.deepEqual([r.halted, r.errors], [undefined, []]);
    };
    await run();
    const listed = await w.store.list(w.pair);
    const at = ids.map((id) => {
      const l = /** @type {any} */ (listed.find((x) => x.meta?.vikunjaId === id));
      return { id, guid: /** @type {string} */ (l.guid), rec: /** @type {string} */ (l.recordGuid) };
    });
    /** Nothing is written by a further run and load, on either side. */
    const quiet = async () => {
      w.t.reset();
      e.remote.resetCounters();
      await run();
      await w.store.migrate(w.pair);
      assert.deepEqual([w.t.calls, e.remote.writes], [[], 0]);
    };
    const remote = (/** @type {number} */ id) => /** @type {any} */ (e.remote.row(id)).task;
    return { w, e, at, run, quiet, remote };
  }

  it("Activate adds the plugin's fields and three views once, and leaves the user's alone", async () => {
    const t = fakeSdk();
    t.addCollection("C1");
    const mine = { id: "f1", label: "Due", type: "datetime", active: true, read_only: false };
    const view = { id: "v1", label: "Table", type: "table", field_ids: ["f1"] };
    Object.assign(t.conf("C1"), { name: "Todo", fields: [mine], views: [view] });
    const store = createTaskStore(/** @type {any} */ (t.sdk));
    const pair = /** @type {Pair} */ ({ id: "p", collectionGuid: "C1", projectId: 1, deleteMode: "flag", prefer: "none", active: true });
    await store.ensureRecords(pair, { activate: true });
    const conf = t.conf("C1");
    assert.deepEqual(conf.fields.map((/** @type {any} */ f) => [f.id, f.label, f.type]), [["f1", "Due", "datetime"], ["vs_status", "Vikunja status", "choice"], ["vs_due", "Vikunja due", "datetime"], ["vs_start", "Vikunja start", "datetime"], ["vs_labels", "Vikunja labels", "hashtag"], ["vs_priority", "Vikunja priority", "choice"], ["vs_assignees", "Vikunja assignees", "text"], ["vs_line", "Vikunja line", "text"]]);
    assert.deepEqual(conf.views.map((/** @type {any} */ v) => [v.id, v.type, v.group_by_field_id]), [["v1", "table", undefined], ["vs_table", "table", null], ["vs_board", "board", "vs_status"], ["vs_calendar", "calendar", "vs_due"]]);
    assert.deepEqual([conf.name, conf.fields[0], conf.views[0], conf.views[1].field_ids], ["Todo", mine, view, ["title", "vs_status", "vs_due", "vs_start", "vs_labels", "vs_priority", "vs_assignees"]]);
    assert.deepEqual(conf.fields.find((/** @type {any} */ f) => f.id === "vs_priority").choices.map((/** @type {any} */ c) => [c.id, c.label]), [["0", "None"], ["1", "Low"], ["2", "Medium"], ["3", "High"], ["4", "Urgent"], ["5", "Do now"]]);
    t.reset();
    await store.ensureRecords(pair, { activate: true });
    await store.migrate(pair);
    assert.deepEqual(t.calls, []);
  });

  it("thymer-todo-au1: a deleted view or field stays deleted at load; Activate adds it again", async () => {
    const s = await synced([{ title: "A" }]);
    const conf = s.w.t.conf("C1");
    conf.views = conf.views.filter((/** @type {any} */ v) => v.id !== "vs_board");
    conf.fields = conf.fields.filter((/** @type {any} */ f) => f.id !== "vs_start");
    const ids = () => [s.w.t.conf("C1").fields.map((/** @type {any} */ f) => f.id), s.w.t.conf("C1").views.map((/** @type {any} */ v) => v.id)];
    const before = ids();
    await s.quiet();
    assert.deepEqual(ids(), before);
    await s.w.store.ensureRecords(s.w.pair, { activate: true });
    assert.ok(ids()[0].includes("vs_start") && ids()[1].includes("vs_board"));
  });

  it("thymer-todo-au1: a collection with none of the fields gets them at load", async () => {
    const s = await synced([{ title: "A" }]);
    Object.assign(s.w.t.conf("C1"), { fields: [], views: [] });
    await s.w.store.migrate(s.w.pair);
    assert.deepEqual([s.w.t.conf("C1").fields.length, s.w.t.conf("C1").views.length], [7, 3]);
  });

  it("a synced main task fills the fields; a sub-task has none; a user field named like ours stays", async () => {
    const w = await world();
    w.t.conf("C1").fields.push({ id: "f1", label: "Vikunja status", type: "text", active: true, read_only: false });
    const e = engine(w);
    const id = e.remote.seed(1, task({ title: "A", done: true, due: "2026-03-05", start: "2026-03-01", labels: ["x"] }));
    e.remote.seed(1, task({ title: "Sub", due: "2026-03-09", parent: id }));
    await e.go();
    const listed = await w.store.list(w.pair);
    const [main, sub] = ["A", "Sub"].map((title) => /** @type {any} */ (listed.find((l) => l.task.title === title)));
    assert.deepEqual(w.t.values(main.recordGuid), { vs_status: "done", vs_due: date(5), vs_start: date(1), vs_labels: ["x"], vs_line: main.guid });
    assert.equal(sub.recordGuid, main.recordGuid);
    assert.equal(w.t.raw(sub.guid).props[FIELDS_META], undefined);
  });

  it("thymer-todo-c8m: a mirror whose every field write is refused still links the task", async () => {
    const w = await world();
    const e = engine(w);
    const g = w.t.addLine(w.t.addRecord("C1"), { segments: [tx("N")] });
    w.t.inject("setValue", new Error("field refused"));
    const r = await e.go();
    assert.deepEqual([r.halted, r.errors], [undefined, []]);
    assert.equal(typeof (await row(w, g)).meta?.vikunjaId, "number");
  });

  it("thymer-todo-2ub: a renamed status choice still mirrors by id, and a field that cannot be written blocks no link write", async () => {
    const s = await synced([{ title: "A" }]);
    const [a] = s.at;
    for (const c of s.w.t.conf("C1").fields[0].choices) c.label = `renamed ${c.label}`;
    s.w.t.raw(a.guid).status = "done";
    await s.run();
    assert.deepEqual([s.w.t.values(a.rec).vs_status, s.remote(a.id).done], ["done", true]);
    s.w.t.raw(a.guid).segments = [tx("B")];
    await s.run();
    assert.equal((await row(s.w, a.guid)).meta.base.title, "B");
    const e = { guid: a.guid, vikunjaId: a.id, field: /** @type {const} */ ("due"), local: "2026-03-01", remote: "2026-03-02" };
    await s.w.store.log(s.w.pair, "conflict", e);
    assert.equal((await s.w.store.readLog(s.w.pair, "conflict")).length, 1);
  });

  it("thymer-todo-2wn: a table edit after a refused field write still wins", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.refuse("vs_due");
    s.e.remote.edit(a.id, { due: "2026-03-08" });
    await s.run();
    await s.run();
    assert.equal(s.remote(a.id).due, "2026-03-08", "the old field value is no edit");
    s.w.t.refuse();
    s.w.t.setValue(a.rec, "vs_due", date(11));
    await s.run();
    assert.deepEqual([s.remote(a.id).due, (await cur(s.w, a.guid)).due, s.w.t.values(a.rec).vs_due], ["2026-03-11", "2026-03-11", date(11)]);
    await s.quiet();
  });

  it("thymer-todo-2wn: a refused field write is made by the task's next setMeta, not before", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.refuse("vs_due");
    s.e.remote.edit(a.id, { due: "2026-03-08" });
    await s.run();
    s.w.t.refuse();
    await s.quiet();
    assert.deepEqual(s.w.t.values(a.rec).vs_due, date(5));
    s.e.remote.edit(a.id, { title: "B" });
    await s.run();
    assert.equal(s.w.t.values(a.rec).vs_due.day, 8);
    await s.quiet();
  });

  it("thymer-todo-aph: with another device holding the lease, a pending field writes nothing", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.refuse("vs_due");
    s.e.remote.edit(a.id, { due: "2026-03-08" });
    await s.run();
    s.w.t.refuse();
    s.e.remote.edit(a.id, { title: "B" }); // a pending field alone plans no write, so the run would take no lease
    // the engine's clock, not Date.now(): a lease it reads as expired holds nothing back (thymer-todo-ig8)
    await s.w.store.setLease(s.w.pair, { instance: "other", until: s.e.box.t + 60_000 });
    s.w.t.reset();
    s.e.remote.resetCounters();
    assert.equal((await s.e.go()).halted, "lease");
    assert.deepEqual([s.w.t.calls, s.e.remote.writes], [[], 0]);
  });

  it("thymer-todo-3hb: after a refused due clear, a start set in the table stays a start", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.refuse("vs_due");
    s.e.remote.edit(a.id, { due: null });
    await s.run();
    s.w.t.refuse();
    s.w.t.setValue(a.rec, "vs_start", date(3));
    await s.run();
    assert.deepEqual([s.remote(a.id).start, s.remote(a.id).due], ["2026-03-03", null]);
    assert.deepEqual([s.w.t.values(a.rec).vs_start, s.w.t.values(a.rec).vs_due], [date(3), null]);
    await s.quiet();
  });

  for (const [pending, edited, day] of /** @type {const} */ ([["due", "start", 3], ["start", "due", 11]])) {
    it(`thymer-todo-3hb: after a refused ${pending} write, a ${edited} edit in the table keeps both dates`, async () => {
      const s = await synced([{ title: "A", [pending]: "2026-03-05" }]);
      const [a] = s.at;
      s.w.t.refuse(`vs_${pending}`);
      s.e.remote.edit(a.id, { [pending]: "2026-03-08" });
      await s.run();
      s.w.t.refuse();
      s.w.t.setValue(a.rec, `vs_${edited}`, date(day));
      await s.run();
      const want = /** @type {Record<string, string>} */ ({ [pending]: "2026-03-08", [edited]: `2026-03-${String(day).padStart(2, "0")}` });
      assert.deepEqual([s.remote(a.id).start, s.remote(a.id).due], [want.start, want.due]);
      const held = s.w.t.values(a.rec);
      assert.deepEqual([held.vs_start.day, held.vs_due.day], edited === "start" ? [3, 8] : [8, 11]);
      await s.quiet();
    });
  }

  for (const [from, to] of /** @type {const} */ ([["start", "due"], ["due", "start"]])) {
    it(`thymer-todo-beg: a date that moves from ${from} to ${to} moves its field, and a later table edit syncs`, async () => {
      const s = await synced([{ title: "A", [from]: "2026-03-05" }]);
      const [a] = s.at;
      s.e.remote.edit(a.id, { [from]: null, [to]: "2026-03-05" });
      await s.run();
      const held = () => ["vs_start", "vs_due"].map((f) => s.w.t.values(a.rec)[f] ?? null);
      assert.deepEqual(held(), to === "due" ? [null, date(5)] : [date(5), null]);
      s.w.t.setValue(a.rec, `vs_${to}`, date(9));
      await s.run();
      assert.equal(s.remote(a.id)[to], "2026-03-09");
      await s.quiet();
    });
  }

  it("a board drag sets Vikunja done on an incremental run, and ticks the line", async () => {
    const s = await synced([{ title: "A" }]);
    const [a] = s.at;
    s.w.t.setValue(a.rec, "vs_status", "done");
    await s.run({ kind: "incremental" });
    assert.deepEqual([s.remote(a.id).done, s.w.t.raw(a.guid).status], [true, "done"]);
    await s.quiet();
  });

  it("thymer-todo-b38: a status of the user's own stays while the line is open, and a later drag to Done still syncs", async () => {
    const s = await synced([{ title: "A" }]);
    const [a] = s.at;
    s.w.t.conf("C1").fields[0].choices.push({ id: "doing", label: "Doing", active: true });
    s.w.t.setValue(a.rec, "vs_status", "doing");
    await s.run();
    s.w.t.raw(a.guid).segments = [tx("A2")];
    await s.run();
    assert.deepEqual([s.w.t.values(a.rec).vs_status, s.w.t.raw(a.guid).status, s.remote(a.id).done], ["doing", "none", false]);
    await s.quiet();
    s.w.t.setValue(a.rec, "vs_status", "done");
    await s.run();
    assert.deepEqual([s.w.t.raw(a.guid).status, s.remote(a.id).done], ["done", true]);
    s.w.t.setValue(a.rec, "vs_status", "doing");
    await s.run();
    assert.equal(s.remote(a.id).done, true, "no edit: the line is done");
    s.w.t.raw(a.guid).segments = [tx("A3")];
    await s.run();
    assert.equal(s.w.t.values(a.rec).vs_status, "done", "a done line overwrites it");
  });

  it("a ticked line moves the card; a table edit of due and labels syncs to the line and Vikunja", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.raw(a.guid).status = "done";
    await s.run();
    assert.equal(s.w.t.values(a.rec).vs_status, "done");
    s.w.t.setValue(a.rec, "vs_due", date(9));
    s.w.t.setValue(a.rec, "vs_labels", ["#Home"]);
    await s.run();
    assert.deepEqual([s.remote(a.id).due, s.remote(a.id).labels], ["2026-03-09", ["home"]]);
    assert.deepEqual([(await cur(s.w, a.guid)).due, segs(s.w, a.guid).filter((x) => x.type === "hashtag")], ["2026-03-09", [tag("#home")]]);
    s.w.t.setValue(a.rec, "vs_due", null);
    await s.run();
    assert.equal(s.remote(a.id).due, null);
    await s.quiet();
  });

  it("a value edited in both the line and the field keeps the line's, and the field follows", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.setValue(a.rec, "vs_due", date(9));
    s.w.t.raw(a.guid).segments = [tx("A "), day(2026, 3, 7)];
    await s.run();
    assert.deepEqual([s.remote(a.id).due, s.w.t.values(a.rec).vs_due], ["2026-03-07", date(7)]);
    s.w.t.setValue(a.rec, "vs_due", date(11));
    await s.run();
    assert.equal(s.remote(a.id).due, "2026-03-11", "a later table edit is not lost");
    await s.quiet();
  });

  it("round trips write nothing: a due time, a start alone, labels with / and non-ASCII letters", async () => {
    const s = await synced([{ title: "T", due: "2026-03-05T08:30:00Z" }, { title: "S", start: "2026-03-05" }, { title: "L", labels: ["a/b", "größe"] }]);
    const [t, start, l] = s.at;
    assert.deepEqual([(await cur(s.w, start.guid)).start, s.w.t.values(start.rec).vs_start, s.w.t.values(start.rec).vs_due ?? null], ["2026-03-05", date(5), null]);
    assert.notEqual(s.w.t.values(t.rec).vs_due.hours, undefined);
    assert.deepEqual(s.w.t.values(l.rec).vs_labels, ["a/b", "größe"]);
    await s.quiet();
  });

  it("the first load over empty fields fills them from the lines and changes nothing in Vikunja", async () => {
    const s = await synced([{ title: "A", done: true, due: "2026-03-05", labels: ["x"] }]);
    const [a] = s.at;
    const filled = s.w.t.values(a.rec);
    for (const k of Object.keys(filled)) s.w.t.setValue(a.rec, k, null);
    delete s.w.t.raw(a.guid).props[FIELDS_META];
    s.e.remote.resetCounters();
    await s.run();
    assert.equal(s.e.remote.writes, 0, "no stamp: the line wins");
    let holds = 0;
    await s.w.store.migrate(s.w.pair, async () => void holds++);
    assert.ok(holds >= 2, `${holds}`);
    assert.deepEqual(s.w.t.values(a.rec), filled);
    await s.quiet();
  });

  it("fields of a record whose first task has no stamp for it are ignored until migrate fills them", async () => {
    const s = await synced([{ title: "A" }]);
    const [a] = s.at;
    s.w.t.raw(a.guid).props[FIELDS_META] = JSON.stringify({ ...JSON.parse(s.w.t.raw(a.guid).props[FIELDS_META]), rec: "elsewhere" });
    s.w.t.setValue(a.rec, "vs_status", "done");
    await s.run();
    assert.equal(s.remote(a.id).done, false);
    await s.w.store.migrate(s.w.pair);
    assert.equal(s.w.t.values(a.rec).vs_status, "open");
    await s.quiet();
  });

  it("deleting the main task writes none of its values to the promoted child", async () => {
    const s = await synced([{ title: "A", done: true, due: "2026-03-05", labels: ["x"] }]);
    const [a] = s.at;
    const child = await s.w.store.create(s.w.pair, task({ title: "C" }), null, a.guid);
    s.w.t.setValue(a.rec, "vs_due", date(20));
    await s.w.store.remove(a.guid, s.w.pair);
    const now = await cur(s.w, child);
    assert.deepEqual([now.done, now.due, now.labels], [false, null, []]);
    assert.deepEqual(s.w.t.values(a.rec), { vs_status: "open", vs_due: null, vs_labels: [], vs_line: child }); // the start never held a value
  });

  it("thymer-todo-s56: a main task moved under another note's task leaves the fields to the task that stays", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }, { title: "B" }]);
    const [a, b] = s.at;
    const l = await s.w.store.create(s.w.pair, task({ title: "L" }), null, null, a.rec);
    await s.run();
    const lid = /** @type {number} */ ((await row(s.w, l)).meta?.vikunjaId);
    s.e.remote.edit(a.id, { parent: b.id });
    await s.run();
    assert.equal(s.w.t.raw(a.guid).rec, b.rec, "the line moved");
    assert.deepEqual([s.w.t.values(a.rec).vs_line, s.w.t.values(a.rec).vs_due], [l, null]);
    s.w.t.setValue(a.rec, "vs_due", date(9));
    await s.run();
    assert.equal(s.remote(lid).due, "2026-03-09");
  });

  it("a card added with + New has no task line and is not synced", async () => {
    const s = await synced([{ title: "A" }]);
    const rec = s.w.t.addRecord("C1", "New card");
    s.w.t.setValue(rec, "vs_status", "done");
    await s.quiet();
  });

  it("a table edit during a waiting due conflict rewrites the conflict row, and Keep Vikunja ends on both", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.setValue(a.rec, "vs_due", date(7));
    s.e.remote.edit(a.id, { due: "2026-03-08" });
    await s.run();
    s.w.t.setValue(a.rec, "vs_due", date(9));
    await s.run();
    const [row] = await s.w.store.readLog(s.w.pair, "conflict");
    assert.deepEqual([row?.entry.local, row?.entry.remote], ["2026-03-09", "2026-03-08"]);
    await s.w.store.pick(s.w.pair, "conflict", /** @type {string} */ (row?.id), "remote");
    await s.run();
    assert.deepEqual([(await cur(s.w, a.guid)).due, s.w.t.values(a.rec).vs_due, s.remote(a.id).due], ["2026-03-08", date(8), "2026-03-08"]);
    await s.quiet();
  });

  // A waiting conflict writes no meta (engine.js mergeFields keeps the base), so logging it mirrors the task.
  it("a table edit during a conflict that a line edit opened rewrites the conflict row", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    const rows = async () => (await s.w.store.readLog(s.w.pair, "conflict")).map((r) => [r.entry.local, r.entry.remote]);
    s.w.t.raw(a.guid).segments = [tx("A "), day(2026, 3, 7)];
    s.e.remote.edit(a.id, { due: "2026-03-08" });
    await s.run();
    assert.equal(s.w.t.values(a.rec).vs_due.day, 7, "the field took the line's value");
    s.w.t.setValue(a.rec, "vs_due", date(9));
    await s.run();
    assert.deepEqual(await rows(), [["2026-03-09", "2026-03-08"]]);
    assert.equal((await cur(s.w, a.guid)).due, "2026-03-09");
    s.w.t.raw(a.guid).segments = [tx("A "), day(2026, 3, 10)];
    await s.run();
    assert.deepEqual([await rows(), s.w.t.values(a.rec).vs_due], [[["2026-03-10", "2026-03-08"]], date(10)], "a later line edit too");
    await s.quiet();
    const [row] = await s.w.store.readLog(s.w.pair, "conflict");
    await s.w.store.pick(s.w.pair, "conflict", /** @type {string} */ (row?.id), "local");
    await s.run();
    assert.deepEqual([s.remote(a.id).due, s.w.t.values(a.rec).vs_due], ["2026-03-10", date(10)]);
    await s.quiet();
  });

  it("thymer-todo-3y2: a stop between log() and setMeta leaves a table start a start", async () => {
    const s = await synced([{ title: "A" }]);
    const [a] = s.at;
    s.w.t.setValue(a.rec, "vs_start", date(3));
    await s.w.store.log(s.w.pair, "conflict", { guid: a.guid, vikunjaId: a.id, field: "title", local: "A", remote: "B" });
    const task = await cur(s.w, a.guid);
    assert.deepEqual([task.start, task.due, s.w.t.values(a.rec).vs_start], ["2026-03-03", null, date(3)]);
    await s.run();
    assert.deepEqual([s.remote(a.id).start, s.remote(a.id).due], ["2026-03-03", null]);
  });

  it("thymer-todo-3y2: a start the line cannot show keeps the pending mark of a refused due clear", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.refuse("vs_due");
    s.e.remote.edit(a.id, { due: null });
    await s.run();
    s.w.t.refuse();
    s.w.t.setValue(a.rec, "vs_start", date(3));
    await s.w.store.log(s.w.pair, "conflict", { guid: a.guid, vikunjaId: a.id, field: "title", local: "A", remote: "B" });
    const task = await cur(s.w, a.guid);
    assert.deepEqual([task.start, task.due], ["2026-03-03", null]);
  });

  for (const side of /** @type {const} */ (["local", "remote"])) {
    it(`thymer-todo-3y2: a waiting start conflict opened in the table stays a start, and ${side} can be picked`, async () => {
      const s = await synced([{ title: "A" }]);
      const [a] = s.at;
      s.w.t.setValue(a.rec, "vs_start", date(3));
      s.e.remote.edit(a.id, { start: "2026-03-04" });
      await s.run();
      await s.run();
      const task = await cur(s.w, a.guid);
      assert.deepEqual([task.start, task.due], ["2026-03-03", null]);
      const [row] = await s.w.store.readLog(s.w.pair, "conflict");
      await s.w.store.pick(s.w.pair, "conflict", /** @type {string} */ (row?.id), side);
      await s.run();
      const d = side === "local" ? 3 : 4;
      const got = await cur(s.w, a.guid);
      assert.deepEqual([got.start, got.due, s.remote(a.id).start, s.remote(a.id).due], [`2026-03-0${d}`, null, `2026-03-0${d}`, null]);
      assert.deepEqual([s.w.t.values(a.rec).vs_start, s.w.t.values(a.rec).vs_due ?? null], [date(d), null]);
      await s.quiet();
    });
  }

  it("thymer-todo-wy8: a due date set in the table is not read as a start while it conflicts", async () => {
    const s = await synced([{ title: "A", start: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.setValue(a.rec, "vs_start", null);
    s.w.t.setValue(a.rec, "vs_due", date(9));
    s.e.remote.edit(a.id, { start: "2026-03-06", due: "2026-03-10" });
    await s.run();
    await s.run();
    const task = await cur(s.w, a.guid);
    assert.deepEqual([task.start, task.due, s.remote(a.id).start, s.remote(a.id).due], [null, "2026-03-09", "2026-03-06", "2026-03-10"]);
  });

  const at = (/** @type {number} */ d) => `2026-03-0${d}T10:00:00Z`;
  for (const [from, to] of /** @type {Array<[Partial<Task>, Partial<Task>]>} */ ([
    [{ start: "2026-03-05" }, { due: "2026-03-06" }],
    [{ due: "2026-03-05" }, { start: "2026-03-06" }],
    [{}, { start: "2026-03-06" }],
    [{ start: "2026-03-04", due: "2026-03-05" }, { start: "2026-03-04" }],
    [{ start: at(5) }, { due: at(6) }],
    [{ due: at(5) }, { start: at(6) }],
  ])) {
    it(`thymer-todo-r94: a stop between update and setMeta keeps the dates, ${JSON.stringify(from)} to ${JSON.stringify(to)}`, async () => {
      const s = await synced([{ title: "A", ...from }]);
      const [a] = s.at;
      const meta = () => s.w.t.raw(a.guid).props[META];
      const before = meta();
      const none = { start: null, due: null };
      s.e.remote.edit(a.id, { ...none, ...to });
      const setMeta = s.w.store.setMeta;
      s.w.store.setMeta = async () => { throw new Error("stopped"); };
      await assert.rejects(s.e.go(), /stopped/);
      s.w.store.setMeta = setMeta;
      assert.equal(meta(), before, "update writes the line alone");
      await s.run();
      const task = await cur(s.w, a.guid);
      const want = { ...none, ...to };
      assert.deepEqual([task.start, task.due, s.remote(a.id).start, s.remote(a.id).due], [want.start, want.due, want.start, want.due]);
      assert.deepEqual(await s.w.store.readLog(s.w.pair, "conflict"), []);
      await s.quiet();
    });
  }

  const dated = (/** @type {Raw} */ l) => l.segments.filter((x) => x.type === "datetime").length;
  const made = (/** @type {any} */ s) => s.e.remote.tasks(1).map((/** @type {any} */ r) => [r.task.start, r.task.due]);
  /** A synced task with a start and no due, and a priority, deleted in Vikunja: its line is parked, and its tombstone is ticked. */
  async function ticked() {
    const s = await synced([{ title: "A", start: "2026-03-05", priority: 2 }]);
    const [a] = s.at;
    s.e.remote.deleteTask(a.id);
    await s.run();
    const [row] = await s.w.store.readLog(s.w.pair, "tombstone");
    await s.w.store.pick(s.w.pair, "tombstone", /** @type {string} */ (row?.id));
    return { ...s, a };
  }

  /** A restore of a task gone on both sides, stopped once at `of[op]`. @param {(s: any) => any} of @param {string} op */
  async function stoppedRestore(of, op) {
    const s = await ticked();
    await (await s.w.t.data.getLineItem(s.a.guid))?.delete();
    const target = of(s);
    const real = target[op];
    target[op] = async () => { throw new Error("stopped"); };
    await assert.rejects(s.e.go(), /stopped/);
    target[op] = real;
    await s.run();
    await s.run();
    assert.deepEqual([made(s), s.e.remote.tasks(1).map((/** @type {any} */ r) => r.task.priority)], [[["2026-03-05", null]], [2]]); // thymer-todo-sh4
    await s.quiet();
  }

  it("thymer-todo-pww: a restore stopped before its tombstone is dropped keeps the start", () => stoppedRestore((s) => s.w.store, "dropLog"));

  it("thymer-todo-e3n: a restore stopped after its tombstone is dropped keeps the start", () => stoppedRestore((s) => s.e.remote, "create"));

  it("thymer-todo-git: after forget links a start-only line still states its start, and no conflict opens", async () => {
    const s = await synced([{ title: "A", start: "2026-03-05" }, { title: "B", start: "2026-03-06", parent: 1 }]);
    await s.w.store.forgetLinks(s.w.pair);
    await s.w.store.forgetLinks(s.w.pair); // a second pass keeps what the first kept
    s.e.remote.resetCounters();
    await s.run({ allowInitialMatch: true });
    assert.deepEqual([made(s), await s.w.store.readLog(s.w.pair, "conflict")], [[["2026-03-05", null], ["2026-03-06", null]], []]);
    for (const [x, start] of /** @type {const} */ ([[s.at[0], "2026-03-05"], [s.at[1], "2026-03-06"]])) assert.equal((await cur(s.w, /** @type {any} */ (x).guid)).start, start);
    await s.quiet();
  });

  it("thymer-todo-6no: after forget links a waiting start conflict keeps the local start and its logged value", async () => {
    const s = await synced([{ title: "A", start: "2026-03-01" }]);
    const [a] = s.at;
    await s.w.store.forgetLinks(s.w.pair);
    s.e.remote.edit(a.id, { start: "2026-03-02" });
    await s.run({ allowInitialMatch: true });
    await s.run();
    const rows = await s.w.store.readLog(s.w.pair, "conflict");
    assert.deepEqual([(await cur(s.w, a.guid)).start, rows.map((r) => [r.entry.field, r.entry.local, r.entry.remote])],
      ["2026-03-01", [["start", "2026-03-01", "2026-03-02"]]]);
    await s.w.store.pick(s.w.pair, "conflict", /** @type {string} */ (rows[0]?.id), "local");
    await s.run();
    assert.deepEqual([(await cur(s.w, a.guid)).start, s.remote(a.id).start], ["2026-03-01", "2026-03-01"]);
    await s.quiet();
  });

  it("thymer-todo-6no: after forget links a subtask's waiting priority conflict keeps the local priority", async () => {
    const s = await synced([{ title: "A" }, { title: "B", priority: 2, parent: 1 }]);
    const a = /** @type {any} */ (s.at[1]);
    await s.w.store.forgetLinks(s.w.pair);
    s.e.remote.edit(a.id, { priority: 3 });
    await s.run({ allowInitialMatch: true });
    await s.run();
    const rows = await s.w.store.readLog(s.w.pair, "conflict");
    assert.deepEqual([(await cur(s.w, a.guid)).priority, rows.map((r) => [r.entry.field, r.entry.local, r.entry.remote]), s.remote(a.id).priority],
      [2, [["priority", 2, 3]], 3]);
  });


  it("thymer-todo-h1o: a copy of a line that carries its meta makes a task with the start", async () => {
    const s = await synced([{ title: "A", start: "2026-03-05" }]);
    const [a] = s.at;
    const raw = s.w.t.raw(a.guid);
    s.w.t.addLine(a.rec, { segments: raw.segments, props: { [META]: raw.props[META] } });
    await s.run();
    assert.deepEqual(made(s), [["2026-03-05", null], ["2026-03-05", null]]);
    await s.quiet();
  });

  it("thymer-todo-icx: a parked line keeps its start, and a restore makes the task with it", async () => {
    const s = await ticked();
    assert.equal((await cur(s.w, s.a.guid)).start, "2026-03-05");
    await s.run();
    assert.deepEqual(made(s), [["2026-03-05", null]]);
    await s.quiet();
  });

  it("thymer-todo-wy8: a task with a start and no due has no date on its line; a date typed there is its due date", async () => {
    const s = await synced([{ title: "A", start: "2026-03-05" }]);
    const [a] = s.at;
    assert.deepEqual([dated(s.w.t.raw(a.guid)), s.w.t.values(a.rec).vs_start, (await cur(s.w, a.guid)).start], [0, date(5), "2026-03-05"]);
    s.w.t.raw(a.guid).segments = [tx("A "), day(2026, 3, 7)];
    await s.run();
    assert.deepEqual([s.remote(a.id).start, s.remote(a.id).due], ["2026-03-05", "2026-03-07"]);
    await s.quiet();
    s.w.t.raw(a.guid).segments = [tx("A")];
    await s.run();
    assert.deepEqual([s.remote(a.id).start, s.remote(a.id).due], ["2026-03-05", null]);
    await s.quiet();
  });

  /** Two linked tasks with a start and no due, in the shape 0.1.0 left: the start as the line's date, `v: 1`, no fields.
   * @param {Array<Partial<Task>>} [tasks] */
  async function old(tasks = [{ title: "A", start: "2026-03-05" }, { title: "B", start: at(6), parent: 1 }]) {
    const s = await synced(tasks);
    for (const x of s.at) {
      const raw = s.w.t.raw(x.guid);
      const meta = JSON.parse(raw.props[META]);
      const d = meta.base.start;
      const when = d.includes("T") ? new Date(d) : null;
      const stamp = when ? FakeDateTime.dateAndTime(when.getFullYear(), when.getMonth(), when.getDate(), when.getHours(), when.getMinutes(), 0) : FakeDateTime.dateOnly(2026, 2, Number(d.slice(8)));
      raw.segments = [tx(`${meta.base.title} `), seg("datetime", stamp.value())];
      raw.props[META] = JSON.stringify({ ...meta, v: 1 });
      delete raw.props[FIELDS_META];
    }
    for (const k of ["vs_status", "vs_due", "vs_start", "vs_line"]) s.w.t.setValue(/** @type {any} */ (s.at[0]).rec, k, null);
    s.w.t.reset();
    s.e.remote.resetCounters();
    return s;
  }
  const dates = (/** @type {any} */ s) => s.at.map((/** @type {any} */ x) => [s.remote(x.id).start, s.remote(x.id).due]);
  const STARTS = [["2026-03-05", null], [at(6), null]];

  it("thymer-todo-wy8: migrate moves a 0.1.0 start from the line's date to the field, and no sync writes it", async () => {
    const s = await old();
    await s.w.store.migrate(s.w.pair);
    for (const x of s.at) {
      const meta = JSON.parse(s.w.t.raw(x.guid).props[META]);
      assert.deepEqual([dated(s.w.t.raw(x.guid)), meta.v, meta.base.due], [0, 2, null]);
    }
    assert.deepEqual(s.w.t.values(/** @type {any} */ (s.at[0]).rec).vs_start, date(5));
    s.w.t.reset();
    await s.w.store.migrate(s.w.pair);
    assert.deepEqual(s.w.t.calls, [], "once");
    await s.run();
    assert.deepEqual([s.e.remote.writes, dates(s)], [0, STARTS]);
    await s.quiet();
  });

  it("thymer-todo-wy8: a sync before migrate reads a 0.1.0 line's date as its start", async () => {
    const s = await old();
    await s.run();
    assert.deepEqual([s.e.remote.writes, dates(s)], [0, STARTS]);
  });

  it("thymer-todo-wy8: a stop at any write of the conversion never turns a start into a due date", async () => {
    const probe = await old();
    await probe.w.store.migrate(probe.w.pair);
    const ops = new Set(probe.w.t.calls.map((c) => c.op));
    for (let n = 1; n <= probe.w.t.calls.length; n++) {
      for (const again of [false, true]) {
        const s = await old();
        let left = n;
        for (const op of ops) s.w.t.inject(op, () => { if (--left <= 0) throw new Error("stopped"); });
        await s.w.store.migrate(s.w.pair).catch(() => {});
        for (const op of ops) s.w.t.inject(op, undefined);
        if (again) await s.w.store.migrate(s.w.pair);
        await s.run();
        await s.run();
        assert.deepEqual([s.e.remote.writes, dates(s)], [0, STARTS], `stop at write ${n}, migrate again: ${again}`);
      }
    }
  });

  it("thymer-todo-wy8: a 0.1.0 start moved on the line and not yet synced stays a start", async () => {
    const s = await old();
    for (const x of s.at) s.w.t.raw(x.guid).segments = [tx("x "), day(2026, 3, 8)];
    await s.w.store.migrate(s.w.pair);
    await s.run();
    assert.deepEqual(dates(s), [["2026-03-08", null], ["2026-03-08", null]]);
    assert.deepEqual(s.at.map((x) => dated(s.w.t.raw(x.guid))), [0, 0]);
    await s.quiet();
  });

  for (const first of [true, false]) {
    it(`thymer-todo-8x7: a start whose date 0.1.0 removed from the line stays cleared, ${first ? "migrate" : "sync"} first`, async () => {
      const s = await old();
      for (const x of s.at) s.w.t.raw(x.guid).segments = [tx("x ")];
      if (first) await s.w.store.migrate(s.w.pair);
      await s.run();
      assert.deepEqual(dates(s), [[null, null], [null, null]]);
      await s.w.store.migrate(s.w.pair);
      await s.quiet();
    });
  }

  for (const to of /** @type {Array<Partial<Task>>} */ ([{ start: "2026-03-09", due: null }, { start: null, due: "2026-03-09" }])) {
    it(`thymer-todo-kn2: a refused moving mark leaves the 0.1.0 line unwritten, ${JSON.stringify(to)}`, async () => {
      const s = await old([{ title: "A", start: "2026-03-05" }]);
      const [a] = s.at;
      const before = structuredClone(s.w.t.raw(a.guid).segments);
      s.e.remote.edit(a.id, to);
      s.w.t.inject("setMetaProperty", (/** @type {string} */ g) => { if (g === a.guid) throw new Error("refused"); });
      assert.equal((await s.e.go()).errors.length, 1);
      assert.deepEqual(s.w.t.raw(a.guid).segments, before);
      s.w.t.inject("setMetaProperty", undefined);
      await s.run();
      const task = await cur(s.w, a.guid);
      assert.deepEqual([task.start, task.due, dates(s)], [to.start, to.due, [[to.start, to.due]]]);
      assert.deepEqual(await s.w.store.readLog(s.w.pair, "conflict"), []);
    });
  }

  for (const side of /** @type {const} */ (["local", "remote"])) {
    it(`thymer-todo-8x7: a cleared 0.1.0 start that conflicts stays cleared until the pick, then ${side} holds`, async () => {
      const s = await old([{ title: "A", start: "2026-03-05" }]);
      const [a] = s.at;
      s.w.t.raw(a.guid).segments = [tx("A ")];
      s.e.remote.edit(a.id, { start: "2026-03-09", title: "B" });
      await s.w.store.migrate(s.w.pair);
      await s.run();
      await s.run();
      assert.deepEqual([(await cur(s.w, a.guid)).start, dates(s)], [null, [["2026-03-09", null]]]);
      const [row] = await s.w.store.readLog(s.w.pair, "conflict");
      await s.w.store.pick(s.w.pair, "conflict", /** @type {string} */ (row?.id), side);
      await s.run();
      const want = side === "local" ? null : "2026-03-09";
      assert.deepEqual([(await cur(s.w, a.guid)).start, dates(s)], [want, [[want, null]]]);
      await s.run();
      assert.deepEqual(dates(s), [[want, null]]);
      await s.quiet();
    });
  }

  it("thymer-todo-wy8: a 0.1.0 start that conflicts keeps its reading until the pick", async () => {
    const s = await old([{ title: "A", start: "2026-03-05" }]);
    const [a] = s.at;
    s.w.t.raw(a.guid).segments = [tx("A "), day(2026, 3, 8)];
    s.e.remote.edit(a.id, { start: "2026-03-09", title: "B" });
    await s.w.store.migrate(s.w.pair);
    await s.run();
    await s.run();
    assert.deepEqual([(await cur(s.w, a.guid)).start, (await cur(s.w, a.guid)).due, dates(s)], ["2026-03-08", null, [["2026-03-09", null]]]);
    const [row] = await s.w.store.readLog(s.w.pair, "conflict");
    await s.w.store.pick(s.w.pair, "conflict", /** @type {string} */ (row?.id), "local");
    await s.run();
    assert.deepEqual([dates(s), dated(s.w.t.raw(a.guid))], [[["2026-03-08", null]], 0]);
    await s.quiet();
  });

  /** @typedef {{ start: string | null, due: string | null }} Dates */
  const iso = (/** @type {number} */ d) => `2026-03-0${d}`;
  const pairOf = (/** @type {number | null} */ a, /** @type {number | null} */ b) => ({ start: a === null ? null : iso(a), due: b === null ? null : iso(b) });
  const BASES = { none: pairOf(null, null), start: pairOf(4, null), due: pairOf(null, 5), both: pairOf(4, 5) };
  for (const [name, b] of Object.entries(BASES)) {
    it(`thymer-todo-wy8: with a ${name} base, no line, table or Vikunja date edit changes a date's role or loses a value`, async () => {
      /** @type {string[]} */ const bad = [];
      const remotes = { same: b, moved: pairOf(1, 6), cleared: pairOf(null, null), start: pairOf(1, null), due: pairOf(null, 6) };
      for (const line of ["keep", "none", "lone", "range"]) {
        for (const fs of ["keep", "clear", "set"]) for (const fd of ["keep", "clear", "set"]) {
          for (const [rn, r] of Object.entries(remotes)) for (const side of /** @type {const} */ (["local", "remote"])) {
            const s = await synced([{ title: "A", ...b }]);
            const [a] = s.at;
            if (line !== "keep") {
              const d = line === "range" ? seg("datetime", FakeDateTime.dateOnly(2026, 2, 7).setRangeEnd(FakeDateTime.dateOnly(2026, 2, 8)).value()) : day(2026, 3, 7);
              s.w.t.raw(a.guid).segments = line === "none" ? [tx("A")] : [tx("A "), d];
            }
            // only a range states a start; else it is the link data's. A lone date is the due date.
            const read = { keep: b, none: { start: b.start, due: null }, lone: { start: b.start, due: iso(7) }, range: pairOf(7, 8) }[/** @type {"keep"} */ (line)];
            if (fs !== "keep") s.w.t.setValue(a.rec, "vs_start", fs === "set" ? date(2) : null);
            if (fd !== "keep") s.w.t.setValue(a.rec, "vs_due", fd === "set" ? date(9) : null);
            const field = { start: fs === "keep" ? b.start : fs === "set" ? iso(2) : null, due: fd === "keep" ? b.due : fd === "set" ? iso(9) : null };
            s.e.remote.edit(a.id, r);
            await s.run();
            await s.run();
            const mine = /** @type {Dates} */ ({});
            const want = /** @type {{ line: any, remote: any, rows: string[] }} */ ({ line: {}, remote: {}, rows: [] });
            for (const k of /** @type {const} */ (["start", "due"])) {
              mine[k] = read[k] === b[k] && field[k] !== b[k] ? field[k] : read[k];
              const clash = mine[k] !== b[k] && r[k] !== b[k] && mine[k] !== r[k];
              if (clash) want.rows.push(k);
              want.line[k] = clash || mine[k] !== b[k] ? mine[k] : r[k];
              want.remote[k] = clash ? r[k] : want.line[k];
            }
            const seen = async () => {
              const t = await cur(s.w, a.guid);
              const v = s.w.t.values(a.rec);
              const held = (/** @type {any} */ x) => (x ? iso(x.day) : null);
              const rows = (await s.w.store.readLog(s.w.pair, "conflict")).map((x) => x.entry.field).filter((f) => f === "start" || f === "due").sort().reverse();
              return { line: { start: t.start, due: t.due }, field: { start: held(v.vs_start), due: held(v.vs_due) }, remote: { start: s.remote(a.id).start, due: s.remote(a.id).due }, rows };
            };
            const at = `line=${line} field=${fs}/${fd} remote=${rn}`;
            const first = await seen();
            const expected = { line: want.line, field: want.line, remote: want.remote, rows: want.rows };
            if (JSON.stringify(first) !== JSON.stringify(expected)) { bad.push(`${at}: ${JSON.stringify(first)} want ${JSON.stringify(expected)}`); continue; }
            if (!want.rows.length) continue;
            for (const row of await s.w.store.readLog(s.w.pair, "conflict")) await s.w.store.pick(s.w.pair, "conflict", row.id, side);
            await s.run();
            await s.run();
            const chosen = { ...want.line };
            if (side === "remote") for (const k of want.rows) chosen[k] = want.remote[k];
            const after = await seen();
            const done = { line: chosen, field: chosen, remote: chosen, rows: [] };
            if (JSON.stringify(after) !== JSON.stringify(done)) bad.push(`${at} pick=${side}: ${JSON.stringify(after)} want ${JSON.stringify(done)}`);
          }
        }
      }
      assert.deepEqual([bad.length, bad.slice(0, 40)], [0, []]);
    });
  }

  it("a field edit that loses to the preferred Vikunja leaves no stale field behind", async () => {
    const s = await synced([{ title: "A", due: "2026-03-05" }], { prefer: "vikunja" });
    const [a] = s.at;
    s.w.t.setValue(a.rec, "vs_due", date(9));
    s.e.remote.edit(a.id, { due: "2026-03-08" });
    await s.run();
    assert.deepEqual([(await cur(s.w, a.guid)).due, s.w.t.values(a.rec).vs_due], ["2026-03-08", date(8)]);
    s.w.t.setValue(a.rec, "vs_due", date(11));
    await s.run();
    assert.equal(s.remote(a.id).due, "2026-03-11");
    await s.quiet();
  });

  it("thymer-todo-bcc: a line that left its note and returns does not take the values the fields held meanwhile", async () => {
    const s = await synced([{ title: "A" }]);
    const [a] = s.at;
    s.w.t.moveLine(a.guid, s.w.t.addRecord("C1", "away"));
    const other = s.w.t.addLine(a.rec, { segments: [tx("B")], status: "done" });
    await s.w.store.migrate(s.w.pair);
    assert.equal(s.w.t.values(a.rec).vs_status, "done");
    await (await s.w.t.data.getLineItem(other))?.delete();
    s.w.t.moveLine(a.guid, a.rec);
    assert.equal((await cur(s.w, a.guid)).done, false);
    await s.w.store.migrate(s.w.pair);
    assert.deepEqual([s.w.t.values(a.rec).vs_status, s.w.t.values(a.rec).vs_line], ["open", a.guid]);
    await s.quiet();
  });

  it("a task added above the main one and removed again never gets the other's values", async () => {
    const s = await synced([{ title: "A" }]);
    const [a] = s.at;
    const above = s.w.t.addLine(a.rec, { segments: [tx("B")], status: "done" });
    s.w.t.toTop(above);
    await s.w.store.migrate(s.w.pair);
    assert.equal(s.w.t.values(a.rec).vs_status, "done");
    await (await s.w.t.data.getLineItem(above))?.delete();
    assert.equal((await cur(s.w, a.guid)).done, false);
  });

  /** The line as an older build left it: no priority in the base, the stamp or the field. @param {World} w @param {string} guid @param {string} rec */
  const unprioritised = (w, guid, rec) => {
    const props = w.t.raw(guid).props;
    const meta = JSON.parse(props[META]);
    delete meta.base.priority;
    props[META] = JSON.stringify(meta);
    const stamp = JSON.parse(props[FIELDS_META]);
    delete stamp.priority;
    props[FIELDS_META] = JSON.stringify(stamp);
    w.t.setValue(rec, "vs_priority", null);
  };
  /** @param {World} w @param {string} guid */
  const baseOf = (w, guid) => JSON.parse(w.t.raw(guid).props[META]).base;

  it("priority: a base without one (an older build's) takes Vikunja's in a full run and nothing is written to Vikunja", async () => {
    const s = await synced([{ title: "A", priority: 2 }]);
    const [a] = s.at;
    unprioritised(s.w, a.guid, a.rec);
    s.e.remote.resetCounters();
    const r = await s.e.go();
    assert.deepEqual([r.halted, r.errors, r.counts.stale, r.counts.conflicts, s.e.remote.writes], [undefined, [], 0, 0, 0]);
    assert.deepEqual([baseOf(s.w, a.guid).priority, s.w.t.values(a.rec).vs_priority, s.remote(a.id).priority], [2, "2", 2]);
    await s.quiet();
  });

  it("priority: a table edit reaches Vikunja and a Vikunja change the table; an empty or unknown value is no edit", async () => {
    const s = await synced([{ title: "A", priority: 1 }]);
    const [a] = s.at;
    assert.equal(s.w.t.values(a.rec).vs_priority, "1");
    s.w.t.setValue(a.rec, "vs_priority", "4");
    await s.run();
    assert.deepEqual([s.remote(a.id).priority, baseOf(s.w, a.guid).priority], [4, 4]);
    s.e.remote.edit(a.id, { priority: 0 });
    await s.run();
    assert.equal(s.w.t.values(a.rec).vs_priority, "0");
    for (const bad of [null, "9"]) {
      s.w.t.setValue(a.rec, "vs_priority", bad);
      s.e.remote.resetCounters();
      await s.run();
      assert.deepEqual([s.remote(a.id).priority, s.e.remote.writes], [0, 0], `value ${bad}`);
    }
  });

  it("priority: a line that is not the note's main task keeps Vikunja's, whatever the field holds", async () => {
    const w = await world();
    const e = engine(w);
    const id = e.remote.seed(1, task({ title: "P", priority: 1 }));
    const sub = e.remote.seed(1, task({ title: "S", priority: 3, parent: id }));
    await e.go();
    const l = /** @type {any} */ ((await w.store.list(w.pair)).find((x) => x.meta?.vikunjaId === sub));
    assert.equal(l.task.priority, 3);
    w.t.setValue(l.recordGuid, "vs_priority", "5");
    await e.go();
    assert.deepEqual([(await cur(w, l.guid)).priority, /** @type {any} */ (e.remote.row(sub)).task.priority], [3, 3]);
    e.remote.edit(sub, { priority: 2 });
    await e.go();
    assert.equal((await cur(w, l.guid)).priority, 2);
  });

  it("priority: a conflict keeps the field value, also while the base holds no priority; the pick ends on both", async () => {
    for (const older of [false, true]) {
      const s = await synced([{ title: "A", priority: 1 }]);
      const [a] = s.at;
      if (older) unprioritised(s.w, a.guid, a.rec);
      s.w.t.setValue(a.rec, "vs_priority", "4");
      s.e.remote.edit(a.id, { priority: 2 });
      for (let i = 0; i < 2; i++) {
        await s.run();
        assert.deepEqual([s.w.t.values(a.rec).vs_priority, s.remote(a.id).priority], ["4", 2], `older ${older}, run ${i}`);
        assert.deepEqual((await s.w.store.readLog(s.w.pair, "conflict")).map((r) => [r.entry.field, r.entry.local, r.entry.remote]), [["priority", 4, 2]]);
      }
      const [row0] = await s.w.store.readLog(s.w.pair, "conflict");
      await s.w.store.pick(s.w.pair, "conflict", /** @type {any} */ (row0).id, older ? "local" : "remote");
      await s.run();
      const want = older ? 4 : 2;
      assert.deepEqual([s.w.t.values(a.rec).vs_priority, s.remote(a.id).priority, baseOf(s.w, a.guid).priority], [String(want), want, want]);
      await s.quiet();
    }
  });

  it("priority: set on a note before its first sync reaches Vikunja", async () => {
    const w = await world();
    const e = engine(w);
    const g = w.t.addLine(w.target, { segments: [tx("New")] });
    w.t.setValue(w.target, "vs_priority", "3");
    await e.go();
    const id = JSON.parse(w.t.raw(g).props[META]).vikunjaId;
    assert.equal(/** @type {any} */ (e.remote.row(id)).task.priority, 3);
    assert.equal(w.t.values(w.target).vs_priority, "3");
  });

  it("thymer-todo-hnh: a priority set after the first sync of a task made without one reaches Vikunja, no conflict", async () => {
    const w = await world();
    const e = engine(w);
    const g = w.t.addLine(w.target, { segments: [tx("New")] });
    await e.go();
    const id = JSON.parse(w.t.raw(g).props[META]).vikunjaId;
    const row = /** @type {any} */ (e.remote.row(id));
    row.task.priority ??= 0; // Vikunja's own value for a task made without one
    w.t.setValue(w.target, "vs_priority", "3");
    const r = await e.go();
    assert.deepEqual([r.halted, r.errors, r.counts.conflicts, row.task.priority], [undefined, [], 0, 3]);
  });

  it("thymer-todo-dar: a parked subtask keeps its priority, and a restore makes the task with it", async () => {
    const w = await world();
    const e = engine(w);
    const id = e.remote.seed(1, task({ title: "P", priority: 1 }));
    const sub = e.remote.seed(1, task({ title: "S", priority: 3, parent: id }));
    await e.go();
    e.remote.deleteTask(sub);
    await e.go();
    const [tomb] = await w.store.readLog(w.pair, "tombstone");
    await w.store.pick(w.pair, "tombstone", /** @type {string} */ (tomb?.id));
    await e.go();
    assert.deepEqual(e.remote.tasks(1).map((/** @type {any} */ r) => [r.task.title, r.task.priority]), [["P", 1], ["S", 3]]);
  });

  it("priority: the promoted child never takes the removed main task's", async () => {
    const s = await synced([{ title: "A", priority: 4 }]);
    const [a] = s.at;
    const child = await s.w.store.create(s.w.pair, task({ title: "C" }), null, a.guid);
    await s.w.store.remove(a.guid, s.w.pair);
    assert.equal((await cur(s.w, child)).priority, undefined);
    assert.equal(s.w.t.values(a.rec).vs_priority, null);
  });

  it("2hs: a main task's due time in the repeated hour stays, in its line and its field, and the next run writes nothing", async () => {
    const tz = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try {
      const s = await synced([{ title: "S", due: "2026-10-25T01:30:00Z" }]); // 02:30 CET, the second pass
      const [a] = s.at;
      assert.equal((await cur(s.w, a.guid)).due, "2026-10-25T01:30:00Z");
      // the field reads as the same instant: its write took, so the stamp holds no pending value
      assert.equal(JSON.parse(s.w.t.raw(a.guid).props["davdittrich.vikunja-sync.fields"]).pending, undefined);
      await s.quiet();
      assert.equal(s.remote(a.id).due, "2026-10-25T01:30:00Z");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("n19: a main task with priority, assignees and fields, as listed, is still deleted; an edit in a field keeps it", async () => {
    const s = await synced([{ title: "A", priority: 4, assignees: "ann", due: "2026-03-01", labels: ["x"], description: "n" }, { title: "B", priority: 2, assignees: "bob" }]);
    const [a, b] = s.at;
    const listed = async (/** @type {string} */ g) => /** @type {Task} */ ((await s.w.store.list(s.w.pair)).find((x) => x.guid === g)?.task);
    const lb = await listed(b.guid);
    s.w.t.setValue(b.rec, "vs_priority", "5");
    assert.equal(await s.w.store.remove(b.guid, s.w.pair, lb), "stale");
    assert.equal(await s.w.store.remove(a.guid, s.w.pair, await listed(a.guid)), "done");
    assert.equal(await s.w.store.locate(s.w.pair, a.guid), "gone");
  });

  it("priority: an existing collection gets the field and its place in the plugin's views at load, once", async () => {
    const s = await synced([{ title: "A" }]);
    const conf = s.w.t.conf("C1");
    const strip = (/** @type {string[]} */ ids) => ids.filter((x) => x !== "vs_priority" && x !== "vs_assignees");
    conf.fields = conf.fields.filter((/** @type {any} */ f) => strip([f.id]).length);
    for (const v of conf.views) v.field_ids = strip(v.field_ids);
    delete conf.custom.vikunjaSyncFields; // as an older build left it
    conf.views.push({ id: "mine", label: "Mine", type: "table", field_ids: ["title"] });
    conf.views = conf.views.filter((/** @type {any} */ v) => v.id !== "vs_board"); // deleted by the user: stays deleted
    await s.w.store.migrate(s.w.pair);
    const now = () => s.w.t.conf("C1");
    assert.ok(now().fields.some((/** @type {any} */ f) => f.id === "vs_priority"));
    assert.deepEqual(now().views.map((/** @type {any} */ v) => [v.id, v.field_ids.includes("vs_priority")]), [["vs_table", true], ["vs_calendar", true], ["mine", false]]);
    now().fields = now().fields.filter((/** @type {any} */ f) => f.id !== "vs_priority");
    await s.quiet();
    assert.ok(!now().fields.some((/** @type {any} */ f) => f.id === "vs_priority"), "deleted by the user: stays deleted");
  });

  it("assignees: the main task's field follows Vikunja, an edit in it is overwritten and never sent", async () => {
    const s = await synced([{ title: "A", assignees: "ann, bob" }]);
    const [a] = s.at;
    assert.equal(s.w.t.values(a.rec).vs_assignees, "ann, bob");
    s.w.t.setValue(a.rec, "vs_assignees", "me");
    s.e.remote.resetCounters();
    await s.run();
    assert.deepEqual([s.e.remote.writes, s.remote(a.id).assignees, (await cur(s.w, a.guid)).assignees], [0, "ann, bob", "ann, bob"]);
    assert.deepEqual(await s.w.store.readLog(s.w.pair, "conflict"), []);
    s.e.remote.edit(a.id, { assignees: "cy" });
    await s.run();
    assert.equal(s.w.t.values(a.rec).vs_assignees, "cy");
    await s.run({ kind: "incremental" }); // the task is not listed: the field stays
    assert.equal(s.w.t.values(a.rec).vs_assignees, "cy");
    s.e.remote.edit(a.id, { assignees: "" });
    await s.run();
    assert.equal(s.w.t.values(a.rec).vs_assignees, "");
    await s.quiet();
  });

  it("thymer-todo-6sa: an edit in the assignees field is overwritten at the next run, incremental too, with nothing sent", async () => {
    for (const kind of ["full", "incremental"]) {
      const s = await synced([{ title: "A", assignees: "ann, bob" }]);
      const [a] = s.at;
      s.w.t.setValue(a.rec, "vs_assignees", "me");
      s.e.remote.resetCounters();
      await s.run({ kind });
      assert.deepEqual([s.w.t.values(a.rec).vs_assignees, s.e.remote.writes], ["ann, bob", 0], kind);
      assert.deepEqual(await s.w.store.readLog(s.w.pair, "conflict"), []);
      await s.quiet();
    }
  });

  it("assignees: only a note's main task has the field", async () => {
    const w = await world();
    const e = engine(w);
    const id = e.remote.seed(1, task({ title: "P", assignees: "" }));
    e.remote.seed(1, task({ title: "S", assignees: "bob", parent: id }));
    await e.go();
    const main = /** @type {any} */ ((await w.store.list(w.pair)).find((x) => x.meta?.vikunjaId === id));
    assert.equal(w.t.values(main.recordGuid).vs_assignees ?? "", "");
  });
});

describe("Thymer adapter: attachments (thymer-todo-7r3)", () => {
  const ATT = `${META}.attachment`;
  const KNOWN = `${META}.attachments`;
  /** A task with a note line, a subtask and file lines. */
  async function setup() {
    const w = await world();
    const main = w.t.addLine(w.target, { segments: [tx("A")] });
    const note = w.t.addLine(w.target, { type: "text", parent: main, segments: [tx("note")] });
    const sub = w.t.addLine(w.target, { parent: main, segments: [tx("S")] });
    const file = w.t.addFile(w.target, main, "a.txt", "aaa");
    const nested = w.t.addFile(w.target, note, "b.txt", "bb");
    const under = w.t.addFile(w.target, sub, "c.txt", "c");
    const image = w.t.addFile(w.target, main, "i.png", "i", { type: "image" });
    w.t.addFile(w.target, null, "top.txt", "t");
    return { w, main, note, sub, file, nested, under, image };
  }

  it("list reads the file lines under each task, not image lines and none outside a task", async () => {
    const s = await setup();
    const main = await row(s.w, s.main);
    const blob = (/** @type {string} */ g) => s.w.t.raw(g).blob.guid;
    assert.deepEqual(main.files, [{ guid: s.nested, name: "b.txt", size: 2, id: null, blob: blob(s.nested) }, { guid: s.file, name: "a.txt", size: 3, id: null, blob: blob(s.file) }]); // the order of the note
    assert.deepEqual((await row(s.w, s.sub)).files.map((/** @type {any} */ f) => f.name), ["c.txt"]);
    assert.equal(main.known, undefined);
  });

  it("addFile uploads first, then makes a stamped file line under the task; readFile gives the bytes back", async () => {
    const s = await setup();
    s.w.t.reset();
    const data = new TextEncoder().encode("hello").buffer;
    assert.equal(await s.w.store.addFile(s.w.pair, s.main, { id: 9, name: "n.txt", mime: "text/plain", data }), "done");
    assert.deepEqual(s.w.t.calls.map((c) => c.op), ["uploadBlob", "createLineItem", "setBlob", "setMetaProperty"]);
    const made = (await row(s.w, s.main)).files.find((/** @type {any} */ f) => f.name === "n.txt");
    assert.deepEqual([made.id, s.w.t.raw(made.guid).type, s.w.t.raw(made.guid).parent], [9, "file", s.main]);
    const kids = s.w.t.kids(s.w.target, s.main);
    assert.ok(kids.indexOf(made.guid) < kids.indexOf(s.sub), "before the subtasks");
    const read = await s.w.store.readFile(made.guid);
    assert.deepEqual([read?.name, read?.mime, new TextDecoder().decode(read?.data)], ["n.txt", "text/plain", "hello"]);
    assert.equal((await cur(s.w, s.main)).description, "note"); // no file line is description text
  });

  it("thymer-todo-awh: addFile asks after the upload whether the lease is still held, and makes no line when not", async () => {
    const s = await setup();
    const before = s.w.t.kids(s.w.target, s.main);
    s.w.t.reset();
    const data = new TextEncoder().encode("hello").buffer;
    assert.equal(await s.w.store.addFile(s.w.pair, s.main, { id: 9, name: "n.txt", mime: "text/plain", data }, async () => false), "stale");
    assert.deepEqual([s.w.t.calls.map((c) => c.op), s.w.t.kids(s.w.target, s.main)], [["uploadBlob"], before]);
  });

  it("a file line that cannot take its blob or its stamp does not stay", async () => {
    const s = await setup();
    const before = s.w.t.kids(s.w.target, s.main);
    for (const op of ["setBlob", "setMetaProperty"]) {
      s.w.t.inject(op, false);
      await assert.rejects(s.w.store.addFile(s.w.pair, s.main, { id: 9, name: "n", mime: "", data: new ArrayBuffer(1) }), (/** @type {unknown} */ e) => isStore(e), op);
      assert.deepEqual(s.w.t.kids(s.w.target, s.main), before, op);
      s.w.t.inject(op, undefined);
    }
  });

  it("removeFile takes only the line with that stamp, and never one with lines below it", async () => {
    const s = await setup();
    await s.w.store.stampFile(s.w.pair, s.file, 4, s.w.t.raw(s.file).blob.guid);
    assert.equal(await s.w.store.removeFile(s.w.pair, s.file, 5, s.main), "stale");
    const child = s.w.t.addLine(s.w.target, { type: "text", parent: s.file });
    assert.equal(await s.w.store.removeFile(s.w.pair, s.file, 4, s.main), "stale");
    assert.equal(s.w.t.deletes.length, 0);
    s.w.t.moveLine(child, s.w.target);
    const was = s.w.t.raw(s.file).blob;
    s.w.t.replaceBlob(s.file, "a.txt", "aab"); // thymer-todo-ce9: another file is not the attachment's
    assert.deepEqual([await s.w.store.removeFile(s.w.pair, s.file, 4, s.main), (await row(s.w, s.main)).files.find((/** @type {any} */ f) => f.guid === s.file).id], ["stale", null]);
    s.w.t.raw(s.file).blob = was;
    assert.equal(await s.w.store.removeFile(s.w.pair, s.file, 4, s.main), "done");
    assert.equal(s.w.t.raw(s.file), undefined);
  });

  it("thymer-todo-592: a note with a file below it stays description text, and a shorter description keeps the file", async () => {
    const s = await setup();
    assert.equal((await cur(s.w, s.main)).description, "note");
    const t = await cur(s.w, s.main);
    assert.equal(await s.w.store.update(s.main, { description: "" }, t, undefined, s.w.pair), "done");
    assert.deepEqual([(await cur(s.w, s.main)).description, s.w.t.raw(s.nested)?.blob.fileName], ["", "b.txt"]);
  });

  it("thymer-todo-k6u: removeFile never trusts the run's cached members: a note moved out of the collection keeps its file", async () => {
    const s = await setup();
    const blob = s.w.t.raw(s.file).blob.guid;
    assert.equal(await s.w.store.stampFile(s.w.pair, s.file, 4, blob), "done"); // reads the members
    s.w.t.moveRecord(s.w.target, "C2");
    assert.equal(await s.w.store.removeFile(s.w.pair, s.file, 4, s.main), "stale");
    assert.equal(s.w.t.raw(s.file)?.blob.guid, blob);
  });

  it("thymer-todo-7dl: removeFile leaves a file that was moved to another task since the plan", async () => {
    const s = await setup();
    assert.equal(await s.w.store.stampFile(s.w.pair, s.file, 4, s.w.t.raw(s.file).blob.guid), "done");
    s.w.t.moveLine(s.file, s.w.target); // out from under the task
    assert.equal(await s.w.store.removeFile(s.w.pair, s.file, 4, s.main), "stale");
    assert.ok(s.w.t.raw(s.file));
  });

  it("thymer-todo-7dl: a file moved while removeFile is still reading is left", async () => {
    const s = await setup();
    const raw = s.w.t.raw(s.file);
    const blob = raw.blob;
    assert.equal(await s.w.store.stampFile(s.w.pair, s.file, 4, blob.guid), "done");
    let moved = false;
    Object.defineProperty(raw, "blob", { get: () => (moved || ((moved = true), s.w.t.moveLine(s.file, s.w.target)), blob) });
    assert.equal(await s.w.store.removeFile(s.w.pair, s.file, 4, s.main), "stale");
    assert.ok(s.w.t.raw(s.file));
  });

  it("rule 8: remove takes the file lines with the task, as it takes the notes", async () => {
    const s = await setup();
    await s.w.store.remove(s.main, s.w.pair);
    // the note's file is the task's too (thymer-todo-592)
    assert.deepEqual([s.w.t.raw(s.file), s.w.t.raw(s.image)?.type, s.w.t.raw(s.note), s.w.t.raw(s.nested)], [undefined, "image", undefined, undefined]);
  });

  it("forgetLinks forgets the stamps and the known ids", async () => {
    const s = await setup();
    await s.w.store.stampFile(s.w.pair, s.file, 4, s.w.t.raw(s.file).blob.guid);
    await s.w.store.setKnown(s.main, { vid: 3, ids: [4], at: 5 });
    assert.deepEqual((await row(s.w, s.main)).known, { vid: 3, ids: [4], at: 5 });
    await s.w.store.forgetLinks(s.w.pair);
    assert.deepEqual([s.w.t.raw(s.file).props[ATT], s.w.t.raw(s.main).props[KNOWN]], [undefined, undefined]);
  });

  it("under the engine: file lines go up, image lines do not, and an attachment comes down", async () => {
    const s = await setup();
    const e = engine(s.w);
    await e.go();
    const id = JSON.parse(s.w.t.raw(s.main).props[META]).vikunjaId;
    assert.deepEqual(e.remote.attachments(id).map((a) => a[1]).sort(), ["a.txt", "b.txt"]);
    e.remote.addAttachment(id, "v.txt", "vv");
    const r = await e.go();
    assert.deepEqual([r.halted, r.errors], [undefined, []]);
    assert.deepEqual((await row(s.w, s.main)).files.map((/** @type {any} */ f) => f.name).sort(), ["a.txt", "b.txt", "v.txt"]);
    s.w.t.reset();
    e.remote.resetCounters();
    await e.go();
    assert.deepEqual([s.w.t.calls, e.remote.writes], [[], 0]);
  });

  /** The setup synced under the engine in delete mode; `id` is the main task's. */
  async function synced() {
    const s = await setup();
    s.w.pair.deleteMode = "delete";
    const e = engine(s.w);
    await e.go();
    const id = /** @type {number} */ (JSON.parse(s.w.t.raw(s.main).props[META]).vikunjaId);
    /** @param {string} name */
    const att = (name) => /** @type {number} */ (e.remote.attachments(id).find((a) => a[1] === name)?.[0]);
    /** @param {string} name */
    const text = async (name) => new TextDecoder().decode(/** @type {ArrayBuffer} */ (await e.remote.download(id, att(name))));
    return { ...s, e, id, att, text };
  }

  it("thymer-todo-ce9: a file put on a synced line goes up; its line is never deleted with the attachment it replaced", async () => {
    const s = await synced();
    const old = s.att("a.txt");
    s.w.t.replaceBlob(s.file, "a.txt", "new");
    s.e.remote.removeAttachment(s.id, old);
    const r = await s.e.go();
    assert.deepEqual([r.halted, r.errors], [undefined, []]);
    assert.equal(s.w.t.raw(s.file)?.blob.fileName, "a.txt", "the line with the new file stays");
    assert.equal(await s.text("a.txt"), "new");
  });

  it("thymer-todo-5w8: a file put on a synced line that is too big to go up keeps the attachment it replaced", async () => {
    const s = await synced();
    s.w.t.replaceBlob(s.file, "a.txt", "x".repeat(20 * 1024 * 1024 + 1));
    const r = await s.e.go();
    assert.deepEqual([r.halted, r.errors, await s.text("a.txt")], [undefined, [], "aaa"]);
  });
});

storeContract("Thymer adapter over the SDK stand-in", async (opts) => {
  const w = await world(opts);
  return {
    store: w.store, pair: w.pair,
    away: async (guid, where) => w.t.moveLine(guid, where === "log" ? w.tombstones : w.t.addRecord("C2")),
  };
});
