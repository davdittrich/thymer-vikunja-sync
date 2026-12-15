// @ts-check
// Behavior tests of the sync engine through `sync` and `audit`, against the fakes.
// Every test name starts with its tag (G1-G10, Breaker, Lease, Config, Records).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { audit, BREAKER, configProblem, newCache, normalize, ORPHAN_GRACE_MS, sync } from "../src/engine.js";
import * as engine from "../src/engine.js";
import { createRemote } from "../src/vikunja.js";
import { fakeRemote, fakeStore, task } from "./fakes.js";
import { fakeServer, json } from "./vikunja-server.js";
import { remoteContract, storeContract } from "./contract.js";

/**
 * @typedef {import("../src/engine.js").Opts} Opts
 * @typedef {import("../src/engine.js").Pair} Pair
 * @typedef {import("../src/engine.js").Deps} Deps
 * @typedef {import("../src/engine.js").Task} Task
 * @typedef {Awaited<ReturnType<typeof world>>} World
 */

/** @type {typeof assert.strictEqual} */
const eq = assert.equal;
/** @type {typeof assert.deepStrictEqual} */
const deep = assert.deepEqual;

/**
 * A pair with its three records, a shared clock and the deps of instance "A". The server address is stored, as after
 * a first sync; `server: null` leaves it out.
 * @param {{ remote?: Parameters<typeof fakeRemote>[0], pair?: Partial<Pair>, others?: Pair[], server?: null }} [o]
 */
async function world(o = {}) {
  const store = fakeStore();
  const remote = fakeRemote(o.remote);
  /** @type {Pair} */
  const pair = { id: "p1", collectionGuid: "C1", projectId: 1, deleteMode: "flag", prefer: "none", active: true, ...o.pair };
  const config = { baseUrl: "https://v.example", intervalMinutes: 5, fullMinutes: 60, pairs: [pair, ...(o.others ?? [])] };
  await store.ensureRecords(pair, { activate: true });
  await store.clearRebuild(pair); // a pair that has synced since its Activate (bj6.99)
  if (o.server !== null) await store.setServer(pair, config.baseUrl);
  // `target`: a record of the pair's collection to put lines in; `state`: the record that claims the target role
  const target = store.addRecord("C1", null, "Inbox");
  const state = /** @type {string} */ ((await store.roles(pair)).target[0]);
  const box = { t: 1_800_000_000_000 };
  /** @type {Deps} */
  const deps = {
    store, remote, cache: newCache(), instance: "A", now: () => box.t, config, authBaseUrl: "https://v.example",
    sleep: async (ms) => { box.t += ms; },
  };
  return { store, remote, pair, config, target, state, box, deps };
}

/** @param {World} w @param {Partial<Opts>} [o] @param {Pair} [pair] @param {Deps} [deps] */
async function run(w, o = {}, pair = w.pair, deps = w.deps) {
  return sync(pair, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false, ...o });
}

/** @param {World} w */
function reset(w) {
  w.store.resetCounters();
  w.remote.resetCounters();
}

/** A linked pair: a line with meta and a Vikunja task with its marker, equal to each other.
 * @param {World} w @param {Partial<Task>} [over]
 * @param {{ parentGuid?: string | null, parentId?: number | null, pair?: Pair, record?: string }} [o] */
function link(w, over = {}, o = {}) {
  const pair = o.pair ?? w.pair;
  const t = task({ ...over, parent: o.parentId ?? null });
  const guid = w.store.seed(o.record ?? w.target, t, { parentGuid: o.parentGuid ?? null });
  const id = w.remote.seed(pair.projectId, t, { markerGuid: guid });
  w.store.pokeMeta(guid, { v: 1, vikunjaId: id, base: t });
  return { guid, id };
}

/** The real Vikunja adapter over the in-memory Vikunja; `writes` counts its task writes. */
function miniVikunja() {
  const server = fakeServer();
  const v = {
    server,
    writes: () => server.calls("PUT", /^\/projects\/1\/tasks$/).length + server.calls("POST", /^\/tasks\/\d+$/).length,
    remote: /** @type {ReturnType<typeof createRemote>} */ (/** @type {unknown} */ (null)),
  };
  const fetchImpl = server.fetch;
  v.remote = createRemote({ baseUrl: "http://localhost:3456", token: "test-token", origin: "https://app.example", fetch: fetchImpl, sleep: async () => {}, random: () => 1 });
  return v;
}

/**
 * The real adapter over the in-memory Vikunja, whose `arm(k, status)` makes it answer the k-th write request after it
 * with `status` (thymer-todo-3e9m); `arm(0, 0)` fails none. `hit` says the fault fired; `user` is a second remote: the user's Vikunja edits.
 */
function faultyVikunja() {
  /** @type {{ k: number, status: number } | null} */ let plan = null;
  let n = 0;
  const v = {
    hit: false,
    server: fakeServer({ onRequest: (e) => {
      if (!plan || e.method === "GET" || ++n !== plan.k) return undefined;
      v.hit = true;
      return json({ message: "rejected" }, plan.status);
    } }),
    /** @param {number} k @param {number} status */ arm(k, status) {
      plan = { k, status };
      n = 0;
      v.hit = false;
    },
    remote: /** @type {ReturnType<typeof createRemote>} */ (/** @type {unknown} */ (null)),
    user: /** @type {ReturnType<typeof createRemote>} */ (/** @type {unknown} */ (null)),
  };
  const make = () => createRemote({ baseUrl: "http://localhost:3456", token: "tk", origin: "https://app.example", fetch: v.server.fetch, sleep: async () => {}, random: () => 1 });
  v.remote = make();
  v.user = make();
  return v;
}

/**
 * @typedef {400 | 403 | 404 | "network" | "down" | "lease" | "cancel" | "stale" | "tstale" | "tthrow"} Exit
 * The ways a step can end early (design: Early exits). 400 and 403 answer the k-th write request; 404: another user
 * deleted its task just before it, so the server answers as it would; "network" throws there as fetch does; "down"
 * answers it and every request after with 500, so the retries fail too; "lease" and "cancel" let it land, then another
 * instance takes the lease or the plugin unloads. The rest fire once: "stale" edits the task in Vikunja before the step
 * reads it, "tstale" the line in Thymer before its write, and "tthrow" fails that write.
 */
/** Every exit; `ONCE` fire at most once per step. */
const EXITS = /** @type {Exit[]} */ ([400, 403, 404, "network", "down", "lease", "cancel", "stale", "tstale", "tthrow"]);
const ONCE = new Set(["stale", "tstale", "tthrow"]);

/**
 * The real adapter over the in-memory Vikunja and the fake store of `w`, with one early exit armed (`Exit`). `user` is a
 * second remote: the user's Vikunja edits. `edit` is the user's edit a stale exit makes, on the step's own task or line.
 * @param {World} w
 */
function exitWorld(w) {
  /** @type {{ k: number, exit: Exit, down?: boolean } | null} */ let plan = null;
  let n = 0;
  const v = {
    hit: false,
    /** A 404 exit deleted a task. */ gone: false,
    cancelled: false,
    /** @type {{ vikunja: () => void, thymer: () => void }} */ edit: { vikunja: () => {}, thymer: () => {} },
    server: fakeServer({ onRequest: (e) => {
      if (!plan) return undefined;
      if (plan.down) return json({ message: "down" }, 500);
      if (plan.exit === "stale") {
        if (!v.hit && e.method === "GET" && /^\/tasks\/\d+$/.test(e.path)) {
          v.hit = true;
          v.edit.vikunja();
        }
        return undefined;
      }
      if (ONCE.has(String(plan.exit)) || e.method === "GET" || ++n !== plan.k) return undefined;
      v.hit = true;
      const x = plan.exit;
      const gone = /^\/tasks\/(\d+)/.exec(e.path);
      if (x === 404 && gone) {
        v.gone = true;
        v.server.remove(Number(gone[1]));
      }
      if (x === 404) return undefined;
      if (typeof x === "number") return json({ message: "rejected" }, x);
      if (x === "network") throw new TypeError("fetch failed");
      if (x === "down") {
        plan.down = true;
        return json({ message: "down" }, 500);
      }
      if (x === "lease") {
        w.store.pokeLease(w.pair, { instance: "B", until: w.box.t + 600_000 });
        w.box.t += 31_000; // the renewal after the answer is due
      }
      if (x === "cancel") v.cancelled = true;
      return undefined;
    } }),
    /** @param {number} k @param {Exit} exit */ arm(k, exit) {
      plan = { k, exit };
      n = 0;
      v.hit = false;
      v.gone = false;
      if (exit === "tthrow") w.store.fault({ op: "update", error: "store" });
    },
    disarm() {
      plan = null;
      v.cancelled = false;
      w.store.fault(null);
      w.store.pokeLease(w.pair, null);
    },
    remote: /** @type {ReturnType<typeof createRemote>} */ (/** @type {unknown} */ (null)),
    user: /** @type {ReturnType<typeof createRemote>} */ (/** @type {unknown} */ (null)),
    /** @type {Deps} */ deps: w.deps,
    go: () => sync(w.pair, v.deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false }),
  };
  const update = w.store.update.bind(w.store);
  w.store.update = async (guid, changed, expect, parentGuid, pair) => {
    if (plan?.exit === "tstale" && !v.hit) {
      v.hit = true;
      v.edit.thymer();
    }
    if (plan?.exit === "tthrow") v.hit = true;
    return update(guid, changed, expect, parentGuid, pair);
  };
  const make = () => createRemote({ baseUrl: "http://localhost:3456", token: "tk", origin: "https://app.example", fetch: v.server.fetch, sleep: async () => {}, random: () => 1 });
  v.remote = make();
  v.user = make();
  v.deps = { ...w.deps, remote: v.remote, cancelled: () => v.cancelled };
  return v;
}

/** @param {unknown} a @param {unknown} b */
const alike = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Every conflict the run reports is in the log (thymer-todo-2ite). @param {import("../src/engine.js").Report} r @param {World} w @param {string} at */
const reported = (r, w, at) => {
  const open = w.store.entries(w.pair, "conflict").map((e) => e.entry);
  for (const e of r.conflicts) assert.ok(open.some((x) => x.guid === e.guid && x.field === e.field), `${at}: the ${e.field} conflict it reports is not logged`);
};
/** The fields the early-exit property test edits. */
const EDITED = /** @type {const} */ (["title", "labels", "parent", "due", "start", "description"]);

/**
 * One pair step under `prefer` that ends early at `exit` (write request `k`), a `reedit` of the labels between runs,
 * then a new load without faults. After each run: every value the user wrote is on a side, in a history row or in a
 * conflict row, and every conflict the run reports is logged. At the end, a field the user edited on one side only since
 * both sides last agreed holds that side's value on both, with no conflict: the base held what both sides held. A halt
 * (lease, cancel) writes no base (design: Early exits), so a value it wrote on a side counts as an edit there.
 * @param {{ fired: boolean }} out `fired`: the exit fired @param {Pair["prefer"]} prefer @param {Exit} exit @param {number} k
 * @param {"none" | "thymer" | "vikunja"} reedit
 */
async function pairStep(out, prefer, exit, k, reedit) {
  const at = `prefer ${prefer}, ${exit} at write ${k}, re-edit ${reedit}`;
  const w = await world({ pair: { prefer } });
  const v = exitWorld(w);
  const [p1, p2] = /** @type {[string, string]} */ (["P1", "P2"].map((title) => w.store.seed(w.target, task({ title }))));
  const a = w.store.seed(w.target, task({ title: "T", labels: ["a"] }), { parentGuid: p1 });
  await v.go();
  const vid = (/** @type {string} */ g) => /** @type {number} */ (w.store.line(g)?.meta?.vikunjaId);
  const id = vid(a);
  // A rich description reaches Thymer; Thymer's edit of it waits for a pick, and the user keeps Thymer's text.
  v.server.edit(id, { description: `<p>see <a href="https://x.example">site</a></p>${v.server.raw(id).description}` });
  await v.go();
  w.store.edit(a, { description: "mine" });
  await v.go();
  w.store.tick(w.pair, "conflict", "local", (e) => e.field === "description");
  // A conflict on the title, Thymer's labels and parent, Vikunja's due date.
  w.store.edit(a, { title: "L", labels: ["b"] });
  w.store.reparent(a, p2);
  await v.user.update(id, { title: "R", due: "2026-03-03" }, (await v.user.get(id)).task, undefined, 1);
  /** @type {Array<{ f: string, side: string, value: unknown }>} The values the user wrote. Under prefer none the pick drops
   * Vikunja's description; else the history keeps it. */
  const kept = [
    { f: "title", side: "thymer", value: "L" }, { f: "title", side: "vikunja", value: "R" }, { f: "labels", side: "thymer", value: ["b"] },
    { f: "parent", side: "thymer", value: vid(p2) }, { f: "due", side: "vikunja", value: "2026-03-03" },
    { f: "description", side: "thymer", value: "mine" }, ...(prefer === "none" ? [] : [{ f: "description", side: "vikunja", value: "see site" }]),
  ];
  /** @type {Record<string, Record<string, unknown>>} Each side's last value of each field it changed. */
  const latest = { thymer: { title: "L", labels: ["b"], parent: vid(p2) }, vikunja: { title: "R", due: "2026-03-03" } };
  /** @type {Record<string, Set<string>>} The sides each field changed on since both last held one value. */
  const edited = { title: new Set(["thymer", "vikunja"]), labels: new Set(["thymer"]), parent: new Set(["thymer"]), due: new Set(["vikunja"]), start: new Set(), description: new Set() };
  /** @param {"thymer" | "vikunja"} side @param {string} f @param {unknown} value */
  const userEdit = (side, f, value) => {
    kept.splice(0, kept.length, ...kept.filter((x) => !(x.side === side && x.f === f)), { f, side, value });
    /** @type {Record<string, unknown>} */ (latest[side])[f] = value;
    edited[f]?.add(side);
  };
  v.edit.vikunja = () => {
    v.server.edit(id, { start_date: "2026-04-04T12:00:00Z" });
    userEdit("vikunja", "start", "2026-04-04");
  };
  v.edit.thymer = () => {
    w.store.edit(a, { start: "2026-05-05" });
    userEdit("thymer", "start", "2026-05-05");
  };
  /** Each side's values, parents as Vikunja IDs; none for a task that is gone. */
  const sides = async () => {
    const l = /** @type {NonNullable<ReturnType<typeof w.store.line>>} */ (w.store.line(a));
    /** @type {Record<string, any>} */ const thymer = normalize({ ...l.task, parent: l.parentGuid === null ? null : vid(l.parentGuid) });
    /** @type {Record<string, any>} */ const vikunja = v.server.raw(id) ? (await v.user.get(id)).task : {};
    return { thymer, vikunja };
  };
  /** @param {import("../src/engine.js").Report} r @param {string} run */
  const check = async (r, run) => {
    const s = await sides();
    const rows = [...w.store.entries(w.pair, "history"), ...w.store.entries(w.pair, "conflict")].map((e) => e.entry);
    for (const { f, side, value } of kept) {
      const found = alike(s.thymer[f], value) || alike(s.vikunja[f], value) || rows.some((e) => e.field === f && (alike(e.local, value) || alike(e.remote, value)));
      assert.ok(found, `${at}, ${run}: ${side}'s ${f} ${JSON.stringify(value)} is overwritten with no record`);
    }
    reported(r, w, `${at}, ${run}`);
    return s;
  };
  const s0 = await sides();
  v.arm(k, exit);
  const r1 = await v.go();
  out.fired = v.hit;
  const gone = v.gone;
  v.disarm();
  if (gone) kept.splice(0, kept.length, ...kept.filter((x) => x.side === "thymer")); // another user deleted the task
  const s1 = await check(r1, "run 1");
  const halt = out.fired && (exit === "lease" || exit === "cancel");
  for (const f of EDITED) {
    for (const side of /** @type {const} */ (["thymer", "vikunja"])) {
      if (!halt || alike(s0[side][f], s1[side][f])) continue;
      /** @type {Record<string, unknown>} */ (latest[side])[f] = s1[side][f];
      edited[f]?.add(side);
    }
    // Where both sides hold one value now, it is the base: the user's values of that field need no record any more.
    if (halt || !alike(s1.thymer[f], s1.vikunja[f])) continue;
    edited[f]?.clear();
    kept.splice(0, kept.length, ...kept.filter((x) => !(x.f === f && alike(x.value, s1.thymer[f]))));
  }
  if (reedit === "thymer") {
    w.store.edit(a, { labels: ["b2"] });
    userEdit("thymer", "labels", ["b2"]);
  } else if (reedit === "vikunja" && !gone) {
    await v.user.update(id, { labels: ["c"] }, (await v.user.get(id)).task, undefined, 1);
    userEdit("vikunja", "labels", ["c"]);
  }
  v.deps.cache = newCache(); // a new load: what this one skipped is tried again
  await check(await v.go(), "run 2");
  const s = await check(await v.go(), "run 3");
  if (gone) {
    deep([w.store.line(a)?.reserved, w.store.entries(w.pair, "tombstone").map((e) => e.entry.guid)], [["deleted"], [a]], `${at}: the line is parked, its loss logged`);
    return;
  }
  const open = w.store.entries(w.pair, "conflict").map((e) => e.entry.field);
  for (const f of EDITED) {
    const by = /** @type {Set<string>} */ (edited[f]);
    const [mine, theirs] = [latest.thymer?.[f], latest.vikunja?.[f]];
    const both = by.size === 2 && !alike(mine, theirs);
    if (f !== "description" && both && prefer === "none") {
      deep([s.thymer[f], s.vikunja[f], open.includes(f)], [mine, theirs, true], `${at}: ${f} waits`);
      continue;
    }
    const want = f === "description" ? "mine" : both ? latest[prefer]?.[f] : by.has("thymer") ? mine : by.has("vikunja") ? theirs : s.vikunja[f];
    deep([s.thymer[f], s.vikunja[f], open.includes(f)], [want, want, false], `${at}: ${f}`);
  }
}

/**
 * A new line that matches a task parked as unmatched, with another description: the step writes the marker, unparks
 * the task and links the line, and ends early at `exit` (write request `k`); `reedit` changes the description between
 * runs, then a new load runs without faults. After each run every conflict it reports is logged and both descriptions
 * the user wrote are somewhere; at the end the line links the task.
 * @param {{ fired: boolean }} out @param {Pair["prefer"]} prefer @param {Exit} exit @param {number} k
 * @param {"none" | "thymer" | "vikunja"} reedit
 */
async function unparkStep(out, prefer, exit, k, reedit) {
  const at = `unpark under prefer ${prefer}, ${exit} at write ${k}, re-edit ${reedit}`;
  const w = await world({ pair: { prefer } });
  const v = exitWorld(w);
  const id = v.server.seed(1, { title: "Same", due_date: "2026-03-01T12:00:00Z", description: "<p>theirs</p>", labels: ["thymer-unmatched"] });
  const l = w.store.seed(w.target, task({ title: "Same", due: "2026-03-01", description: "mine" }));
  /** @type {Array<{ side: string, value: string }>} The descriptions the user wrote. */
  let kept = [{ side: "thymer", value: "mine" }, { side: "vikunja", value: "theirs" }];
  v.edit.vikunja = () => v.server.edit(id, { start_date: "2026-04-04T12:00:00Z" });
  v.edit.thymer = () => w.store.edit(l, { start: "2026-05-05" });
  /** @param {import("../src/engine.js").Report} r @param {string} run */
  const check = async (r, run) => {
    const mine = lt(w, l).description;
    const theirs = v.server.raw(id) ? (await v.user.get(id)).task.description : null;
    const rows = [...w.store.entries(w.pair, "history"), ...w.store.entries(w.pair, "conflict")].map((e) => e.entry);
    for (const { side, value } of kept) {
      assert.ok([mine, theirs].includes(value) || rows.some((e) => e.field === "description" && [e.local, e.remote].includes(value)), `${at}, ${run}: ${side}'s description ${value} is overwritten with no record`);
    }
    reported(r, w, `${at}, ${run}`);
  };
  v.arm(k, exit);
  const r1 = await v.go();
  out.fired = v.hit;
  const gone = v.gone;
  v.disarm();
  if (gone) kept = kept.filter((x) => x.side === "thymer"); // another user deleted the task
  await check(r1, "run 1");
  if (reedit === "thymer") {
    w.store.edit(l, { description: "mine2" });
    kept = [...kept.filter((x) => x.side !== "thymer"), { side: "thymer", value: "mine2" }];
  } else if (reedit === "vikunja" && !gone) {
    const t = await v.user.get(id);
    await v.user.update(id, { description: "theirs2" }, t.task, undefined, 1);
    kept = [...kept.filter((x) => x.side !== "vikunja"), { side: "vikunja", value: "theirs2" }];
  }
  v.deps.cache = newCache(); // a new load: what this one skipped is tried again
  await check(await v.go(), "run 2");
  await check(await v.go(), "run 3");
  const vid = w.store.line(l)?.meta?.vikunjaId;
  const t = (await v.user.list(1)).tasks.find((x) => x.id === vid);
  deep([gone || vid === id, t?.reserved, t?.markerGuid], [true, [], l], `${at}: the line links the task`);
}

/**
 * A new line's create (its task, labels and parent) under `prefer` ends early at `exit` (write request `k`); `reedit`
 * changes the title between runs, then a new load runs without faults. At the end one task holds the line's values and
 * the user's last title on both sides, with no conflict: the base held what the create landed (thymer-todo-chus).
 * @param {{ fired: boolean }} out @param {Pair["prefer"]} prefer @param {Exit} exit @param {number} k
 * @param {"none" | "thymer" | "vikunja"} reedit
 */
async function createStep(out, prefer, exit, k, reedit) {
  const at = `create under prefer ${prefer}, ${exit} at write ${k}, re-edit ${reedit}`;
  const w = await world({ pair: { prefer } });
  const v = exitWorld(w);
  const p = w.store.seed(w.target, task({ title: "P" }));
  await v.go();
  const a = w.store.seed(w.target, task({ title: "T", labels: ["a"] }), { parentGuid: p });
  v.arm(k, exit);
  await v.go();
  out.fired = v.hit;
  v.disarm();
  const made = async () => (await v.user.list(1)).tasks.filter((t) => t.markerGuid === a);
  const [t] = await made();
  // A halt after the task landed writes no base (design: Early exits): an edit before the next run reads as a conflict.
  const nobase = (exit === "lease" || exit === "cancel") && out.fired && t !== undefined && w.store.line(a)?.meta?.vikunjaId !== t.id;
  let [mine, theirs] = ["T", "T"];
  if (reedit === "thymer") {
    w.store.edit(a, { title: "L2" });
    mine = "L2";
  } else if (reedit === "vikunja" && t) {
    await v.user.update(t.id, { title: "V2" }, t.task, undefined, 1);
    theirs = "V2";
  }
  v.deps.cache = newCache(); // a new load: what this one skipped is tried again
  w.box.t += ORPHAN_GRACE_MS;
  await v.go();
  await v.go();
  const ts = await made();
  const conflicts = w.store.entries(w.pair, "conflict").map((e) => e.entry.field);
  const both = nobase && mine !== theirs;
  const titles = !both ? (mine === "T" ? [theirs, theirs] : [mine, mine]) : prefer === "none" ? [mine, theirs] : prefer === "thymer" ? [mine, mine] : [theirs, theirs];
  deep([ts.length, lt(w, a).title, ts[0]?.task.title, ts[0]?.task.labels, ts[0]?.task.parent, w.store.line(a)?.meta?.vikunjaId, conflicts],
    [1, ...titles, ["a"], w.store.line(p)?.meta?.vikunjaId, ts[0]?.id, both && prefer === "none" ? ["title"] : []], at);
  if (both && prefer !== "none") assert.ok(w.store.entries(w.pair, "history").some((e) => [e.entry.local, e.entry.remote].includes(prefer === "thymer" ? theirs : mine)), `${at}: the overwritten title is in the history`);
}

/**
 * A new Vikunja task's line, then its marker, under `prefer`, ends early at `exit` (write request `k`); `reedit` changes
 * the description between runs, then a new load runs without faults. At the end one line links the task, and both hold
 * the user's last description with no conflict: the base held what the line's create wrote.
 * @param {{ fired: boolean }} out @param {Pair["prefer"]} prefer @param {Exit} exit @param {number} k
 * @param {"none" | "thymer" | "vikunja"} reedit
 */
async function lineStep(out, prefer, exit, k, reedit) {
  const at = `line create under prefer ${prefer}, ${exit} at write ${k}, re-edit ${reedit}`;
  const w = await world({ pair: { prefer } });
  const v = exitWorld(w);
  const id = v.server.seed(1, { title: "N", description: "<p>d</p>", done: true });
  v.arm(k, exit);
  await v.go();
  out.fired = v.hit;
  const gone = v.gone;
  v.disarm();
  const lines = () => w.store.tasks(w.pair).filter((l) => !l.reserved.length);
  const [l] = lines();
  let [mine, theirs] = ["d", "d"];
  if (reedit === "thymer" && l) {
    w.store.edit(l.guid, { description: "d2" });
    mine = "d2";
  } else if (reedit === "vikunja" && !gone) {
    await v.user.update(id, { description: "d3" }, (await v.user.get(id)).task, undefined, 1);
    theirs = "d3";
  }
  v.deps.cache = newCache(); // a new load: what this one skipped is tried again
  w.box.t += ORPHAN_GRACE_MS;
  await v.go();
  w.box.t += ORPHAN_GRACE_MS;
  await v.go();
  if (gone) return;
  const ls = lines();
  const t = (await v.user.get(id));
  const conflicts = w.store.entries(w.pair, "conflict").map((e) => e.entry.field);
  const want = mine === "d" ? theirs : mine;
  deep([ls.length, ls[0]?.meta?.vikunjaId, t.markerGuid, ls[0]?.task.description, t.task.description, ls[0]?.task.done, conflicts], [1, id, ls[0]?.guid, want, want, true, []], at);
}

/**
 * A loss and its restore: `side` deletes the task (Thymer its line, Vikunja its task) under `mode`; `half`: the park
 * ended after its label landed (400 at its description write). The exit fires in `phase`: the park or delete of the
 * loss, or the restore after the user ticks its tombstone; `reedit` changes the title between that run and a new load
 * without faults. After each run a task the sync parked or deleted has its tombstone, and a tombstone goes only when a
 * live line holds the task again with no task left parked; at the end there is one line and one task, linked both
 * ways, with the user's last title and no tombstone.
 * @param {{ fired: boolean }} out @param {{ side: "thymer" | "vikunja", mode: Pair["deleteMode"], half?: boolean }} loss
 * @param {"park" | "restore"} phase @param {Exit} exit @param {number} k @param {"none" | "thymer" | "vikunja"} reedit
 */
async function lossStep(out, { side, mode, half }, phase, exit, k, reedit) {
  const at = `${phase} of a ${side} deletion in ${mode} mode${half ? " after a half park" : ""}, ${exit} at write ${k}, re-edit ${reedit}`;
  const w = await world({ pair: { deleteMode: mode } });
  const v = exitWorld(w);
  const a = w.store.seed(w.target, task({ title: "T", labels: ["a"] }));
  await v.go();
  const id = /** @type {number} */ (w.store.line(a)?.meta?.vikunjaId);
  const want = { title: "T", due: /** @type {string | null} */ (null) };
  const tasks = async () => (await v.user.list(1)).tasks;
  const live = () => w.store.tasks(w.pair).filter((l) => !l.reserved.length);
  const tombs = () => w.store.entries(w.pair, "tombstone");
  let ticked = false;
  let gone = false;
  v.edit.vikunja = () => {
    if (!v.server.raw(id)) return;
    v.server.edit(id, { due_date: "2026-04-04T12:00:00Z" });
    want.due = "2026-04-04";
  };
  v.edit.thymer = () => {
    const [l] = live();
    if (!l) return;
    w.store.edit(l.guid, { due: "2026-05-05" });
    want.due = "2026-05-05";
  };
  /** A task the sync parked or deleted keeps its tombstone; a ticked one goes only once a live line holds the task again
   * and no task is left parked. @param {string} run */
  const check = async (run) => {
    const rows = tombs();
    if (rows.some((r) => r.picked === true) || ((!ticked || gone) && rows.length)) return; // a task another user deleted is a loss of its own
    const ts = await tasks();
    const untouched = !ticked && side === "thymer" && ts.some((t) => t.id === id && !t.reserved.length); // nothing removed
    assert.ok(untouched || (live().length === 1 && !ts.some((t) => t.reserved.length)), `${at}, ${run}: the tombstone is gone, the task is not restored`);
  };
  /** The exit fires in this run when `now`. @param {boolean} now */
  const go = async (now) => {
    if (now) v.arm(k, exit);
    await v.go();
    if (now) out.fired = v.hit;
    gone ||= now && v.gone; // another user deleted the task: a loss of its own
    v.disarm();
    await check(now ? "the faulty run" : "a later run");
  };
  /** The user's edit between runs, then a new load. @returns {Promise<string[]>} the title each side holds after it */
  const edit = async () => {
    const [l] = live();
    const t = (await tasks())[0];
    /** @type {[string, string]} */ const titles = ["T", "T"];
    if (reedit === "thymer" && l) {
      w.store.edit(l.guid, { title: "L2" });
      want.title = titles[0] = "L2";
    } else if (reedit === "vikunja" && t) {
      await v.user.update(t.id, { title: "V2" }, t.task, undefined, 1);
      want.title = titles[1] = "V2";
    }
    v.deps.cache = newCache(); // a new load: what this one skipped is tried again
    w.box.t += ORPHAN_GRACE_MS; // and it waits for a line it never linked
    return titles;
  };
  if (side === "thymer") w.store.deleteLine(a);
  else v.server.remove(id);
  if (half) v.arm(3, 400); // the park's label landed, its description write is refused: the marker stays
  await go(phase === "park");
  /** The user restores the loss: each of its tombstone rows gets the tick. */
  const restore = () => {
    w.store.tick(w.pair, "tombstone", true);
    ticked ||= tombs().length > 0;
  };
  if (phase === "park") {
    restore(); // at once: a removal that ended early may still be pending (thymer-todo-1i5a)
    await edit();
    await go(false);
    w.box.t += ORPHAN_GRACE_MS; // in delete mode a new load waits that long for a line it never linked (thymer-todo-9xv)
    await go(false);
  } else assert.ok(tombs().length, `${at}: the loss is logged`);
  restore();
  let titles = ["T", "T"];
  let nobase = false;
  if (phase === "restore") {
    await go(true);
    const [l] = live();
    const t = (await tasks())[0];
    // A halt after the task landed writes no base (design: Early exits): an edit before the next run reads as a conflict.
    nobase = (exit === "lease" || exit === "cancel") && out.fired && t !== undefined && l !== undefined && l.meta?.vikunjaId !== t.id;
    titles = await edit();
  }
  await go(false);
  w.box.t += ORPHAN_GRACE_MS;
  await go(false);
  if (gone && tombs().length) return; // the deletion is a loss of its own, logged
  const waits = nobase && titles[0] !== titles[1]; // under prefer none
  const ls = live();
  const ts = await tasks();
  deep([ls.length, ts.length, ts.filter((x) => x.reserved.length).length, tombs().length], [1, 1, 0, 0], `${at}: one line, one task, no tombstone`);
  const [line, tk] = /** @type {[(typeof ls)[0], (typeof ts)[0]]} */ ([ls[0], ts[0]]);
  const conflicts = w.store.entries(w.pair, "conflict").map((e) => e.entry.field);
  deep([line.meta?.vikunjaId, tk.markerGuid, line.task.title, tk.task.title, line.task.due, tk.task.due, conflicts],
    [tk.id, line.guid, ...(waits ? titles : [want.title, want.title]), want.due, want.due, waits ? ["title"] : []], `${at}: linked`);
}

/** @param {World} w @param {string} guid */
const lt = (w, guid) => /** @type {Task} */ (w.store.line(guid)?.task);
/** @param {World} w @param {number} id */
const rt = (w, id) => /** @type {Task} */ (w.remote.row(id)?.task);

/** The audit is clean and the next run writes nothing. @param {World} w */
async function settle(w, pair = w.pair) {
  const a = await audit(pair, w.deps);
  deep(a.doubleClaims, [], "double claims");
  deep(a.unlinked, [], "unlinked tasks");
  reset(w);
  const r = await run(w, {}, pair);
  eq(r.halted, undefined, `idle run halted: ${r.halted}`);
  eq(w.store.writes, 0, `store writes in an idle run: ${w.store.calls.join(",")}`);
  eq(w.remote.writes, 0, `remote writes in an idle run: ${w.remote.calls.join(",")}`);
  return a;
}

/** Every linked line equals its Vikunja task, with the marker pointing back. @param {World} w */
function assertMirrored(w) {
  for (const l of w.store.tasks(w.pair)) {
    if (!l.meta) continue;
    const r = w.remote.row(l.meta.vikunjaId);
    if (!r) throw new Error(`remote ${l.meta.vikunjaId} of ${l.guid}`);
    const par = l.parentGuid ? (w.store.line(l.parentGuid)?.meta?.vikunjaId ?? null) : null;
    const priority = l.task.priority ?? l.meta.base.priority; // no line states one: it is the link's, as the adapter reads it
    deep({ ...l.task, parent: par, ...(priority === undefined ? {} : { priority }) }, r.task);
    eq(r.markerGuid, l.guid);
  }
}

/** @param {number} a */
function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A store on which every instance believes it holds the lease: the Thymer sync delay at its worst. @param {any} s @param {string} instance */
const noLease = (s, instance) => Object.assign(Object.create(s), { lease: async () => ({ instance, until: Infinity, server: null }), setLease: async () => {} });

describe("engine", () => {
  // ------------------------------------------------------------------ 1-2
  it("G1: a second run after a sync makes zero writes", async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) {
      w.store.seed(w.target, task({ title: `L${i}`, due: `2026-03-0${i + 1}` }));
      w.remote.seed(1, task({ title: `R${i}`, labels: ["a"] }));
    }
    const r = await run(w);
    eq(r.halted, undefined);
    eq(r.counts.created, 6);
    const a = await audit(w.pair, w.deps);
    eq(a.linkedPairs, 6); // G2's count check: zero writes must not come from skipped tasks
    eq(a.localCount, 6);
    eq(a.remoteCount, 6);
    await settle(w);
  });

  it("G1: an edit on each side reaches the other in one run", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    const b = link(w, { title: "B", due: "2026-03-01" });
    w.store.edit(a.guid, { title: "A2" });
    w.remote.edit(b.id, { due: "2026-04-01", done: true });
    const r = await run(w);
    eq(r.counts.updated, 2);
    eq(rt(w, a.id).title, "A2");
    eq(lt(w, b.guid).due, "2026-04-01");
    eq(lt(w, b.guid).done, true);
    await settle(w);
  });

  // ------------------------------------------------------------------ 3-7
  it("G2: 1,000 tasks per side; first sync; Audit equals direct counts", async () => {
    const w = await world();
    for (let i = 0; i < 1000; i++) {
      w.store.seed(w.target, task({ title: `L${i}` }));
      w.remote.seed(1, task({ title: `R${i}` }));
    }
    const r = await run(w);
    eq(r.halted, undefined);
    const a = await audit(w.pair, w.deps);
    eq(a.linkedPairs, 2000);
    eq(a.localCount, w.store.tasks(w.pair).length);
    eq(a.remoteCount, w.remote.tasks(1).length);
    eq(a.localCount, 2000);
    await settle(w);
  });

  describe("G2: a fault between the two writes of each create row; the next run adopts", () => {
    it("Thymer line to Vikunja task: the task exists, the line has no meta", async () => {
      const w = await world();
      w.store.seed(w.target, task({ title: "X" }));
      w.store.fault({ op: "setMeta", from: 1, error: "store" });
      let r = await run(w);
      eq(r.halted, "error");
      eq(w.remote.tasks(1).length, 1);
      w.store.fault(null);
      r = await run(w);
      eq(r.halted, undefined);
      eq(r.counts.adopted, 1);
      eq(w.remote.tasks(1).length, 1);
      eq(w.store.tasks(w.pair).length, 1);
      await settle(w);
    });

    it("0gc: a create whose label or parent call fails is adopted without a conflict", async () => {
      for (const op of ["label", "parent"]) {
        const w = await world();
        const p = link(w, { title: "P" });
        const guid = w.store.seed(w.target, task({ title: "X", labels: ["a"] }), { parentGuid: p.guid });
        w.remote.fault({ op, from: 1, error: "network" });
        eq((await run(w)).halted, "error", op);
        w.remote.fault(null);
        const r = await run(w);
        eq(r.counts.adopted, 1, op);
        eq(r.counts.conflicts, 0, op);
        const id = /** @type {number} */ (w.store.line(guid)?.meta?.vikunjaId);
        deep(rt(w, id).labels, ["a"], op);
        eq(rt(w, id).parent, p.id, op);
        await settle(w);
      }
    });

    it("Vikunja task to Thymer line: a crash before the marker", async () => {
      const w = await world();
      w.remote.seed(1, task({ title: "Y", description: "note" }));
      w.remote.fault({ op: "update", from: 1, error: "network" });
      let r = await run(w);
      eq(r.halted, "error");
      eq(w.store.tasks(w.pair).length, 1);
      w.remote.fault(null);
      r = await run(w);
      eq(r.counts.adopted, 1);
      eq(w.store.tasks(w.pair).length, 1);
      eq(w.remote.tasks(1).length, 1);
      await settle(w);
      assertMirrored(w);
    });

    it("Vikunja task to Thymer line: a crash before the full base", async () => {
      const w = await world();
      w.remote.seed(1, task({ title: "Y", description: "note" }));
      w.store.fault({ op: "setMeta", from: 1, error: "store" });
      let r = await run(w);
      eq(r.halted, "error");
      w.store.fault(null);
      r = await run(w);
      eq(r.halted, undefined);
      eq(w.store.tasks(w.pair).length, 1);
      eq(w.remote.tasks(1).length, 1);
      await settle(w);
      assertMirrored(w);
    });
  });

  it("G2: barriers make two instances create the same task; the next full run parks the equal Vikunja copy duplicate (bj6.198)", async () => {
    const w = await world();
    const x = w.store.seed(w.target, task({ title: "X", labels: ["a"] }));
    /** @type {Deps} */ const depsA = { ...w.deps, store: noLease(w.store, "A") };
    /** @type {Deps} */ const depsB = { ...w.deps, instance: "B", cache: newCache(), store: noLease(w.store, "B") };
    const gate = w.remote.barrier("create");
    const pa = run(w, {}, w.pair, depsA);
    const pb = run(w, {}, w.pair, depsB);
    await gate.reached(2);
    gate.resolve();
    await Promise.all([pa, pb]);
    eq(w.remote.tasks(1).length, 2);
    const r = await run(w);
    eq(r.halted, undefined);
    eq(r.counts.repaired >= 1, true);
    eq(r.counts.deleted, 0);
    const [keep, dup] = w.remote.tasks(1);
    deep([keep?.reserved, dup?.reserved], [[], ["duplicate"]]);
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    eq(w.store.line(x)?.meta?.vikunjaId, keep?.id);
    await settle(w);
  });

  it("G2: a copied line becomes new; the original keeps its link", async () => {
    const w = await world();
    const o = link(w, { title: "Orig" });
    const meta = w.store.line(o.guid)?.meta ?? null;
    const copy = w.store.seed(w.target, task({ title: "Orig" }), { meta });
    const r = await run(w);
    eq(r.halted, undefined);
    eq(w.store.line(o.guid)?.meta?.vikunjaId, o.id);
    eq(w.remote.row(o.id)?.markerGuid, o.guid);
    const cm = w.store.line(copy)?.meta;
    assert.ok(cm && cm.vikunjaId !== o.id);
    eq(w.remote.tasks(1).length, 2);
    await settle(w);
  });

  it("G2: a Vikunja copy that differs from the original is parked duplicate, never deleted", async () => {
    const w = await world();
    const x = w.store.seed(w.target, task({ title: "X" }));
    const a = w.remote.seed(1, task({ title: "X" }), { markerGuid: x });
    const b = w.remote.seed(1, task({ title: "X", description: "edited by hand" }), { markerGuid: x });
    w.store.pokeMeta(x, { v: 1, vikunjaId: a, base: task({ title: "X" }) });
    const r = await run(w);
    eq(r.halted, undefined);
    deep(w.remote.row(b)?.reserved, ["duplicate"]);
    eq(w.remote.row(b)?.markerGuid, null);
    eq(rt(w, b).description, "edited by hand");
    eq(w.remote.row(a)?.markerGuid, x);
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    await settle(w);
  });

  it("G2: lines that name one task when the marker names none: the lowest GUID keeps the link, the others are parked duplicate", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "Y" }));
    const meta = { v: 1, vikunjaId: id, base: task({ title: "Y" }) };
    const g1 = w.store.seed(w.target, task({ title: "Y" }), { meta });
    const g2 = w.store.seed(w.target, task({ title: "Y" }), { meta });
    eq((await run(w)).halted, undefined);
    eq(w.store.line(g1)?.meta?.vikunjaId, id);
    eq(w.remote.row(id)?.markerGuid, g1);
    deep(w.store.line(g2)?.reserved, ["duplicate"]);
    eq(w.store.line(g2)?.meta, null);
    eq(w.remote.tasks(1).length, 1);
    await settle(w);
  });

  it("thymer-todo-02fe: a stale park of a duplicate line counts stale, not parked", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "Y" }));
    const meta = { v: 1, vikunjaId: id, base: task({ title: "Y" }) };
    w.store.seed(w.target, task({ title: "Y" }), { meta });
    w.store.seed(w.target, task({ title: "Y" }), { meta });
    w.store.park = async () => "stale";
    const { counts } = await run(w);
    deep([counts.stale, counts.parked, counts.repaired], [1, 0, 0]);
  });

  it("thymer-todo-02fe: a stale park of a duplicate task counts stale, not parked", async () => {
    const w = await world();
    const x = w.store.seed(w.target, task({ title: "X" }));
    const a = w.remote.seed(1, task({ title: "X" }), { markerGuid: x });
    w.remote.seed(1, task({ title: "X", description: "edited by hand" }), { markerGuid: x });
    w.store.pokeMeta(x, { v: 1, vikunjaId: a, base: task({ title: "X" }) });
    w.remote.park = async () => "stale";
    const { counts } = await run(w);
    deep([counts.stale, counts.parked, counts.repaired], [1, 0, 0]);
  });

  it("G2: an incremental run skips lines that name one task with zero writes; the next full run repairs", async () => {
    const w = await world();
    const o = link(w, { title: "Orig" });
    await run(w); // the watermark: the next run may be incremental
    const copy = w.store.seed(w.target, task({ title: "Orig" }), { meta: w.store.line(o.guid)?.meta ?? null });
    reset(w);
    const r = await run(w, { kind: "incremental" });
    eq(r.halted, undefined);
    eq(r.counts.skipped, 1);
    eq(w.store.writes + w.remote.writes, 0, `writes: ${[...w.store.calls, ...w.remote.calls].join(",")}`);
    eq((await run(w)).halted, undefined);
    eq(w.store.line(o.guid)?.meta?.vikunjaId, o.id);
    assert.ok(w.store.line(copy)?.meta?.vikunjaId !== o.id);
    await settle(w);
  });

  it("G2: an incremental run skips Vikunja tasks that name one line with zero writes; the next full run repairs", async () => {
    const w = await world();
    const o = link(w, { title: "X" });
    await run(w);
    const b = w.remote.seed(1, task({ title: "X" }), { markerGuid: o.guid }); // listed: seeded after the watermark
    w.remote.edit(o.id, { title: "X2" }); // listed too
    reset(w);
    const r = await run(w, { kind: "incremental" });
    eq(r.halted, undefined);
    eq(r.counts.skipped, 1);
    eq(w.store.writes + w.remote.writes, 0, `writes: ${[...w.store.calls, ...w.remote.calls].join(",")}`);
    eq((await run(w)).halted, undefined);
    deep(w.remote.row(b)?.reserved, ["duplicate"]);
    eq(w.remote.row(o.id)?.markerGuid, o.guid);
    await settle(w);
  });

  for (const side of /** @type {const} */ (["thymer", "vikunja"])) {
    it(`G3: if the tombstone cannot be written, nothing is removed (${side} side deleted)`, async () => {
      const w = await world({ pair: { deleteMode: "delete" } });
      const x = link(w, { title: "X" });
      await run(w);
      if (side === "thymer") w.store.deleteLine(x.guid);
      else w.remote.deleteTask(x.id);
      w.store.fault({ op: "log", from: 1, error: "store" });
      let r = await run(w);
      eq(r.halted, "error");
      assert.ok(side === "thymer" ? w.remote.row(x.id) : w.store.line(x.guid), "the survivor is still there");
      w.store.fault(null);
      r = await run(w);
      eq(r.halted, undefined);
      eq(w.store.entries(w.pair, "tombstone").length, 1);
      eq(side === "thymer" ? w.remote.row(x.id) : w.store.line(x.guid), undefined);
    });
  }

  it("G2: lost meta is adopted; differing fields become conflicts", async () => {
    const w = await world();
    const g = w.store.seed(w.target, task({ title: "A", due: "2026-03-01" }));
    const id = w.remote.seed(1, task({ title: "A2", due: "2026-03-01" }), { markerGuid: g });
    const r = await run(w);
    eq(r.counts.adopted, 1);
    eq(r.counts.conflicts, 1);
    eq(w.store.line(g)?.meta?.vikunjaId, id);
    const c = w.store.entries(w.pair, "conflict");
    eq(c.length, 1);
    eq(c[0]?.entry.field, "title");
    eq(lt(w, g).title, "A");
    eq(rt(w, id).title, "A2");
    eq(w.remote.tasks(1).length, 1);
    await settle(w);
  });

  // ------------------------------------------------------------------ 8-9
  for (const mode of /** @type {const} */ (["flag", "delete"])) {
    it(`G3: deletion on each side, ${mode} mode; each tombstone restores`, async () => {
      const w = await world({ pair: { deleteMode: mode } });
      const r2 = w.store.addRecord("C1");
      const s = link(w, { title: "S" }, { record: r2 });
      const v = link(w, { title: "V" });
      link(w, { title: "Keep" });
      await run(w);
      w.store.deleteLine(s.guid);
      w.remote.deleteTask(v.id);
      let r = await run(w);
      eq(r.halted, undefined);
      const tombs = w.store.entries(w.pair, "tombstone");
      eq(tombs.length, 2);
      const ts = tombs.find((t) => t.entry.guid === s.guid)?.entry;
      const tv = tombs.find((t) => t.entry.vikunjaId === v.id)?.entry;
      eq(ts.side, "thymer");
      eq(ts.survivor.title, "S");
      eq(ts.recordGuid, r2);
      eq(ts.base, null);
      eq(ts.reason, mode === "flag" ? "deleted" : "delete-mode");
      eq(tv.side, "vikunja");
      eq(tv.survivor.title, "V");
      eq(tv.base.title, "V");
      eq(tv.mode, mode);
      if (mode === "flag") {
        deep(w.remote.row(s.id)?.reserved, ["deleted"]);
        deep(w.store.line(v.guid)?.reserved, ["deleted"]);
      } else {
        eq(w.remote.row(s.id), undefined);
        eq(w.store.line(v.guid), undefined);
      }
      eq((await run(w)).counts.parked + (await run(w)).counts.deleted, 0); // nothing is parked or deleted twice
      w.store.tick(w.pair, "tombstone", true);
      r = await run(w);
      eq(r.counts.restored, 2);
      eq(w.store.entries(w.pair, "tombstone").length, 0);
      for (const title of ["S", "V"]) {
        assert.ok(w.store.tasks(w.pair).some((l) => l.task.title === title && l.reserved.length === 0), `line ${title}`);
        assert.ok(w.remote.tasks(1).some((x) => x.task.title === title && x.reserved.length === 0), `task ${title}`);
      }
      if (mode === "flag") eq(w.remote.row(s.id)?.reserved.length, 0); // the same Vikunja task, un-parked
      await settle(w);
      assertMirrored(w);
    });
  }

  it("thymer-todo-zpe: two devices' tombstones of one task restore it once", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const p = link(w, { title: "P" });
    await run(w);
    w.remote.deleteTask(p.id);
    await run(w);
    const [row] = await w.store.readLog(w.pair, "tombstone");
    assert.ok(row);
    await w.store.log(w.pair, "tombstone", row.entry); // the other device's record
    w.store.tick(w.pair, "tombstone", true);
    eq((await run(w)).counts.restored, 1);
    await settle(w);
    deep([w.store.tasks(w.pair).filter((l) => l.task.title === "P").length, (await w.store.readLog(w.pair, "tombstone")).length], [1, 0]);
  });

  it("thymer-todo-ued: a picked conflict row wins over another device's unpicked one", async () => {
    const w = await world();
    const a = link(w, { title: "T" });
    await run(w);
    w.store.edit(a.guid, { title: "Mine" });
    w.remote.edit(a.id, { title: "Theirs" });
    await run(w);
    const [row] = await w.store.readLog(w.pair, "conflict");
    assert.ok(row);
    w.store.tick(w.pair, "conflict", "local");
    await w.store.log(w.pair, "conflict", row.entry); // the other device's record, unpicked, read after
    await run(w);
    eq(w.remote.row(a.id)?.task.title, "Mine");
  });

  it("G3: child task lines move up; a restored parent does not take them back", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const p = link(w, { title: "P" });
    const c = link(w, { title: "C" }, { parentGuid: p.guid, parentId: p.id });
    await run(w);
    w.remote.deleteTask(p.id);
    w.remote.edit(c.id, { parent: null }); // the server drops the relation with the parent
    const r = await run(w);
    eq(r.halted, undefined);
    eq(w.store.line(p.guid), undefined);
    eq(w.store.line(c.guid)?.parentGuid, null);
    assert.ok(w.remote.row(c.id));
    w.store.tick(w.pair, "tombstone", true);
    eq((await run(w)).counts.restored, 1);
    eq(w.store.line(c.guid)?.parentGuid, null);
    assert.ok(w.store.tasks(w.pair).some((l) => l.task.title === "P"));
    await settle(w);
  });

  it("G2, G3: a failed listing ends the run with zero writes", async () => {
    for (const side of /** @type {const} */ (["remote", "store", "page2"])) {
      const w = await world({ remote: { pageSize: 2 }, pair: { deleteMode: "delete" } });
      for (let i = 0; i < 5; i++) link(w, { title: `T${i}` });
      await run(w);
      w.remote.deleteTask(1); // a deletion the run could act on
      w.store.edit(w.store.tasks(w.pair)[1]?.guid ?? "", { title: "edited" });
      reset(w);
      if (side === "remote") w.remote.fault({ op: "list", from: 1, error: "network" });
      if (side === "store") w.store.fault({ op: "list", from: 1, error: "store" });
      if (side === "page2") w.remote.fault({ op: "list", from: 2, error: "server" });
      const r = await run(w);
      eq(r.halted, "error", side);
      eq(r.errors.length, 1, side);
      eq(w.store.writes, 0, side);
      eq(w.remote.writes, 0, side);
      eq(w.store.entries(w.pair, "tombstone").length, 0, side);
    }
  });

  // ------------------------------------------------------------------ 10-11
  it("G4: default waits; a preferred side wins and logs history; a pick applies", async () => {
    const w = await world();
    const a = link(w, { title: "T", due: "2026-03-01" });
    w.store.edit(a.guid, { due: "2026-03-03" });
    w.remote.edit(a.id, { due: "2026-03-05" });
    const r = await run(w);
    eq(r.counts.conflicts, 1);
    eq(lt(w, a.guid).due, "2026-03-03");
    eq(rt(w, a.id).due, "2026-03-05");
    const c = w.store.entries(w.pair, "conflict");
    eq(c.length, 1);
    deep({ f: c[0]?.entry.field, l: c[0]?.entry.local, r: c[0]?.entry.remote }, { f: "due", l: "2026-03-03", r: "2026-03-05" });
    await settle(w); // a waiting conflict writes nothing
    w.store.tick(w.pair, "conflict", "local");
    await run(w);
    eq(rt(w, a.id).due, "2026-03-03");
    eq(lt(w, a.guid).due, "2026-03-03");
    eq(w.store.entries(w.pair, "conflict").length, 0);
    await settle(w);

    const p = await world({ pair: { prefer: "vikunja" } });
    const b = link(p, { title: "T", due: "2026-03-01" });
    p.store.edit(b.guid, { due: "2026-03-03" });
    p.remote.edit(b.id, { due: "2026-03-05" });
    await run(p);
    eq(lt(p, b.guid).due, "2026-03-05");
    eq(rt(p, b.id).due, "2026-03-05");
    eq(p.store.entries(p.pair, "conflict").length, 0);
    const h = p.store.entries(p.pair, "history");
    eq(h.length, 1);
    eq(h[0]?.entry.local, "2026-03-03");
    await settle(p);
  });

  it("G5: title, done, due, date range, labels, description and parent round trip in both directions", async () => {
    const w = await world();
    const par = w.store.seed(w.target, task({ title: "Parent", labels: ["a", "b"], due: "2026-05-01", start: "2026-04-28", description: "l1\nl2" }));
    w.store.seed(w.target, task({ title: "Child", done: true }), { parentGuid: par });
    const rp = w.remote.seed(1, task({ title: "RParent", labels: ["z"] }));
    w.remote.seed(1, task({ title: "RChild", description: "d", parent: rp }));
    eq((await run(w)).halted, undefined);
    assertMirrored(w);
    const child = w.remote.tasks(1).find((r) => r.task.title === "Child");
    eq(child?.task.parent, w.store.line(par)?.meta?.vikunjaId);
    const rchild = w.store.tasks(w.pair).find((l) => l.task.title === "RChild");
    eq(rchild?.parentGuid, w.store.tasks(w.pair).find((l) => l.task.title === "RParent")?.guid);
    await settle(w);
    // edits in both directions
    w.store.edit(par, { title: "Parent2", labels: ["a"], description: "x", start: null, due: "2026-06-01" });
    w.remote.edit(rp, { title: "RParent2", done: true, labels: [], due: "2026-07-01", start: "2026-06-30" });
    eq((await run(w)).halted, undefined);
    assertMirrored(w);
    eq(rt(w, rp).title, "RParent2");
    eq(lt(w, par).title, "Parent2");
    await settle(w);
    // a Vikunja time of exactly 12:00 UTC shows as a date and stays in Vikunja
    const d = w.remote.seed(1, task({ title: "Noon" }));
    w.remote.seedRawDue(d, "2026-07-15T12:00:00Z");
    await run(w);
    const noon = w.store.tasks(w.pair).find((l) => l.task.title === "Noon");
    eq(noon?.task.due, "2026-07-15");
    eq(w.remote.rawDue(d), "2026-07-15T12:00:00Z");
    await settle(w);
    eq(w.remote.rawDue(d), "2026-07-15T12:00:00Z");
    w.store.edit(noon?.guid ?? "", { due: "2026-07-16" });
    await run(w);
    eq(w.remote.rawDue(d), "2026-07-16T12:00:00Z");
    await settle(w);
  });

  // ------------------------------------------------------------------ 12
  it("G8, Lease: two instances with writes never execute for one pair while the other's confirmed lease is valid", async () => {
    const w = await world();
    w.store.seed(w.target, task({ title: "FromThymer" }));
    w.remote.seed(1, task({ title: "FromVikunja" }));
    /** @type {Deps} */ const depsB = { ...w.deps, instance: "B", cache: newCache() };
    const gate = w.remote.barrier("create");
    const pa = run(w);
    await gate.reached(1); // A holds a confirmed lease and is about to write
    const before = { s: w.store.writes, r: w.remote.writes };
    const rb = await run(w, {}, w.pair, depsB);
    eq(rb.halted, "lease");
    eq(w.store.writes, before.s);
    eq(w.remote.writes, before.r);
    gate.resolve();
    const ra = await pa;
    eq(ra.halted, undefined);
    eq(ra.counts.created, 2);
    eq(await w.store.lease(w.pair), null); // released at the end
    eq((await run(w, {}, w.pair, depsB)).halted, undefined);
    await settle(w);
  });

  // ------------------------------------------------------------------ 13
  describe("G9: safe first run", () => {
    /** @param {World} w */
    function fixture(w) {
      const same = { local: w.store.seed(w.target, task({ title: "Same", due: "2026-03-01" })), remote: w.remote.seed(1, task({ title: "Same", due: "2026-03-01" })) };
      w.store.seed(w.target, task({ title: "OnlyL" }));
      w.remote.seed(1, task({ title: "OnlyR" }));
      w.store.seed(w.target, task({ title: "Dup" }));
      w.store.seed(w.target, task({ title: "Dup" }));
      w.remote.seed(1, task({ title: "Dup" }));
      w.store.seed(w.target, task({ title: "Dup2" }));
      w.remote.seed(1, task({ title: "Dup2" }));
      w.remote.seed(1, task({ title: "Dup2" }));
      return same;
    }

    it("an inactive pair makes zero writes and zero requests on every automatic trigger", async () => {
      const w = await world({ pair: { active: false } });
      fixture(w);
      reset(w);
      for (const o of /** @type {const} */ ([{ kind: "full" }, { kind: "incremental" }, { kind: "full", mode: "dry" }])) {
        const r = await run(w, o);
        eq(r.halted, "inactive");
      }
      eq(w.store.writes, 0);
      eq(w.remote.writes, 0);
      eq(w.remote.requests, 0);
    });

    it("the confirmed apply links, creates and parks ambiguous tasks on both sides", async () => {
      const w = await world({ pair: { active: false } });
      const same = fixture(w);
      reset(w);
      const dry = await run(w, { mode: "dry", allowInitialMatch: true });
      eq(dry.halted, undefined);
      const plan = dry.plan ?? [];
      assert.ok(plan.length > 0);
      eq(w.store.writes + w.remote.writes, 0);
      eq(plan.filter((p) => p.op === "link").length, 1);
      eq(plan.filter((p) => p.op === "create").length, 2);
      eq(plan.filter((p) => p.op === "park").length, 6);
      const r = await run(w, { allowInitialMatch: true, confirmedPlan: plan });
      eq(r.halted, undefined); // 6 parks exceed the breaker, but the confirmed plan authorizes them
      eq(w.store.line(same.local)?.meta?.vikunjaId, same.remote);
      eq(w.remote.row(same.remote)?.markerGuid, same.local);
      const parkedL = w.store.tasks(w.pair).filter((l) => l.reserved.includes("unmatched")).length;
      const parkedR = w.remote.tasks(1).filter((x) => x.reserved.includes("unmatched")).length;
      eq(parkedL, 3);
      eq(parkedR, 3);
      eq(w.store.tasks(w.pair).filter((l) => l.meta).length, 3); // Same, OnlyL, OnlyR
      w.pair.active = true;
      const a = await settle(w);
      eq(a.parked.local, 3);
      eq(a.parked.remote, 3);
    });

    it("without the confirmed plan the same apply stops at the breaker", async () => {
      const w = await world({ pair: { active: false } });
      fixture(w);
      reset(w);
      const r = await run(w, { allowInitialMatch: true });
      eq(r.halted, "breaker");
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("a plan that changed after confirmation returns plan-changed with the new plan", async () => {
      const w = await world({ pair: { active: false } });
      fixture(w);
      const dry = await run(w, { mode: "dry", allowInitialMatch: true });
      w.store.seed(w.target, task({ title: "Late" }));
      reset(w);
      const r = await run(w, { allowInitialMatch: true, confirmedPlan: dry.plan });
      eq(r.halted, "plan-changed");
      assert.ok(r.plan && r.plan.length === (dry.plan?.length ?? 0) + 1);
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("bj6.108: a park fault after the marker write; the next run links and unparks", async () => {
      const w = await world();
      const t = task({ title: "Same", due: "2026-03-01" });
      const l = w.store.seed(w.target, t, { reserved: ["unmatched"] });
      const id = w.remote.seed(1, t);
      w.store.fault({ op: "park", error: "server" });
      let r = await run(w);
      eq(r.halted, "error");
      eq(w.remote.row(id)?.markerGuid, l); // the marker is written, the unpark failed
      w.store.fault(null);
      r = await run(w);
      eq(r.halted, undefined);
      deep({ linked: r.counts.linked, skipped: r.counts.skipped }, { linked: 1, skipped: 0 });
      deep(w.store.line(l)?.reserved, []);
      eq(w.store.line(l)?.meta?.vikunjaId, id);
      await settle(w);
    });

    it("bj6.123: an unpark fault after the marker write, twice; the line, changed meanwhile, links by the marker: no second task", async () => {
      const w = await world();
      const t = task({ title: "Same", due: "2026-03-01" });
      const l = w.store.seed(w.target, t);
      const id = w.remote.seed(1, t, { reserved: ["unmatched"] });
      w.remote.fault({ op: "park", error: "server", to: 2 });
      eq((await run(w)).halted, "error");
      eq(w.remote.row(id)?.markerGuid, l); // the marker is written, the unpark failed
      w.store.edit(l, { title: "Changed" }); // the title and due key no longer finds the parked task
      const second = await run(w);
      eq(w.remote.tasks(1).length, 1, "no second task");
      eq(second.halted, "error"); // the unpark fails again
      w.remote.fault(null);
      const r = await run(w);
      eq(r.halted, undefined);
      eq(r.counts.created, 0);
      eq(w.remote.tasks(1).length, 1);
      deep(w.remote.row(id)?.reserved, []);
      eq(w.store.line(l)?.meta?.vikunjaId, id);
      await settle(w);
    });

    it("bj6.108: a second new remote with the same title and due cannot pair the line its marker partner takes", async () => {
      const w = await world();
      const t = task({ title: "Same", due: "2026-03-01" });
      const l = w.store.seed(w.target, t, { reserved: ["unmatched"] });
      const id = w.remote.seed(1, t, { markerGuid: l });
      const other = w.remote.seed(1, t);
      const r = await run(w);
      eq(r.halted, undefined);
      deep({ linked: r.counts.linked, created: r.counts.created }, { linked: 1, created: 1 });
      eq(w.store.line(l)?.meta?.vikunjaId, id);
      deep(w.store.line(l)?.reserved, []);
      assert.notEqual(w.remote.row(other)?.markerGuid, l);
      await settle(w);
    });
  });

  // ------------------------------------------------------------------ 14
  it("Breaker: two syncs share deps; one pair loses 60 of 200 links and halts with zero deletions; the other completes; confirmBreaker proceeds", async () => {
    /** @type {Pair} */
    const pairB = { id: "p2", collectionGuid: "C2", projectId: 2, deleteMode: "flag", prefer: "none", active: true };
    const w = await world({ others: [pairB] });
    await w.store.ensureRecords(pairB, { activate: true });
    await w.store.setServer(pairB, w.config.baseUrl);
    const tb = w.store.addRecord("C2");
    const a = [];
    for (let i = 0; i < 200; i++) a.push(link(w, { title: `a${i}` }));
    const b = [];
    for (let i = 0; i < 10; i++) b.push(link(w, { title: `b${i}` }, { pair: pairB, record: tb }));
    await run(w);
    await run(w, {}, pairB);
    for (const x of a.slice(0, 60)) w.remote.deleteTask(x.id);
    for (const x of b.slice(0, 2)) w.remote.deleteTask(x.id);
    reset(w);
    const ra = await run(w);
    eq(ra.halted, "breaker");
    eq(ra.breaker?.length, 60);
    eq(w.store.writes, 0);
    eq(w.remote.writes, 0);
    const rb = await run(w, {}, pairB);
    eq(rb.halted, undefined);
    eq(rb.counts.parked, 2);
    const rc = await run(w, { confirmBreaker: true });
    eq(rc.halted, undefined);
    eq(rc.counts.parked, 60);
    eq(w.store.tasks(w.pair).filter((l) => l.reserved.includes("deleted")).length, 60);
    await settle(w);
  });

  // ------------------------------------------------------------------ 15
  it("G3: moved out of scope on either side: parked moved, link removed, nothing deleted", async () => {
    const w = await world();
    const x = link(w, { title: "X" });
    const y = link(w, { title: "Y" });
    const other = w.store.addRecord("C9");
    w.store.moveLine(x.guid, other);
    w.remote.moveTask(y.id, 99);
    const r = await run(w);
    eq(r.halted, undefined);
    deep(w.remote.row(x.id)?.reserved, ["moved"]);
    eq(w.remote.row(x.id)?.markerGuid, null);
    deep(w.store.line(y.guid)?.reserved, ["moved"]);
    eq(w.store.line(y.guid)?.meta, null);
    assert.ok(w.store.line(x.guid) && w.remote.row(y.id)); // nothing deleted
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    eq(w.remote.row(y.id)?.reserved.length, 0); // the task outside the pair is untouched
    await settle(w);
  });

  it("bj6.185: a full run treats a 403 placeholder (projectId 0) after an in-scope locate as moved, not as the remote task", async () => {
    const w = await world();
    const y = link(w, { title: "Y" });
    w.remote.moveTask(y.id, 99);
    const before = JSON.stringify(w.remote.row(y.id));
    // locate says in-scope; get answers the placeholder of a 403 (projectId 0)
    const remote = Object.assign(Object.create(w.remote), {
      locate: async () => "in-scope",
      get: async (/** @type {number} */ id) => ({ ...(await w.remote.get(id)), projectId: 0 }),
    });
    const r = await run(w, {}, w.pair, { ...w.deps, remote });
    eq(r.halted, undefined);
    deep(w.store.line(y.guid)?.reserved, ["moved"]);
    eq(w.store.line(y.guid)?.meta, null);
    eq(JSON.stringify(w.remote.row(y.id)), before, "the placeholder never reaches a write");
    eq(w.store.entries(w.pair, "tombstone").length, 0);
  });

  // ------------------------------------------------------------------ 17
  it("G1, G10: 200 random edits applied through incremental runs and through full runs give identical end states", async () => {
    const mk = async () => {
      const w = await world({ remote: { pageSize: 5 } });
      const ts = [];
      for (let i = 0; i < 30; i++) ts.push(link(w, { title: `T${i}` }));
      await run(w);
      return { w, ts };
    };
    const inc = await mk();
    const full = await mk();
    const rnd = mulberry32(20261211);
    let n = 0;
    for (let batch = 0; batch < 20; batch++) {
      for (let e = 0; e < 10; e++) {
        const op = Math.floor(rnd() * 9);
        const i = Math.floor(rnd() * 30);
        const k = n++;
        for (const { w, ts } of [inc, full]) {
          const x = ts[i];
          if (!x) continue;
          const lineExists = !!w.store.line(x.guid);
          if (op === 0 && lineExists) w.store.edit(x.guid, { title: `l${k}` });
          else if (op === 1 && w.remote.row(x.id)) w.remote.edit(x.id, { title: `r${k}` });
          else if (op === 2 && lineExists) w.store.edit(x.guid, { done: !lt(w, x.guid).done });
          else if (op === 3 && w.remote.row(x.id)) w.remote.edit(x.id, { due: `2026-0${1 + (k % 9)}-01` });
          else if (op === 4) w.store.seed(w.target, task({ title: `N${k}` }));
          else if (op === 5) w.remote.seed(1, task({ title: `M${k}` }));
          else if (op === 6 && lineExists) w.store.edit(x.guid, { labels: [`l${k % 3}`] });
          else if (op === 7 && w.remote.row(x.id)) w.remote.edit(x.id, { description: `d${k}` });
          else if (op === 8 && lineExists && i % 7 === 0) w.store.deleteLine(x.guid);
        }
      }
      eq((await run(inc.w, { kind: "incremental" })).halted, undefined);
      eq((await run(full.w, { kind: "full" })).halted, undefined);
    }
    /** @param {World} w */
    const snap = (w) => ({
      local: w.store.tasks(w.pair).map((l) => ({ t: l.task, r: l.reserved, p: l.meta ? w.remote.row(l.meta.vikunjaId)?.task.title : null })).sort((a, b) => (a.t.title < b.t.title ? -1 : 1)),
      remote: w.remote.tasks(1).map((r) => ({ t: { ...r.task, parent: null }, r: r.reserved, m: r.markerGuid !== null })).sort((a, b) => (a.t.title < b.t.title ? -1 : 1)),
    });
    deep(snap(inc.w), snap(full.w));
    assert.ok(snap(full.w).local.length > 30);
    // the runs did sync: every line is linked or parked, and no Vikunja task is left without its partner
    for (const { w } of [inc, full]) {
      assert.ok(w.store.tasks(w.pair).every((l) => l.meta || l.reserved.length));
      assert.ok(w.remote.tasks(1).every((r) => r.markerGuid || r.reserved.length));
    }
  });

  // ------------------------------------------------------------------ 18-20
  it("G1: echo: after a writing run, the next incremental run writes nothing", async () => {
    const w = await world({ remote: { pageSize: 5 } });
    const t = [];
    for (let i = 0; i < 12; i++) t.push(link(w, { title: `T${i}` }));
    await run(w);
    w.store.edit(t[0]?.guid ?? "", { title: "changed" });
    eq((await run(w, { kind: "incremental" })).counts.updated, 1);
    reset(w);
    const r = await run(w, { kind: "incremental" });
    eq(r.counts.updated + r.counts.created + r.counts.linked + r.counts.parked, 0);
    eq(w.store.writes + w.remote.writes, 0);
  });

  describe("G1: watermark", () => {
    it("is the largest listed updated, unchanged after a failed run", async () => {
      const w = await world();
      const t = link(w, { title: "A" });
      link(w, { title: "B" });
      const r = await run(w);
      const max = w.remote.tasks(1).map((x) => x.updated).reduce((a, b) => Math.max(a, b));
      eq(r.watermark, new Date(max * 1000).toISOString().replace(".000Z", "Z"));
      eq(w.deps.cache.watermark, r.watermark);
      w.store.edit(t.guid, { title: "A2" });
      w.remote.fault({ op: "update", from: 1, error: "network" });
      const failed = await run(w, { kind: "incremental" });
      eq(failed.halted, "error");
      eq(failed.watermark, undefined);
      eq(w.deps.cache.watermark, r.watermark);
    });

    for (const composite of [true, false]) {
      it(`never passes a tie (composite filter ${composite ? "available" : "unavailable"}); no task of the tie second is missed`, async () => {
        const w = await world({ remote: { pageSize: 3, tick: 0, composite } });
        const t = [];
        for (let i = 0; i < 7; i++) t.push(link(w, { title: `T${i}` })); // all seven share one second
        await run(w);
        w.remote.edit(t[5]?.id ?? 0, { title: "late in the tie second" });
        const r = await run(w, { kind: "incremental" });
        eq(r.halted, undefined);
        eq(lt(w, t[5]?.guid ?? "").title, "late in the tie second");
        w.remote.edit(t[2]?.id ?? 0, { title: "again" });
        await run(w, { kind: "incremental" });
        eq(lt(w, t[2]?.guid ?? "").title, "again");
        await settle(w);
      });
    }
  });

  it("G2, G3: a Thymer deletion on a multi-page pair is noticed by an incremental run through cache.knownLinks", async () => {
    const w = await world({ remote: { pageSize: 5 } });
    const t = [];
    for (let i = 0; i < 12; i++) t.push(link(w, { title: `T${i}` }));
    await run(w);
    w.store.deleteLine(t[3]?.guid ?? "");
    w.remote.resetCounters();
    const r = await run(w, { kind: "incremental" });
    eq(r.halted, undefined);
    deep(w.remote.row(t[3]?.id ?? 0)?.reserved, ["deleted"]);
    eq(w.remote.calls.filter((c) => c === "list").length, 1); // no full listing
    eq(w.store.entries(w.pair, "tombstone").length, 1);
  });

  it("bj6.147: an incremental run drops a knownLinks entry whose task moved away, so the next run does not read it again", async () => {
    const w = await world({ remote: { pageSize: 5 } });
    const t = [];
    for (let i = 0; i < 12; i++) t.push(link(w, { title: `T${i}` }));
    await run(w);
    const x = /** @type {{ guid: string, id: number }} */ (t[3]);
    w.remote.moveTask(x.id, 99);
    w.store.deleteLine(x.guid);
    eq((await run(w, { kind: "incremental" })).halted, undefined);
    eq(w.deps.cache.knownLinks.has(x.guid), false);
    w.remote.resetCounters();
    await run(w, { kind: "incremental" });
    eq(w.remote.calls.filter((c) => c === "get").length, 0);
  });

  for (const mode of /** @type {const} */ (["flag", "delete"])) {
    it(`bj6.148: a line that lost its task status counts as deleted: tombstone, then ${mode === "flag" ? "park" : "delete"} (${mode})`, async () => {
      const w = await world({ pair: { deleteMode: mode } });
      const a = link(w, { title: "A" });
      await run(w);
      w.store.loseStatus(a.guid); // store.locate still answers in-scope
      const r = await run(w);
      eq(r.halted, undefined);
      eq(w.store.entries(w.pair, "tombstone").length, 1);
      if (mode === "flag") deep(w.remote.row(a.id)?.reserved, ["deleted"]);
      else eq(w.remote.row(a.id), undefined);
    });
  }

  describe("bj6.32: an orphan younger than the grace time whose line this device never saw is left alone", () => {
    const NOW_S = 1_800_000_000; // the world's clock, in seconds
    for (const mode of /** @type {const} */ (["flag", "delete"])) {
      /** @param {number} ageS */
      const unseen = async (ageS) => {
        const w = await world({ pair: { deleteMode: mode }, remote: { clock: NOW_S - ageS } });
        const id = w.remote.seed(1, task({ title: "X" }), { markerGuid: "unseen-line" });
        reset(w);
        const r = await run(w);
        eq(r.halted, undefined);
        return { w, id, r };
      };

      it(`unseen and young: no write, no tombstone, no locate (${mode})`, async () => {
        const { w, id, r } = await unseen(60);
        eq(w.remote.writes, 0);
        deep(w.remote.row(id)?.reserved, []);
        eq(w.store.entries(w.pair, "tombstone").length, 0);
        eq(r.counts.deleted + r.counts.parked, 0);
        assert.ok(!w.store.calls.includes("locate"), "the skip comes before store.locate");
      });

      it(`unseen and one second under the grace time: skipped (${mode})`, async () => {
        const { w, id } = await unseen(ORPHAN_GRACE_MS / 1000 - 1);
        deep(w.remote.row(id)?.reserved, []);
        eq(w.remote.writes, 0);
      });

      /** Delete mode deletes only once this load has found the line missing for the grace time (thymer-todo-9xv). @param {World} w */
      const graced = async (w) => {
        if (mode !== "delete") return;
        w.box.t += ORPHAN_GRACE_MS;
        eq((await run(w)).halted, undefined);
      };

      it(`unseen and exactly the grace time old: handled as an orphan (${mode})`, async () => {
        const { w, id } = await unseen(ORPHAN_GRACE_MS / 1000);
        await graced(w);
        if (mode === "delete") eq(w.remote.row(id), undefined);
        else deep(w.remote.row(id)?.reserved, ["deleted"]);
      });

      it(`unseen and old: handled as an orphan (${mode})`, async () => {
        const { w, id } = await unseen(3600);
        await graced(w);
        if (mode === "delete") eq(w.remote.row(id), undefined);
        else deep(w.remote.row(id)?.reserved, ["deleted"]);
        eq(w.store.entries(w.pair, "tombstone").length, 1);
      });

      it(`seen and young: handled as an orphan (${mode})`, async () => {
        const w = await world({ pair: { deleteMode: mode }, remote: { clock: NOW_S - 60 } });
        const x = link(w, { title: "X" });
        await run(w);
        w.store.deleteLine(x.guid);
        const r = await run(w);
        eq(r.halted, undefined);
        if (mode === "delete") eq(w.remote.row(x.id), undefined);
        else deep(w.remote.row(x.id)?.reserved, ["deleted"]);
        eq(w.store.entries(w.pair, "tombstone").length, 1);
      });
    }
  });

  it("9xv: delete mode deletes an old orphan this load never linked only after finding its line missing for the grace time; flag mode parks at once", async () => {
    for (const mode of /** @type {const} */ (["delete", "flag"])) {
      const w = await world({ pair: { deleteMode: mode }, remote: { clock: 1_800_000_000 - 3600 } });
      const id = w.remote.seed(1, task({ title: "X" }), { markerGuid: "late-line" }); // its line may not have reached this device yet
      const r1 = await run(w);
      if (mode === "flag") {
        deep([r1.counts.parked, w.remote.row(id)?.reserved], [1, ["deleted"]]);
        continue;
      }
      deep([r1.counts.deleted, r1.counts.skipped, !!w.remote.row(id), w.store.entries(w.pair, "tombstone").length], [0, 1, true, 0]);
      w.box.t += ORPHAN_GRACE_MS - 1;
      eq((await run(w)).counts.deleted, 0, "one millisecond short of the grace time");
      w.box.t += 1;
      eq((await run(w)).counts.deleted, 1);
      eq(w.remote.row(id), undefined);
    }
  });

  it("bj6.28: a parent cycle is counted, not an error; the run completes and the watermark moves", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    const b = link(w, { title: "B" });
    await run(w);
    w.store.reparent(a.guid, b.guid);
    w.store.reparent(b.guid, a.guid);
    const r = await run(w);
    deep(r.errors, []);
    eq(r.halted, undefined);
    eq(r.cycles, 2); // both lines of the cycle
    assert.ok(r.watermark, "the watermark moved");
    eq(w.remote.writes, 0); // the cycle's tasks sync without the parent link
  });

  // bj6.48: the merge joins Thymer's parent edit of A with Vikunja's parent edit of B; neither side holds a cycle
  // before the run, so the check runs on the merged parents (a resolved conflict too: bj6.202). Known limit: a cycle
  // through a task an incremental run neither lists nor holds a link for stays undetected.
  for (const kind of /** @type {const} */ (["full", "incremental"])) {
    it(`bj6.48: a parent cycle formed by the merge is counted and written to neither side (${kind})`, async () => {
      const w = await world({ remote: { pageSize: 2 } });
      const a = link(w, { title: "A" });
      const b = link(w, { title: "B" });
      for (let i = 0; i < 4; i++) link(w, { title: `F${i}` }); // more than one page: incremental runs list with `since`
      await run(w);
      w.store.reparent(a.guid, b.guid); // Thymer: A under B
      w.remote.edit(b.id, { parent: a.id }); // Vikunja: B under A
      const r = await run(w, { kind });
      eq(r.halted, undefined);
      eq(rt(w, a.id).parent, null, "Vikunja: A not moved under B");
      eq(w.store.line(b.guid)?.parentGuid, null, "Thymer: B not moved under A");
      eq(r.cycles, 2);
    });
  }

  describe("bj6.34: boundary of the data-loss guards", () => {
    /** Ten linked tasks (so the limit is BREAKER(10) = 3), then `gone` of them are deleted in Vikunja. @param {number} gone */
    async function afterDeletions(gone) {
      const w = await world();
      const rows = [];
      for (let i = 0; i < 10; i++) rows.push(link(w, { title: `t${i}` }));
      await run(w);
      for (const x of rows.slice(0, gone)) w.remote.deleteTask(x.id);
      reset(w);
      return { w, r: await run(w) };
    }
    const N = BREAKER(10);

    it("Breaker: exactly N risky writes run", async () => {
      eq(N, 3);
      const { w, r } = await afterDeletions(N);
      eq(r.halted, undefined);
      eq(r.breaker, undefined);
      assert.ok(w.store.writes > 0, "the writes ran");
    });

    it("Breaker: N + 1 risky writes halt with no write", async () => {
      const { w, r } = await afterDeletions(N + 1);
      eq(r.halted, "breaker");
      eq(r.breaker?.length, N + 1);
      deep(r.breaker?.map((x) => x.title), ["t0", "t1", "t2", "t3"]); // bj6.46: the prompt names tasks, not GUIDs
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("a run with an error moves neither the cache nor the watermark", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      const b = link(w, { title: "B" });
      await run(w);
      const links = new Map(w.deps.cache.knownLinks);
      const watermark = w.deps.cache.watermark;
      assert.ok(watermark);
      w.remote.edit(a.id, { title: "A2" }); // a later `updated`: a run without the gate would move the watermark
      w.remote.seed(1, task({ title: "New" })); // and a task a run without the gate would add to knownLinks
      w.store.edit(b.guid, { title: "B2" });
      w.remote.fault({ op: "update", from: 1, error: "network" });
      const r = await run(w);
      eq(r.halted, "error");
      eq(w.deps.cache.watermark, watermark);
      deep(w.deps.cache.knownLinks, links);
    });
  });

  describe("bj6.38: an incremental write to an assumed pair reads the real task first", () => {
    /** Five tasks on three pages; task 0 has a Vikunja parent in another project, unknown to Thymer. */
    async function setup() {
      const w = await world({ remote: { pageSize: 2 } });
      const t = [];
      for (let i = 0; i < 5; i++) t.push(link(w, { title: `T${i}` }));
      const x = t[0] ?? { guid: "", id: 0 };
      const parent = w.remote.seed(99, task({ title: "P" }));
      w.remote.edit(x.id, { parent });
      w.remote.edit(t[4]?.id ?? 0, { title: "T4" }); // a later bump: the watermark is above task 0, so an incremental run does not list it
      await run(w); // full: the foreign parent maps to nothing, the base keeps parent null, the watermark moves past it
      return { w, x, parent };
    }

    it("the edit goes through in one incremental run (no stale), one extra GET", async () => {
      const { w, x, parent } = await setup();
      w.store.edit(x.guid, { title: "edited" });
      w.remote.resetCounters();
      const r = await run(w, { kind: "incremental" });
      eq(r.halted, undefined);
      eq(r.counts.stale, 0);
      eq(r.counts.updated, 1);
      eq(rt(w, x.id).title, "edited");
      eq(rt(w, x.id).parent, parent);
      eq(w.remote.calls.filter((c) => c === "get").length, 1);
    });

    it("bj6.295: the task is gone when read: the line is lost in that run, no halt", async () => {
      const { w, x } = await setup();
      w.store.edit(x.guid, { title: "edited" });
      w.remote.deleteTask(x.id);
      const r = await run(w, { kind: "incremental" });
      eq(r.halted, undefined);
      eq(r.counts.parked, 1);
      deep(w.store.line(x.guid)?.reserved, ["deleted"]);
      deep(w.store.entries(w.pair, "tombstone").map((e) => e.entry.guid), [x.guid]);
    });

    it("bj6.295: an incremental dry run makes one GET per edited unlisted line", async () => {
      const { w, x } = await setup();
      w.store.edit(x.guid, { title: "edited" });
      w.remote.resetCounters();
      await run(w, { kind: "incremental", mode: "dry" });
      eq(w.remote.calls.filter((c) => c === "get").length, 1);
    });
  });

  // ------------------------------------------------------------------ 21-22
  it("G2: offline: the run halts; finished tasks keep their links; the next run completes", async () => {
    const w = await world();
    const t = [];
    for (let i = 0; i < 6; i++) t.push(link(w, { title: `T${i}` }));
    for (const x of t) w.store.edit(x.guid, { title: `${lt(w, x.guid).title}!` });
    w.remote.fault({ op: "write", from: 3, error: "network" });
    let r = await run(w);
    eq(r.halted, "error");
    eq(r.errors[0]?.class, "network");
    eq(w.remote.writes, 2);
    eq(w.store.line(t[0]?.guid ?? "")?.meta?.base.title, "T0!"); // finished tasks have their base
    eq(w.store.line(t[2]?.guid ?? "")?.meta?.base.title, "T2");
    w.remote.fault(null);
    r = await run(w);
    eq(r.halted, undefined);
    for (const x of t) eq(rt(w, x.id).title, lt(w, x.guid).title);
    await settle(w);
  });

  it("G2: lost create response: the next run adopts; no duplicate", async () => {
    const w = await world();
    w.store.seed(w.target, task({ title: "X" }));
    w.remote.fault({ op: "create", from: 1, error: "lost-response" });
    let r = await run(w);
    eq(r.halted, "error");
    w.remote.fault(null);
    r = await run(w);
    eq(r.counts.adopted, 1);
    eq(w.remote.tasks(1).length, 1);
    await settle(w);

    const v = await world();
    v.remote.seed(1, task({ title: "Y" }));
    v.store.fault({ op: "create", from: 1, error: "lost-response" });
    eq((await run(v)).halted, "error");
    v.store.fault(null);
    r = await run(v);
    eq(r.halted, undefined);
    eq(v.store.tasks(v.pair).length, 1);
    eq(v.remote.tasks(1).length, 1);
    await settle(v);
  });

  // ------------------------------------------------------------------ 23-24
  it("G4: stale write: an edit on each side between plan and write gives stale; nothing is overwritten", async () => {
    const w = await world();
    const x = link(w, { title: "X" });
    w.store.edit(x.guid, { title: "L" });
    let gate = w.remote.barrier("update");
    let p = run(w);
    await gate.reached(1);
    w.remote.edit(x.id, { title: "V" });
    gate.resolve();
    let r = await p;
    eq(r.counts.stale, 1);
    eq(r.halted, undefined, "only Activate halts on a skipped write (bj6.273)");
    eq(rt(w, x.id).title, "V");
    eq(lt(w, x.guid).title, "L");
    eq((await run(w)).counts.conflicts, 1); // the next run sees both edits
    eq(w.store.entries(w.pair, "conflict").length, 1);

    // the Thymer side, on a multi-page pair read incrementally: the Vikunja change that
    // could not be applied must be listed again, so the watermark stays where it was
    const v = await world({ remote: { pageSize: 3 } });
    const y = link(v, { title: "Y" });
    for (let i = 0; i < 9; i++) link(v, { title: `Other${i}` });
    await run(v);
    v.remote.edit(y.id, { title: "R" });
    gate = v.store.barrier("update");
    p = run(v, { kind: "incremental" });
    await gate.reached(1);
    v.store.edit(y.guid, { title: "L2" });
    gate.resolve();
    r = await p;
    eq(r.counts.stale, 1);
    eq(r.watermark, undefined);
    eq(lt(v, y.guid).title, "L2");
    eq(rt(v, y.id).title, "R");
    eq((await run(v, { kind: "incremental" })).counts.conflicts, 1);
  });

  it("G3: parking removes the link; removing the tag un-parks; nothing is parked again", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    const v = link(w, { title: "V" });
    await run(w);
    w.store.deleteLine(s.guid);
    w.remote.deleteTask(v.id);
    await run(w);
    eq(w.remote.row(s.id)?.markerGuid, null);
    eq(w.store.line(v.guid)?.meta, null);
    const again = await run(w);
    eq(again.counts.parked, 0);
    eq(w.store.entries(w.pair, "tombstone").length, 2);
    w.remote.setReserved(s.id, []);
    w.store.setReserved(v.guid, []);
    const r = await run(w);
    eq(r.halted, undefined);
    eq(r.counts.created, 2); // each un-parked task joins as new and gets a partner
    eq(w.store.entries(w.pair, "tombstone").length, 2); // nothing parked or deleted again
    eq(w.remote.row(s.id)?.reserved.length, 0);
    assert.ok(w.remote.row(s.id)?.markerGuid);
    await settle(w);
    assertMirrored(w);
  });

  // ------------------------------------------------------------------ 25
  it("G3: rfs: a restored child of a task deleted in delete mode goes back under its parent", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const p = link(w, { title: "P" });
    const c = link(w, { title: "C" }, { parentGuid: p.guid, parentId: p.id });
    await run(w);
    w.remote.deleteTask(c.id);
    await run(w);
    eq(w.store.line(c.guid), undefined);
    w.store.tick(w.pair, "tombstone", true);
    eq((await run(w)).counts.restored, 1);
    const back = w.store.tasks(w.pair).find((l) => l.task.title === "C");
    eq(back?.parentGuid, p.guid);
    eq(rt(w, /** @type {number} */ (back?.meta?.vikunjaId)).parent, p.id);
    await settle(w);
  });

  it("G3: n4g: delete mode, a deleted middle task leaves its child under the grandparent with no conflict", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const p = link(w, { title: "P" });
    const m = link(w, { title: "M" }, { parentGuid: p.guid, parentId: p.id });
    const g = link(w, { title: "G" }, { parentGuid: m.guid, parentId: m.id });
    await run(w);
    w.remote.deleteTask(m.id);
    w.remote.edit(g.id, { parent: null }); // Vikunja drops the relation with the task
    await run(w);
    eq(w.store.line(g.guid)?.parentGuid, p.guid); // Thymer moves the child up
    eq((await run(w)).counts.conflicts, 0);
    eq(rt(w, g.id).parent, p.id);
    await settle(w);
  });

  it("G3: n19: delete mode, an edit between the listing and the delete keeps the item and its edit", async () => {
    for (const side of /** @type {const} */ (["thymer", "vikunja"])) {
      const w = await world({ pair: { deleteMode: "delete" } });
      const a = link(w, { title: "X" });
      await run(w); // a warm cache: the next run knows the line it finds gone
      if (side === "thymer") w.remote.deleteTask(a.id);
      else w.store.deleteLine(a.guid);
      const gate = (side === "thymer" ? w.store : w.remote).barrier("remove");
      const p = run(w);
      await gate.reached(1);
      if (side === "thymer") w.store.edit(a.guid, { title: "EDITED" });
      else w.remote.edit(a.id, { title: "EDITED" });
      gate.resolve();
      const r = await p;
      eq(r.counts.stale, 1, side);
      eq(r.counts.deleted, 0, side);
      assert.ok(side === "thymer" ? w.store.line(a.guid) : w.remote.row(a.id), `${side}: the item is kept`);
      eq(w.store.entries(w.pair, "tombstone").length, 0, side);
      eq((await run(w)).counts.deleted, 1, side); // at once: a stale removal keeps the link (thymer-todo-b09)
      deep(w.store.entries(w.pair, "tombstone").map((t) => t.entry.survivor.title), ["EDITED"], side);
    }
  });

  it("G3: tombstones: a restore whose survivor gained a new link only resolves", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    await run(w);
    w.store.deleteLine(s.guid);
    await run(w);
    w.remote.setReserved(s.id, []); // the user un-parks the survivor by hand
    await run(w); // it joins as new: a line is made and linked
    eq(w.store.entries(w.pair, "tombstone").length, 1);
    const lines = w.store.tasks(w.pair).length;
    w.store.tick(w.pair, "tombstone", true);
    const r = await run(w);
    eq(r.counts.restored, 0);
    eq(w.store.tasks(w.pair).length, lines);
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    await settle(w);
  });

  it("G3: tombstones: a restored line returns to its original record, or to a record of its own when that is gone", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const r2 = w.store.addRecord("C1");
    const a = link(w, { title: "A" }, { record: r2 });
    const b = link(w, { title: "B" }, { record: r2 });
    await run(w);
    w.store.deleteLine(a.guid);
    w.store.deleteLine(b.guid);
    await run(w);
    w.store.deleteRecord(r2);
    const tombs = w.store.entries(w.pair, "tombstone");
    eq(tombs.length, 2);
    w.store.tick(w.pair, "tombstone", true, (e) => e.survivor.title === "A");
    await run(w);
    assert.ok(![r2, w.target].includes(/** @type {string} */ (w.store.tasks(w.pair).find((l) => l.task.title === "A")?.recordGuid))); // original record gone
    // a restore into an original record that still exists
    const w2 = await world({ pair: { deleteMode: "delete" } });
    const rec = w2.store.addRecord("C1");
    const c = link(w2, { title: "C" }, { record: rec });
    await run(w2);
    w2.store.deleteLine(c.guid);
    await run(w2);
    w2.store.tick(w2.pair, "tombstone", true);
    await run(w2);
    eq(w2.store.tasks(w2.pair).find((l) => l.task.title === "C")?.recordGuid, rec);
    await settle(w2);
  });

  it("bj6.49: tombstones: a restore whose survivor moved to another project creates a fresh task in the pair's project", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    await run(w);
    w.store.deleteLine(s.guid);
    await run(w); // the survivor is parked deleted in Vikunja
    w.remote.moveTask(s.id, 99);
    w.store.tick(w.pair, "tombstone", true);
    const r = await run(w);
    eq(r.counts.restored, 1);
    eq(w.remote.tasks(99).length, 1);
    eq(w.remote.row(s.id)?.markerGuid, null, "the moved survivor is untouched");
    deep(w.remote.row(s.id)?.reserved, ["deleted"]);
    const restored = w.store.tasks(w.pair);
    eq(restored.length, 1);
    const id = /** @type {number} */ (restored[0]?.meta?.vikunjaId);
    assert.notEqual(id, s.id);
    eq(w.remote.row(id)?.projectId, w.pair.projectId);
    eq(w.remote.row(id)?.markerGuid, restored[0]?.guid);
  });

  it("bj6.140: a create from Vikunja that stops before the line's done status is set does not reopen the task", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "D", done: true }));
    w.remote.fault({ op: "update", error: "server" }); // the marker write fails after the line exists
    eq((await run(w)).halted, "error");
    w.remote.fault(null);
    const guid = /** @type {string} */ (w.store.tasks(w.pair)[0]?.guid);
    w.store.edit(guid, { done: false }); // thymer.js sets the status after the meta: the window closed in between
    const meta = /** @type {import("../src/engine.js").Meta} */ (w.store.line(guid)?.meta);
    await w.store.setMeta(guid, { ...meta, base: { ...meta.base, done: false } }); // create never returned (bj6.187)
    await run(w);
    eq(rt(w, id).done, true, "the Vikunja task stays done");
    eq(lt(w, guid).done, true);
    assertMirrored(w);
    await settle(w);
  });

  it("bj6.141: a restore of a task gone on both sides is idempotent when a write fails", async () => {
    for (const fault of [{ op: "create", error: "store", on: "store" }, { op: "create", error: "server", on: "remote" }]) {
      const w = await world({ pair: { deleteMode: "delete" } });
      const s = link(w, { title: "S" });
      await run(w);
      w.store.deleteLine(s.guid);
      await run(w); // delete mode: the Vikunja task goes too, after its tombstone
      eq(w.remote.tasks(1).length, 0);
      w.store.tick(w.pair, "tombstone", true);
      w[/** @type {"store" | "remote"} */ (fault.on)].fault(fault);
      eq((await run(w)).halted, "error", fault.on);
      w[/** @type {"store" | "remote"} */ (fault.on)].fault(null);
      await run(w);
      eq(w.remote.tasks(1).length, 1, `${fault.on}: one Vikunja task`);
      eq(w.store.tasks(w.pair).length, 1, `${fault.on}: one line`);
      eq(w.store.entries(w.pair, "tombstone").length, 0);
      assertMirrored(w);
      await settle(w);
    }
  });

  it("bj6.186: a restore of a task gone on both sides survives a fault at each write twice in a row: one line, one task", async () => {
    /** @type {Array<{ name: string, pre?: { on: "store" | "remote", f: import("./fakes.js").Fault }, on: "store" | "remote", f: import("./fakes.js").Fault }>} */
    const cases = [
      { name: "create applies, answer lost", on: "store", f: { op: "create", error: "lost-response", to: 2 } },
      { name: "create leaves the line without notes", on: "store", f: { op: "create", error: "partial", to: 2 } },
      { name: "create fails", on: "store", f: { op: "create", error: "store", to: 2 } },
      { name: "tombstone drop fails", on: "store", f: { op: "dropLog", error: "store", to: 2 } },
      { name: "task create applies, answer lost", on: "remote", f: { op: "create", error: "lost-response", to: 2 } },
      { name: "task create fails", on: "remote", f: { op: "create", error: "server", to: 2 } },
      { name: "meta write applies, answer lost", on: "store", f: { op: "setMeta", error: "lost-response", to: 2 } },
      { name: "meta write fails", on: "store", f: { op: "setMeta", error: "store", to: 2 } },
      { name: "the note repair fails", pre: { on: "store", f: { op: "create", error: "partial", to: 1 } }, on: "store", f: { op: "update", error: "store", to: 2 } },
    ];
    for (const c of cases) {
      const w = await world({ pair: { deleteMode: "delete" } });
      const s = link(w, { title: "S", done: true, description: "d1\nd2" });
      await run(w);
      w.store.deleteLine(s.guid);
      await run(w); // delete mode: the Vikunja task goes too, after its tombstone
      eq(w.remote.tasks(1).length, 0);
      w.store.tick(w.pair, "tombstone", true);
      let errors = 0;
      if (c.pre) {
        w[c.pre.on].fault(c.pre.f);
        if ((await run(w)).halted === "error") errors++;
      }
      w[c.on].fault(c.f);
      for (let i = 0; i < 3; i++) if ((await run(w)).halted === "error") errors++;
      w[c.on].fault(null);
      eq((await run(w)).halted, undefined, c.name);
      assert.ok(errors >= 1, `${c.name}: the fault hit`);
      eq(w.store.tasks(w.pair).length, 1, `${c.name}: one line`);
      eq(w.remote.tasks(1).length, 1, `${c.name}: one Vikunja task`);
      eq(w.store.entries(w.pair, "tombstone").length, 0, c.name);
      const [line] = w.store.tasks(w.pair);
      const { priority, ...got } = /** @type {Task} */ (line?.task); // a lost create answer leaves Vikunja's priority on the line
      deep([{ ...got, parent: null }, priority ?? 0], [task({ title: "S", done: true, description: "d1\nd2" }), 0], c.name);
      assertMirrored(w);
      await settle(w);
    }
  });

  it("bj6.107: a retried park or delete logs the tombstone of the same loss once", async () => {
    /** @type {Array<{ name: string, mode: "flag" | "delete", lose: (w: World, s: { guid: string, id: number }) => void, on: "store" | "remote", op: string }>} */
    const cases = [
      { name: "line deleted, park fails", mode: "flag", lose: (w, s) => w.store.deleteLine(s.guid), on: "remote", op: "park" },
      { name: "line deleted, delete fails", mode: "delete", lose: (w, s) => w.store.deleteLine(s.guid), on: "remote", op: "remove" },
      { name: "task deleted, park fails", mode: "flag", lose: (w, s) => w.remote.deleteTask(s.id), on: "store", op: "park" },
      { name: "task deleted, delete fails", mode: "delete", lose: (w, s) => w.remote.deleteTask(s.id), on: "store", op: "remove" },
    ];
    for (const c of cases) {
      const w = await world({ pair: { deleteMode: c.mode } });
      const s = link(w, { title: "S" });
      await run(w);
      c.lose(w, s);
      w[c.on].fault({ op: c.op, error: c.on === "store" ? "store" : "server", to: 2 });
      eq((await run(w)).halted, "error", c.name);
      eq((await run(w)).halted, "error", c.name);
      w[c.on].fault(null);
      eq((await run(w)).halted, undefined, c.name);
      eq(w.store.entries(w.pair, "tombstone").length, 1, `${c.name}: one tombstone`);
      await settle(w);
    }
  });

  it("bj6.198: a duplicate whose park fails is parked on retry; nothing is deleted", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    const copy = w.remote.seed(1, task({ title: "S" }), { markerGuid: s.guid });
    w.remote.fault({ op: "park", error: "server", to: 2 });
    eq((await run(w)).halted, "error");
    eq((await run(w)).halted, "error");
    w.remote.fault(null);
    eq((await run(w)).halted, undefined);
    eq(w.remote.tasks(1).length, 2);
    deep(w.remote.row(copy)?.reserved, ["duplicate"]);
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    await settle(w);
  });

  it("bj6.107, thymer-todo-1i5a: a restore asked before a failed park is retried takes the task: no park, and a new line links it", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    await run(w);
    w.store.deleteLine(s.guid);
    w.remote.fault({ op: "park", error: "server", to: 1 });
    eq((await run(w)).halted, "error");
    w.remote.fault(null);
    w.store.tick(w.pair, "tombstone", true); // the user asks to restore before the park was retried
    eq((await run(w)).halted, undefined);
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    const [l] = w.store.tasks(w.pair);
    deep([w.store.tasks(w.pair).length, l?.meta?.vikunjaId, w.remote.row(s.id)?.reserved, w.remote.row(s.id)?.markerGuid], [1, s.id, [], l?.guid]);
  });

  it("bj6.186: a restore line edited while its notes are repaired keeps its mark and tombstone; the next run finishes it", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const s = link(w, { title: "S", description: "d" });
    await run(w);
    w.store.deleteLine(s.guid);
    await run(w);
    w.store.tick(w.pair, "tombstone", true);
    w.store.fault({ op: "create", error: "partial", to: 1 });
    eq((await run(w)).halted, "error");
    w.store.fault(null);
    const [line] = w.store.tasks(w.pair);
    const gate = w.store.barrier("update");
    const second = run(w);
    await gate.reached(1);
    w.store.edit(/** @type {string} */ (line?.guid), { title: "S2" });
    gate.resolve();
    eq((await second).counts.stale, 1);
    eq(w.remote.tasks(1).length, 0, "no task while the restore waits");
    eq(w.store.entries(w.pair, "tombstone").length, 1);
    eq(w.store.line(/** @type {string} */ (line?.guid))?.meta?.vikunjaId, undefined);
    await run(w);
    eq(w.store.tasks(w.pair).length, 1);
    eq(w.remote.tasks(1).length, 1);
    deep({ ...rt(w, /** @type {number} */ (w.remote.tasks(1)[0]?.id)), parent: null }, task({ title: "S2", description: "d", priority: 0 })); // thymer-todo-hnh
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    assertMirrored(w);
    await settle(w);
  });

  it("bj6.141: a restore from a parked survivor whose marker write fails makes no second line on retry", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    await run(w);
    w.store.deleteLine(s.guid);
    await run(w); // flag mode: the survivor is parked deleted
    w.store.tick(w.pair, "tombstone", true);
    w.remote.fault({ op: "update", error: "server" });
    eq((await run(w)).halted, "error");
    w.remote.fault(null);
    await run(w);
    eq(w.store.tasks(w.pair).length, 1);
    eq(w.remote.tasks(1).length, 1);
    eq(w.store.entries(w.pair, "tombstone").length, 0);
    assertMirrored(w);
    await settle(w);
  });

  it("bj6.187: a Vikunja uncheck made during a create is not overwritten by the next run", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "D", done: true }));
    const gate = w.remote.barrier("update");
    const first = run(w);
    await gate.reached(1);
    w.remote.edit(id, { done: false });
    gate.resolve();
    eq((await first).counts.stale, 0); // the marker write depends on no field (thymer-todo-jdj): the base says done
    await run(w);
    eq(w.remote.row(id)?.task.done, false);
    eq(w.store.tasks(w.pair)[0]?.task.done, false);
    await settle(w);
  });

  it("jdj: a Vikunja edit between listing and the marker write still marks the task", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "V", description: "a" }));
    const gate = w.remote.barrier("update");
    const first = run(w);
    await gate.reached(1);
    w.remote.edit(id, { description: "a2" });
    gate.resolve();
    eq((await first).counts.stale, 0);
    const [line] = w.store.tasks(w.pair);
    eq(w.remote.row(id)?.markerGuid, line?.guid); // marked: another device reads the task as linked, not as new
    await run(w);
    eq(lt(w, /** @type {string} */ (line?.guid)).description, "a2");
    await settle(w);
  });

  it("bj6.188: a restore whose unpark fails is repaired on retry", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    await run(w);
    w.store.deleteLine(s.guid);
    await run(w);
    w.store.tick(w.pair, "tombstone", true);
    w.remote.fault({ op: "park", error: "server" });
    eq((await run(w)).halted, "error");
    w.remote.fault(null);
    await run(w);
    deep(w.remote.row(s.id)?.reserved, []);
    await run(w); // the join adopts the unparked task and writes its marker
    eq(w.store.tasks(w.pair).length, 1);
    await settle(w);
    assertMirrored(w);
  });

  it("bj6.189: a restore whose line unpark fails is repaired on retry", async () => {
    const w = await world();
    const s = link(w, { title: "S" });
    await run(w);
    w.remote.deleteTask(s.id);
    await run(w);
    w.store.tick(w.pair, "tombstone", true);
    w.store.fault({ op: "park", error: "store" });
    eq((await run(w)).halted, "error");
    w.store.fault(null);
    await run(w);
    deep(w.store.line(s.guid)?.reserved, []);
    await settle(w);
    assertMirrored(w);
  });

  it("bj6.192: a task edited before a retried delete gets its own tombstone with the newer survivor", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const s = link(w, { title: "S", description: "v1" });
    await run(w);
    w.store.deleteLine(s.guid);
    w.remote.fault({ op: "remove", error: "server" });
    eq((await run(w)).halted, "error");
    w.remote.fault(null);
    w.remote.edit(s.id, { description: "v2" });
    await run(w);
    eq(w.remote.tasks(1).length, 0);
    const kept = w.store.entries(w.pair, "tombstone").map((t) => t.entry.survivor.description);
    assert.ok(kept.includes("v2"), kept.join("|"));
  });

  it("bj6.193: a restore whose create wrote only some note lines keeps the whole description", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const s = link(w, { title: "S", description: "d1\nd2\nd3" });
    await run(w);
    w.store.deleteLine(s.guid);
    await run(w);
    w.store.tick(w.pair, "tombstone", true);
    w.store.fault({ op: "create", error: "partial", to: 1 });
    eq((await run(w)).halted, "error");
    w.store.fault(null);
    w.store.edit(/** @type {string} */ (w.store.tasks(w.pair)[0]?.guid), { description: "d1" }); // one note line was written
    await run(w);
    eq(w.remote.tasks(1)[0]?.task.description, "d1\nd2\nd3");
  });

  /** A world with more than 500 tombstones after its next run. */
  async function crowded(n = 502) {
    const w = await world({ pair: { deleteMode: "delete" } });
    w.deps.now = () => ++w.box.t;
    const t = [];
    for (let i = 0; i < n; i++) t.push(link(w, { title: `T${i}` }));
    await run(w);
    for (const x of t) w.remote.deleteTask(x.id);
    return w;
  }

  it("bj6.194: the log trim renews the lease between chunks and stops when another instance took it", async () => {
    const w = await crowded(560); // 60 excess rows: two chunks (bj6.290)
    const drop = w.store.dropLog.bind(w.store);
    let drops = 0;
    w.store.dropLog = async (pair, kind, id) => {
      await drop(pair, kind, id);
      drops++;
      w.box.t += 31_000; // slow delete: the renewal is due
      await w.store.setLease(pair, { instance: "other", until: w.box.t + 120_000 });
    };
    const r = await run(w, { confirmBreaker: true });
    eq(r.halted, "lease");
    eq(drops, 1);
  });

  it("bj6.195: the log trim keeps a ticked tombstone", async () => {
    const w = await crowded();
    const read = w.store.readLog.bind(w.store);
    /** @type {string | undefined} */ let oldest;
    w.store.readLog = async (pair, kind) => {
      const rows = await read(pair, kind);
      if (kind !== "tombstone" || rows.length <= 500) return rows;
      oldest ??= [...rows].sort((a, b) => a.entry.at - b.entry.at)[0]?.id;
      return rows.map((row) => (row.id === oldest ? { ...row, picked: true } : row));
    };
    await run(w, { confirmBreaker: true });
    const left = await read(w.pair, "tombstone");
    eq(left.length, 500);
    assert.ok(left.some((row) => row.id === oldest), "the ticked row stays");
  });

  it("G3: tombstones: 520 deletions leave the newest 500", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    w.deps.now = () => ++w.box.t; // distinct tombstone times
    const t = [];
    for (let i = 0; i < 520; i++) t.push(link(w, { title: `T${i}` }));
    await run(w);
    for (const x of t) w.remote.deleteTask(x.id);
    const r = await run(w, { confirmBreaker: true });
    eq(r.halted, undefined);
    const kept = w.store.entries(w.pair, "tombstone");
    eq(kept.length, 500);
    const dropped = new Set(t.slice(0, 20).map((x) => x.id));
    assert.ok(kept.every((k) => !dropped.has(k.entry.vikunjaId)), "the oldest 20 are the ones dropped");
  });

  it("bj6.135, G8: an idle full run does not trim the logs: the trim writes only under the lease", async () => {
    const w = await world();
    link(w, { title: "A" });
    await run(w);
    const sv = task({ title: "S" });
    for (let i = 0; i < 501; i++) await w.store.log(w.pair, "tombstone", { guid: `g${i}`, vikunjaId: 1000 + i, side: "thymer", recordGuid: null, at: i, reason: "deleted", survivor: sv, base: null, mode: "flag" });
    reset(w);
    const r = await run(w);
    eq(r.halted, undefined);
    eq(w.store.writes, 0, `idle run wrote: ${w.store.calls.join(",")}`);
    eq(w.store.entries(w.pair, "tombstone").length, 501);
  });

  it("bj6.181: a planned park says why, so an unmatched task is not mistaken for a duplicate", async () => {
    const w = await world();
    const t = { title: "M", due: "2026-05-01" };
    w.store.seed(w.target, task(t));
    w.store.seed(w.target, task(t));
    w.remote.seed(1, task(t));
    const r = await run(w, { mode: "dry", allowInitialMatch: true });
    const parks = (r.plan ?? []).filter((x) => x.op === "park");
    assert.equal(parks.length, 3);
    assert.ok(parks.every((x) => x.why === "unmatched"));
  });

  it("bj6.181: every planned write names its task by title", async () => {
    const w = await world();
    const gone = link(w, { title: "Gone" });
    const edited = link(w, { title: "E" });
    await run(w);
    w.store.deleteLine(gone.guid);
    await run(w);
    w.store.tick(w.pair, "tombstone", true); // a restore
    w.store.edit(edited.guid, { title: "E2" }); // an update
    w.store.seed(w.target, task({ title: "NewL" })); // a create in Vikunja
    w.remote.seed(1, task({ title: "NewR" })); // a create in Thymer
    w.store.seed(w.target, task({ title: "M", due: "2026-05-01" })); // a link by initial match
    w.remote.seed(1, task({ title: "M", due: "2026-05-01" }));
    const r = await run(w, { mode: "dry", allowInitialMatch: true });
    const plan = r.plan ?? [];
    deep(new Set(plan.map((p) => p.op)), new Set(["restore", "update", "create", "link"]));
    deep(plan.map((p) => p.title).sort(), ["E2", "Gone", "M", "NewL", "NewR"]);
  });

  // ------------------------------------------------------------------ 26
  describe("G4: conflicts", () => {
    /** @param {World} w */
    async function conflicted(w) {
      const a = link(w, { title: "T" });
      w.store.edit(a.guid, { title: "L" });
      w.remote.edit(a.id, { title: "V" });
      await run(w);
      return a;
    }

    it("an edit made before a pick is applied reopens the entry", async () => {
      const w = await world();
      const a = await conflicted(w);
      w.store.tick(w.pair, "conflict", "local");
      w.remote.edit(a.id, { title: "V2" });
      await run(w);
      const c = w.store.entries(w.pair, "conflict");
      eq(c.length, 1);
      eq(c[0]?.entry.remote, "V2");
      eq(c[0]?.picked, null); // the tick is cleared
      eq(rt(w, a.id).title, "V2");
      eq(lt(w, a.guid).title, "L");
    });

    it("a double tick is no pick", async () => {
      const w = await world();
      const a = await conflicted(w);
      w.store.tick(w.pair, "conflict", "both");
      await run(w);
      eq(w.store.entries(w.pair, "conflict").length, 1);
      eq(rt(w, a.id).title, "V");
      eq(lt(w, a.guid).title, "L");
    });

    it("entries converged by hand are removed", async () => {
      const w = await world();
      const a = await conflicted(w);
      eq(w.store.entries(w.pair, "conflict").length, 1);
      w.store.edit(a.guid, { title: "V" });
      await run(w);
      eq(w.store.entries(w.pair, "conflict").length, 0);
      await settle(w);
    });

    it("one entry per task and field", async () => {
      const w = await world();
      const a = link(w, { title: "T", description: "d" });
      w.store.edit(a.guid, { title: "L", description: "dl" });
      w.remote.edit(a.id, { title: "V", description: "dv" });
      await run(w);
      await run(w);
      await run(w, { kind: "incremental" });
      deep(w.store.entries(w.pair, "conflict").map((c) => c.entry.field).sort(), ["description", "title"]);
    });

    for (const [prefer, side] of /** @type {const} */ ([["thymer", "remote"], ["vikunja", "store"]])) {
      it(`bj6.55: a prefer-resolved conflict whose write is stale logs one history entry over the run and its retry (${side} stale)`, async () => {
        const w = await world({ pair: { prefer } });
        const a = link(w, { title: "T" });
        w.store.edit(a.guid, { title: "L" });
        w.remote.edit(a.id, { title: "V" });
        const gate = w[side].barrier("update");
        const p = run(w);
        await gate.reached(1);
        if (side === "remote") w.remote.edit(a.id, { title: "V2" });
        else w.store.edit(a.guid, { title: "L2" });
        gate.resolve();
        eq((await p).counts.stale, 1);
        eq(w.store.entries(w.pair, "history").length, 0); // the loser stays on its side: the early log is dropped (bj6.91)
        eq((await run(w)).counts.stale, 0); // the resolved barrier lets the retry pass
        eq(w.store.entries(w.pair, "history").length, 1);
      });
    }

    for (const prefer of /** @type {const} */ (["vikunja", "thymer"])) {
      it(`bj6.91: a prefer-resolved conflict whose history log fails is logged once by the retry, with the loser's value (prefer ${prefer})`, async () => {
        const w = await world({ pair: { prefer } });
        const a = link(w, { title: "T" });
        w.store.edit(a.guid, { title: "L" });
        w.remote.edit(a.id, { title: "V" });
        w.store.fault({ op: "log", from: 1, to: 1, error: "server" });
        eq((await run(w)).halted, "error");
        w.store.fault(null);
        await run(w);
        deep(w.store.entries(w.pair, "history").map((e) => [e.entry.local, e.entry.remote]), [["L", "V"]]);
        const win = prefer === "thymer" ? "L" : "V";
        eq(lt(w, a.guid).title, win);
        eq(rt(w, a.id).title, win);
      });
    }

    it("bj6.91: prefer thymer, the Thymer write is stale: no Vikunja value is overwritten before it, and the next run logs the one it overwrites once", async () => {
      const w = await world({ pair: { prefer: "thymer" } });
      const a = link(w, { title: "T" });
      w.store.edit(a.guid, { title: "L" });
      w.remote.edit(a.id, { title: "V", description: "dv" }); // a Vikunja-only edit plans a Thymer write
      const gate = w.store.barrier("update");
      const p = run(w);
      await gate.reached(1);
      w.store.edit(a.guid, { due: "2026-03-03" });
      gate.resolve();
      eq((await p).counts.stale, 1);
      eq(rt(w, a.id).title, "V"); // the Thymer write comes first (thymer-todo-8v0f)
      deep(w.store.entries(w.pair, "history"), []);
      eq((await run(w)).counts.stale, 0);
      eq(rt(w, a.id).title, "L");
      deep(w.store.entries(w.pair, "history").map((e) => e.entry.remote), ["V"]);
    });

    it("bj6.91: a Vikunja write that finds the task missing leaves no history entry; the retry logs it once", async () => {
      const w = await world({ pair: { prefer: "thymer" } });
      const a = link(w, { title: "T" });
      w.store.edit(a.guid, { title: "L" });
      w.remote.edit(a.id, { title: "V" });
      w.remote.fault({ op: "update", from: 1, to: 1, error: "missing" });
      await run(w);
      eq(rt(w, a.id).title, "V");
      eq(w.store.entries(w.pair, "history").length, 0);
      w.remote.fault(null);
      await run(w);
      deep(w.store.entries(w.pair, "history").map((e) => [e.entry.local, e.entry.remote]), [["L", "V"]]);
    });

    it("bj6.33: a conflict with no base stays open across full and incremental runs; nothing is written or duplicated", async () => {
      const w = await world({ remote: { pageSize: 1 } }); // more than one page: incremental runs list only changed tasks
      const g = w.store.seed(w.target, task({ title: "A", done: true }));
      const id = w.remote.seed(1, task({ title: "A", done: false }), { markerGuid: g });
      await run(w);
      eq(w.store.entries(w.pair, "conflict").length, 1);
      link(w, { title: "Later" }); // moves the watermark past the conflicted task: incremental runs do not list it
      for (const kind of /** @type {const} */ (["full", "incremental", "incremental"])) {
        reset(w);
        eq((await run(w, { kind })).halted, undefined);
        eq(w.store.writes + w.remote.writes, 0, `${kind}: ${w.store.calls.join(",")} | ${w.remote.calls.join(",")}`);
      }
      eq(rt(w, id).done, false);
      eq(lt(w, g).done, true);
      deep(w.store.entries(w.pair, "conflict").map((c) => [c.entry.field, c.picked]), [["done", null]]);
      eq(w.remote.tasks(1).length, 2);
      eq(w.store.tasks(w.pair).length, 2);
    });

    it("bj6.125: a pick ticked on a description conflict logged raw (trailing blank) is still applied", async () => {
      const w = await world();
      const a = link(w, { title: "T", description: "d" });
      w.store.edit(a.guid, { description: "a\nb" }); // the adapter returns the normalized form
      w.remote.edit(a.id, { description: "c" });
      await run(w);
      const [logged] = w.store.entries(w.pair, "conflict");
      assert.ok(logged);
      // the 0.1.0 shape: the same conflict, stored with the raw local value
      await w.store.dropLog(w.pair, "conflict", [logged.id]);
      await w.store.log(w.pair, "conflict", { ...logged.entry, local: "a \nb" });
      w.store.tick(w.pair, "conflict", "local");
      await run(w);
      eq(rt(w, a.id).description, "a\nb");
      eq(w.store.entries(w.pair, "conflict").length, 0);
    });
  });

  // ------------------------------------------------------------------ 27-28
  describe("Lease", () => {
    it("a claim that loses the re-read does not execute", async () => {
      const w = await world();
      w.store.seed(w.target, task({ title: "X" }));
      w.deps.sleep = async (ms) => {
        w.box.t += ms;
        w.store.pokeLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
      };
      const r = await run(w);
      eq(r.halted, "lease");
      eq(w.remote.writes, 0);
    });

    it("a lost lease stops a running execute loop at once", async () => {
      const w = await world();
      for (let i = 0; i < 5; i++) w.store.seed(w.target, task({ title: `X${i}` }));
      let first = true;
      w.remote.afterWrite = () => {
        if (!first) return;
        first = false;
        w.box.t += 70_000;
        w.store.pokeLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
      };
      const r = await run(w);
      eq(r.halted, "lease");
      eq(w.remote.writes, 1);
      eq((await w.store.lease(w.pair))?.instance, "B"); // not cleared by the loser
    });

    it("bj6.150: a lease lost while a step waits stops the run before its Vikunja request", async () => {
      const w = await world();
      w.store.seed(w.target, task({ title: "X" }));
      const gate = w.remote.barrier("create");
      const done = run(w);
      await gate.reached(1);
      w.box.t += 70_000; // a slow step: the 429 waits and timeouts of one request
      w.store.pokeLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
      gate.resolve();
      const r = await done;
      eq(r.halted, "lease");
      eq(w.remote.writes, 0);
      eq(w.remote.tasks(w.pair.projectId).length, 0);
      eq((await w.store.lease(w.pair))?.instance, "B"); // not cleared by the loser
      eq(w.remote.hooks.before, null); // the hook lives only while the steps run
    });

    it("bj6.150: a slow step renews the lease before its Vikunja request, and the hook is gone after the run", async () => {
      const w = await world();
      w.store.seed(w.target, task({ title: "X" }));
      const gate = w.remote.barrier("create");
      const done = run(w);
      await gate.reached(1);
      w.box.t += 100_000; // past the renew interval, inside LEASE_MS
      gate.resolve();
      const r = await done;
      eq(r.halted, undefined);
      eq(r.counts.created, 1);
      eq(w.store.callCount("setLease"), 3); // claim, the renewal inside the step, release
      eq(w.remote.hooks.before, null);
    });

    it("an expired lease is taken over; a lease more than 4 minutes in the future counts as expired", async () => {
      for (const until of [-1, 300_000]) {
        const w = await world();
        w.store.seed(w.target, task({ title: "X" }));
        w.store.pokeLease(w.pair, { instance: "B", until: w.box.t + until });
        const r = await run(w);
        eq(r.halted, undefined, `until ${until}`);
        eq(r.counts.created, 1);
        eq(await w.store.lease(w.pair), null);
      }
    });
  });

  it("G8: idle runs make zero lease writes; a dry run never writes the lease", async () => {
    const w = await world();
    link(w, { title: "A" });
    const b = link(w, { title: "B" });
    reset(w);
    await run(w);
    eq(w.store.callCount("setLease"), 0);
    w.store.edit(b.guid, { title: "B2" });
    await run(w, { mode: "dry" });
    eq(w.store.callCount("setLease"), 0);
    eq(w.store.writes + w.remote.writes, 0);
    await run(w);
    eq(w.store.callCount("setLease"), 2); // claim and release
  });

  // ------------------------------------------------------------------ 29
  describe("Config, G7: invalid configuration halts with zero requests", () => {
    /** @param {(w: World) => void | Promise<void>} mutate @param {Parameters<typeof world>[0]} [o] */
    async function halts(mutate, o) {
      const w = await world(o);
      link(w, { title: "A" });
      await mutate(w);
      reset(w);
      const r = await run(w);
      eq(r.halted, "config");
      eq(w.remote.requests, 0);
      eq(w.store.writes + w.remote.writes, 0);
    }
    it("repeated IDs", async () => {
      await halts((w) => { w.config.pairs.push({ ...w.pair, id: "p2", projectId: 2 }); });
      await halts((w) => { w.config.pairs.push({ ...w.pair, id: "p2", collectionGuid: "C2" }); });
    });
    it("values out of range", async () => {
      await halts((w) => { w.config.fullMinutes = 5; });
      await halts((w) => { w.config.intervalMinutes = 0; });
      await halts((w) => { w.pair.projectId = 0; });
    });
    it("a changed address", async () => {
      await halts((w) => { w.deps.authBaseUrl = "https://other.example"; });
    });
    it("a plain-HTTP address that is not loopback", async () => {
      await halts((w) => { w.config.baseUrl = "http://v.example"; w.deps.authBaseUrl = "http://v.example"; });
    });
    it("a loopback address over plain HTTP is accepted", async () => {
      for (const host of ["localhost:3456", "127.0.0.1:3456", "127.5.5.5", "[::1]:3456"]) {
        const w = await world({ server: null });
        w.config.baseUrl = `http://${host}`;
        w.deps.authBaseUrl = `http://${host}`;
        w.store.seed(w.target, task({ title: "A" }));
        const r = await run(w);
        eq(r.halted, undefined, host);
        eq(r.counts.created, 1, host);
      }
    });
    it("meta version 3", async () => {
      await halts((w) => {
        const l = w.store.tasks(w.pair)[0];
        if (l?.meta) w.store.pokeMeta(l.guid, { ...l.meta, v: 3 });
      });
    });
    it("bj6.54: configProblem checks a configuration without a pair, for the settings dialog", async () => {
      const w = await world();
      eq(configProblem(w.config, w.config.baseUrl), null);
      eq(configProblem({ ...w.config, intervalMinutes: 0 }, w.config.baseUrl), "intervalMinutes out of range");
      eq(configProblem({ ...w.config, pairs: [{ ...w.pair, projectId: 0 }] }, w.config.baseUrl), "projectId out of range");
      eq(configProblem(w.config, "https://other.example"), "server address differs from the one the token is bound to");
    });
  });

  // ------------------------------------------------------------------ 30
  it("G10: one-page pair: an incremental run lists the project in one request and notices a Vikunja deletion; a full page continues paging", async () => {
    const w = await world({ remote: { pageSize: 10 } });
    const t = [];
    for (let i = 0; i < 4; i++) t.push(link(w, { title: `T${i}` }));
    await run(w);
    eq(w.deps.cache.onePage, true);
    w.remote.deleteTask(t[1]?.id ?? 0);
    w.remote.resetCounters();
    const r = await run(w, { kind: "incremental" });
    eq(r.halted, undefined);
    eq(w.remote.calls.filter((c) => c === "list").length, 1);
    eq(w.remote.requests, 2); // the listing and one read of the missing task (bj6.292)
    deep(w.store.line(t[1]?.guid ?? "")?.reserved, ["deleted"]);
    for (let i = 0; i < 12; i++) link(w, { title: `U${i}` }); // 15 tasks now: the project no longer fits one page
    w.remote.resetCounters();
    await run(w, { kind: "incremental" });
    eq(w.remote.requests, 2); // the listing continues to the second page
  });

  // ------------------------------------------------------------------ 31
  it("G2: a failed label call leaves the base unwritten; the next run retries", async () => {
    const w = await world();
    const x = link(w, { title: "X", labels: ["a"] });
    w.store.edit(x.guid, { title: "N", labels: ["a", "b"] });
    w.remote.fault({ op: "label", from: 1, error: "network" });
    let r = await run(w);
    eq(r.halted, "error");
    eq(rt(w, x.id).title, "N");
    deep(rt(w, x.id).labels, ["a"]);
    eq(w.store.line(x.guid)?.meta?.base.title, "X");
    w.remote.fault(null);
    r = await run(w);
    eq(r.halted, undefined);
    deep(rt(w, x.id).labels, ["a", "b"]);
    eq(w.store.line(x.guid)?.meta?.base.title, "N");
    await settle(w);
  });

  // ------------------------------------------------------------------ 32
  describe("G9: removing an unmatched tag", () => {
    /** @param {World} w @param {number} nLocal @param {number} nRemote */
    async function ambiguous(w, nLocal, nRemote) {
      const l = [];
      const r = [];
      for (let i = 0; i < nLocal; i++) l.push(w.store.seed(w.target, task({ title: "T", due: "2026-03-01" })));
      for (let i = 0; i < nRemote; i++) r.push(w.remote.seed(1, task({ title: "T", due: "2026-03-01" })));
      eq((await run(w, { allowInitialMatch: true, confirmBreaker: true })).halted, undefined);
      w.pair.active = true;
      return { l, r };
    }

    it("links to the one tagged task on the other side", async () => {
      const w = await world({ pair: { active: false } });
      const { l, r } = await ambiguous(w, 2, 1);
      for (const g of l) deep(w.store.line(g)?.reserved, ["unmatched"]);
      w.store.setReserved(l[0] ?? "", []);
      const res = await run(w);
      eq(res.counts.linked, 1);
      eq(w.store.line(l[0] ?? "")?.meta?.vikunjaId, r[0]);
      eq(w.remote.row(r[0] ?? 0)?.reserved.length, 0);
      eq(w.remote.row(r[0] ?? 0)?.markerGuid, l[0]);
      deep(w.store.line(l[1] ?? "")?.reserved, ["unmatched"]); // the other one stays parked
      eq(w.remote.tasks(1).length, 1);
      await settle(w);
    });

    it("creates a partner when several tagged tasks match; no duplicate", async () => {
      const w = await world({ pair: { active: false } });
      const { l, r } = await ambiguous(w, 1, 2);
      w.store.setReserved(l[0] ?? "", []);
      const res = await run(w);
      eq(res.counts.created, 1);
      eq(w.remote.tasks(1).length, 3);
      for (const id of r) deep(w.remote.row(id)?.reserved, ["unmatched"]);
      eq(w.remote.tasks(1).filter((x) => x.markerGuid === l[0]).length, 1);
      await settle(w);
    });

    it("bj6.47: an incremental run drops a task un-parked in Vikunja from the cached tagged tasks; it links to one line only", async () => {
      const w = await world({ remote: { pageSize: 2 } });
      for (let i = 0; i < 4; i++) link(w, { title: `F${i}` }); // more than one page: incremental runs list with `since`
      const key = { title: "T", due: "2026-03-01" };
      const r1 = w.remote.seed(1, task(key), { reserved: ["unmatched"] });
      const l2 = w.store.seed(w.target, task(key), { reserved: ["unmatched"] });
      eq((await run(w)).halted, undefined); // the full run caches R1 as a tagged task
      w.remote.setReserved(r1, []); // the user removes the tag in Vikunja
      const l1 = w.store.seed(w.target, task(key)); // and adds a line with the same title and due date
      eq((await run(w, { kind: "incremental" })).halted, undefined);
      deep((await audit(w.pair, w.deps)).doubleClaims, []);
      eq(w.store.line(l2)?.meta?.vikunjaId, r1); // the tagged line takes the un-parked task
      assert.notEqual(w.store.line(l1)?.meta?.vikunjaId, r1); // the new line gets its own partner
    });
  });

  // ------------------------------------------------------------------ 33-34
  it("G2, G4: a fault between creating a line and its note lines leaves the Vikunja description intact", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "R", description: "D" }));
    w.store.fault({ op: "create", from: 1, error: "partial" });
    let r = await run(w);
    eq(r.halted, "error");
    eq(rt(w, id).description, "D");
    w.store.fault(null);
    r = await run(w);
    eq(r.halted, undefined);
    eq(rt(w, id).description, "D");
    eq(w.store.tasks(w.pair).length, 1);
    eq(w.store.tasks(w.pair)[0]?.task.description, "D");
    await settle(w);
  });

  // ------------------------------------------------------------------ bj6.92
  it("bj6.92: a network fault in the park of a deleted line never leaves the task unlinked: the next run creates no line and finishes the park", async () => {
    const w = await world();
    const x = link(w, { title: "X" });
    const lineGuid = x.guid;
    // The real adapter: one task whose marker is in its description; a label bulk write fails once.
    let failBulk = true;
    const server = fakeServer({ onRequest: (e) => {
      if (!failBulk || !e.path.endsWith("/labels/bulk")) return undefined;
      failBulk = false;
      throw new TypeError("fetch failed");
    } });
    server.seed(1, { title: "X", description: `<p>[thymer:${lineGuid}]</p>` });
    w.box.t += ORPHAN_GRACE_MS; // the server stamps the task at the engine's start time: old enough to be judged
    const fetchImpl = server.fetch;
    const remote = createRemote({ baseUrl: "http://localhost:3456", token: "tok", origin: "https://app.example", fetch: fetchImpl, sleep: async () => {}, random: () => 1 });
    const deps = { ...w.deps, remote };
    const go = () => sync(w.pair, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
    w.store.deleteLine(lineGuid);
    let r = await go();
    eq(r.halted, "error"); // the park's bulk-label request failed
    eq(w.store.entries(w.pair, "tombstone").length, 1);
    const after = (await remote.list(1)).tasks[0];
    assert.ok(after && (after.markerGuid !== null || after.reserved.length > 0), "the task kept neither marker nor reserved label");
    const lines = () => w.store.tasks(w.pair).length;
    eq(lines(), 0);
    r = await go();
    eq(r.counts.created, 0);
    eq(lines(), 0, "the next run created a line for the half-parked task");
    const final = (await remote.list(1)).tasks[0];
    assert.ok(final && (final.markerGuid !== null || final.reserved.length > 0), "the task ended with neither marker nor reserved label");
    // The retry logs the tombstone of the same line again (the engine's own idempotent retry); a new line would have a new guid.
    assert.ok(w.store.entries(w.pair, "tombstone").every((t) => t.entry.guid === lineGuid), "a tombstone for a line other than the deleted one");
    deep(final.reserved, ["deleted"]);
    eq(final.markerGuid, null);
  });

  // ------------------------------------------------------------------ bj6.109
  it("bj6.109: a note with a trailing blank or a whitespace-only line is stable after one round trip: run 2 writes nothing", async () => {
    const w = await world();
    // The fake store returns what it holds; the Thymer adapter normalizes each line it reads, so the seed is normalized.
    const a = w.store.seed(w.target, normalize(task({ title: "A", description: "a \nb" })));
    const x = w.store.seed(w.target, normalize(task({ title: "X", description: "x\n \ny" })));
    const v = miniVikunja();
    const go = () => sync(w.pair, { ...w.deps, remote: v.remote }, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
    let r = await go();
    eq(r.halted, undefined);
    eq(r.counts.created, 2);
    w.store.resetCounters();
    v.server.log.length = 0;
    r = await go();
    eq(r.halted, undefined);
    eq(w.store.writes, 0, `store writes in run 2: ${w.store.calls.join(",")}`);
    eq(v.writes(), 0);
    eq(lt(w, a).description, "a\nb");
    eq(lt(w, x).description, "x\n\ny");
  });

  it("xkj: the history trim keeps the newest HISTORY_KEEP rows across two conflicts records", async () => {
    const w = await world();
    const other = w.store.addRecord("C1", "conflicts", "Conflicts (other device)"); // a later GUID: not the writing record
    const row = (/** @type {number} */ at) => ({ guid: "g", vikunjaId: 1, field: /** @type {const} */ ("title"), local: "a", remote: "b", at });
    for (let i = 0; i < 300; i++) await w.store.log(w.pair, "history", row(10_000 + i)); // the newest rows, in the writing record
    for (let i = 0; i < 300; i++) w.store.logTo(other, "history", row(i));
    const a = link(w, { title: "A" });
    w.store.edit(a.guid, { title: "A2" }); // a run with a write holds the lease, so it trims
    await run(w);
    const ats = w.store.entries(w.pair, "history").map((e) => e.entry.at).sort((x, y) => x - y);
    eq(ats.length, 500);
    eq(ats[0], 100); // the 100 oldest went
    eq(ats.filter((t) => t >= 10_000).length, 300);
  });

  it("7gj: a refused description write logs one conflict, writes the other fields, and waits under any preference", async () => {
    for (const prefer of /** @type {const} */ (["none", "thymer", "vikunja"])) {
      const w = await world({ pair: { prefer } });
      const a = link(w, { title: "A", description: "rich" });
      w.remote.setRich(a.id);
      w.store.edit(a.guid, { title: "A2", description: "rich\nmore" });
      const r = await run(w);
      eq(r.counts.conflicts, 1, prefer);
      deep([rt(w, a.id).title, rt(w, a.id).description], ["A2", "rich"], prefer);
      deep(w.store.entries(w.pair, "conflict").map((e) => [e.entry.field, e.entry.local, e.entry.remote, e.entry.rich]), [["description", "rich\nmore", "rich", true]], prefer);
      eq(w.store.entries(w.pair, "history").length, 0, prefer);
      eq(lt(w, a.guid).description, "rich\nmore", `${prefer}: the Thymer text stays`);
      reset(w);
      const idle = await run(w);
      deep([idle.counts.conflicts, w.store.writes, w.remote.writes], [1, 0, 0], `${prefer}: an idle run writes nothing`);
    }
  });

  it("7gj: Keep Thymer rewrites the refused description; Keep Vikunja writes Vikunja's to Thymer", async () => {
    for (const pick of /** @type {const} */ (["local", "remote"])) {
      const w = await world({ pair: { prefer: "thymer" } });
      const a = link(w, { title: "A", description: "rich" });
      w.remote.setRich(a.id);
      w.store.edit(a.guid, { description: "mine" });
      await run(w);
      w.store.tick(w.pair, "conflict", pick);
      const r = await run(w);
      eq(r.counts.conflicts, 0, pick);
      const want = pick === "local" ? "mine" : "rich";
      deep([rt(w, a.id).description, lt(w, a.guid).description], [want, want], pick);
      eq(w.store.entries(w.pair, "conflict").length, 0, pick);
      await settle(w);
    }
  });

  it("7gj: property: a rich description never changes in Vikunja without a pick, no Thymer edit is lost, and the run after writes nothing", async () => {
    const rand = mulberry32(17);
    const pick = (/** @type {number} */ n) => Math.floor(rand() * n);
    for (let k = 0; k < 40; k++) {
      const w = await world({ pair: { prefer: /** @type {const} */ (["none", "thymer", "vikunja"])[pick(3)] ?? "none" } });
      const ts = Array.from({ length: 1 + pick(4) }, (_, i) => link(w, { title: `T${i}`, description: `d${i}` }));
      const rich = new Set(ts.filter(() => rand() < 0.5).map((t) => t.id));
      for (const id of rich) w.remote.setRich(id);
      /** @type {Map<string, string>} */ const mine = new Map(); // the Thymer edits: Vikunja changes no description here
      for (const t of ts) {
        if (rand() < 0.5) mine.set(t.guid, `d${k}\n${rand()}`);
        const d = mine.get(t.guid);
        if (d !== undefined) w.store.edit(t.guid, { description: d });
        if (rand() < 0.3) w.store.edit(t.guid, { title: `N${k}` });
        if (rand() < 0.2) w.remote.edit(t.id, { title: `V${k}` });
      }
      for (let n = 0; n < 2; n++) eq((await run(w)).halted, undefined);
      for (const t of ts) if (rich.has(t.id)) eq(rt(w, t.id).description, `d${ts.indexOf(t)}`, `case ${k}: rich task ${t.id}`);
      for (const t of ts) eq(lt(w, t.guid).description, mine.get(t.guid) ?? `d${ts.indexOf(t)}`, `case ${k}: the Thymer text of ${t.guid}`);
      reset(w);
      eq((await run(w)).halted, undefined);
      deep([w.store.writes, w.remote.writes], [0, 0], `case ${k}: idle run`);
    }
  });

  it("dr1: a forbidden task write skips that task and halts nothing", async () => {
    for (const op of ["update", "create", "remove"]) {
      const w = await world({ pair: { deleteMode: "delete", prefer: "thymer" } });
      const a = link(w, { title: "A" });
      const b = link(w, { title: "B" });
      await run(w); // this load links the lines: a deleted one goes at once (thymer-todo-9xv)
      if (op === "update") {
        w.store.edit(a.guid, { title: "A2" });
        w.remote.edit(a.id, { title: "A3" }); // prefer thymer: a history row is logged before the refused write
      }
      if (op === "create") w.store.seed(w.target, task({ title: "N" }));
      if (op === "remove") w.store.deleteLine(a.guid);
      w.store.edit(b.guid, { title: "B2" });
      w.remote.fault({ op, error: "forbidden", to: 1 }); // A's write, or N's create: the first of its kind
      const r = await run(w);
      eq(r.halted, undefined, op);
      deep(r.errors, [], op);
      eq(r.counts.skipped, 1, op);
      eq(rt(w, b.id).title, "B2", `${op}: the other task still syncs`);
      eq(r.warnings?.filter((t) => /may only read project 1/.test(t)).length, 1, op);
      eq(w.store.entries(w.pair, "history").length, 0, `${op}: no history row for an unwritten loser`);
      eq(w.store.entries(w.pair, "tombstone").length, 0, `${op}: no tombstone for a task not removed`);
    }
  });

  it("thymer-todo-sj8: a refused marker write still links the line, and Vikunja edits reach it", async () => {
    const w = await world();
    const guid = w.store.seed(w.target, task({ title: "A" }));
    const id = w.remote.seed(1, task({ title: "A" }));
    w.remote.fault({ op: "write", error: "forbidden" }); // a project shared read-only
    eq((await run(w, { allowInitialMatch: true, confirmBreaker: true })).halted, undefined); // Activate
    eq((await run(w)).halted, undefined);
    deep(w.store.tasks(w.pair).map((l) => l.guid), [guid], "no second line");
    w.remote.edit(id, { title: "A2" });
    eq((await run(w)).halted, undefined);
    eq(lt(w, guid).title, "A2");
  });

  it("thymer-todo-gco: a pick whose value a read-only project refuses stays picked until it is written", async () => {
    const w = await world();
    const a = link(w, { title: "T" });
    w.store.edit(a.guid, { title: "Mine" });
    w.remote.edit(a.id, { title: "Theirs" });
    await run(w);
    w.store.tick(w.pair, "conflict", "local");
    w.remote.fault({ op: "write", error: "forbidden" });
    await run(w); // refused now
    deep(w.store.entries(w.pair, "conflict").map((c) => c.picked), ["local"]);
    reset(w);
    await run(w); // refused before: nothing planned
    deep([w.store.writes, w.remote.writes, w.store.entries(w.pair, "conflict").map((c) => c.picked)], [0, 0, ["local"]]);
    w.remote.fault(null); // a new load in a writable project
    w.deps.cache = newCache();
    await run(w);
    deep([rt(w, a.id).title, lt(w, a.guid).title, w.store.entries(w.pair, "conflict").length], ["Mine", "Mine", 0]);
    await settle(w);
  });

  it("thymer-todo-kx9u: an audit reads the pair once: one read, no separate list or roles", async () => {
    const w = await world();
    link(w, { title: "A" });
    /** @type {string[]} */ const asked = [];
    const s = w.store;
    const store = Object.assign(Object.create(s), {
      read: (/** @type {Pair} */ p) => (asked.push("read"), s.read(p)),
      list: (/** @type {Pair} */ p) => (asked.push("list"), s.list(p)),
      roles: (/** @type {Pair} */ p) => (asked.push("roles"), s.roles(p)),
    });
    const a = await audit(w.pair, { ...w.deps, store });
    deep([asked, a.linkedPairs, a.roleConflicts], [["read"], 1, []]);
  });

  it("thymer-todo-x3yt: a run looks conflict rows up by task and field, not by a scan per pair", async () => {
    /** @param {number} n @returns {Promise<number>} the reads of a row's entry in one run over n open conflicts */
    const reads = async (n) => {
      const w = await world();
      for (let i = 0; i < n; i++) {
        const a = link(w, { title: `T${i}` });
        w.store.edit(a.guid, { title: `L${i}` });
        w.remote.edit(a.id, { title: `R${i}` });
      }
      await run(w);
      let count = 0;
      const readLog = w.store.readLog.bind(w.store);
      w.store.readLog = async (/** @type {Pair} */ pair, /** @type {any} */ kind) => (await readLog(pair, kind)).map((row) => {
        const { entry, ...rest } = row;
        return /** @type {typeof row} */ (Object.defineProperty(rest, "entry", { get: () => (count++, entry), enumerable: true }));
      });
      eq((await run(w)).counts.conflicts, n);
      return count;
    };
    const [a, b] = [await reads(200), await reads(400)];
    assert.ok(b / a <= 2.5, `entry reads ${a} -> ${b} (${(b / a).toFixed(2)}x)`);
  });

  it("thymer-todo-18s2: an unchanged task with an open conflict is read once per load, not on every incremental run", async () => {
    const w = await world({ remote: { pageSize: 2 } }); // many pages: an incremental run lists only changed tasks
    const a = link(w, { title: "A" });
    link(w, { title: "B" });
    const c = link(w, { title: "C" });
    w.store.edit(a.guid, { title: "Mine" });
    w.remote.edit(a.id, { title: "Theirs" });
    await run(w); // the conflict opens
    w.remote.edit(c.id, { title: "C2" }); // the watermark passes A
    await run(w, { kind: "incremental" });
    reset(w);
    for (let i = 0; i < 3; i++) eq((await run(w, { kind: "incremental" })).counts.conflicts, 1);
    deep([w.remote.calls.filter((x) => x === "get"), w.store.writes, w.remote.writes], [[], 0, 0]);
    w.remote.edit(a.id, { title: "Theirs2" }); // listed again: the conflict shows the new value
    await run(w, { kind: "incremental" });
    eq(w.store.entries(w.pair, "conflict")[0]?.entry.remote, "Theirs2");
    w.remote.deleteTask(a.id);
    await run(w); // a full run notices the deletion
    deep(w.store.line(a.guid)?.reserved, ["deleted"]);
  });

  it("thymer-todo-cn8: a refused write is not tried again until its task changes", async () => {
    for (const op of ["update", "marker", "remove", "park", "create"]) {
      const w = await world({ pair: { deleteMode: op === "remove" ? "delete" : "flag" } });
      const a = link(w, { title: "A" });
      await run(w); // this load links the line: a deleted one goes at once (thymer-todo-9xv)
      if (op === "update") w.store.edit(a.guid, { title: "A2" });
      if (op === "marker") /** @type {any} */ (w.remote.row(a.id)).markerGuid = null;
      if (op === "remove" || op === "park") w.store.deleteLine(a.guid);
      const c = op === "create" ? w.store.seed(w.target, task({ title: "C" })) : ""; // thymer-todo-djr
      w.remote.fault({ op: "write", error: "forbidden" });
      eq((await run(w)).counts.skipped, 1, op);
      w.box.t += ORPHAN_GRACE_MS; // a refused delete forgets the link: past the wait for a line this load never linked
      reset(w);
      const r = await run(w);
      deep([r.counts.skipped, w.remote.writes, w.store.writes, w.remote.calls.filter((c) => /update|park|remove|create/.test(c))], [1, 0, 0, []], `${op}: no write planned`);
      if (op === "create") w.store.edit(c, { title: "C2" });
      else w.remote.edit(a.id, { due: "2030-01-01" });
      w.box.t += ORPHAN_GRACE_MS;
      reset(w);
      await run(w);
      assert.ok(w.remote.calls.some((c) => /update|park|remove|create/.test(c)), `${op}: a changed task is tried again`);
    }
  });

  it("thymer-todo-7jt6: a create the server rejects as invalid skips its line; later writes land; it is sent again once the line changes", async () => {
    const w = await world();
    const b = link(w, { title: "B" });
    await run(w);
    const c = w.store.seed(w.target, task({ title: "C" }));
    w.store.edit(b.guid, { title: "B2" });
    w.remote.fault({ op: "create", error: "invalid" });
    const r = await run(w);
    deep([r.halted, r.errors, r.counts.skipped, r.warnings?.filter((t) => t.includes('"C"')).length], [undefined, [], 1, 1]);
    eq(rt(w, b.id).title, "B2", "the later update lands");
    reset(w);
    const r2 = await run(w);
    deep([r2.counts.skipped, r2.warnings, w.remote.calls.filter((x) => x === "create")], [1, undefined, []]);
    w.store.edit(c, { title: "C2" });
    reset(w);
    await run(w);
    deep(w.remote.calls.filter((x) => x === "create"), ["create"]);
  });

  it("thymer-todo-7jt6: an update the server rejects as invalid keeps the link; Vikunja's side syncs; it is sent again once the write changes", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    await run(w);
    w.store.edit(a.guid, { title: "A2" });
    w.remote.edit(a.id, { due: "2030-01-01" });
    w.remote.fault({ op: "update", error: "invalid" });
    const r = await run(w);
    deep([r.halted, r.counts.skipped, lt(w, a.guid).due, w.store.line(a.guid)?.meta?.vikunjaId], [undefined, 1, "2030-01-01", a.id]);
    reset(w);
    await run(w);
    deep(w.remote.calls.filter((x) => x === "update"), []);
    w.store.edit(a.guid, { title: "A3" });
    reset(w);
    await run(w);
    deep(w.remote.calls.filter((x) => x === "update"), ["update"]);
  });

  it("thymer-todo-d8r0: a new parent deleted mid-run is not read as this task gone; what landed reaches the base", async () => {
    for (const step of /** @type {const} */ (["update", "create"])) {
      const w = await world();
      const v = exitWorld(w);
      const p = w.store.seed(w.target, task({ title: "P" }));
      const a = step === "update" ? w.store.seed(w.target, task({ title: "T", labels: ["a"] })) : "";
      await v.go();
      const parentId = /** @type {number} */ (w.store.line(p)?.meta?.vikunjaId);
      // the other user deletes the parent between the run's listing and its relation write
      const fetch = v.server.fetch;
      v.server.fetch = (input, init) => {
        if (init?.method === "PUT" && String(input).endsWith("/relations")) v.server.remove(parentId);
        return fetch(input, init);
      };
      const make = () => createRemote({ baseUrl: "http://localhost:3456", token: "[REDACTED:API key param]", origin: "https://app.example", fetch: v.server.fetch, sleep: async () => {}, random: () => 1 });
      v.deps = { ...v.deps, remote: make() };
      let guid = a;
      if (step === "update") {
        w.store.edit(a, { title: "L", labels: ["b"] });
        w.store.reparent(a, p);
      } else guid = w.store.seed(w.target, task({ title: "L", labels: ["b"] }), { parentGuid: p });
      await v.go();
      const id = /** @type {number} */ (w.store.line(guid)?.meta?.vikunjaId);
      assert.ok(id, `${step}: the line is linked`);
      // a later edit on Vikunja's side alone syncs with no conflict
      await v.user.update(id, { labels: ["c"] }, (await v.user.get(id)).task, undefined, 1);
      const r = await v.go();
      deep([r.conflicts, w.store.line(guid)?.task.labels], [[], ["c"]], step);
    }
  });

  it("thymer-todo-4ddv: each task the server rejects is warned of once per load, not only the first", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    const b = link(w, { title: "B" });
    await run(w);
    w.store.edit(a.guid, { due: "2030-01-01" });
    w.store.edit(b.guid, { due: "2030-01-01" });
    w.remote.fault({ op: "update", error: "invalid" });
    const r = await run(w);
    deep((r.warnings ?? []).map((t) => /"(\w)"/.exec(t)?.[1]).sort(), ["A", "B"]);
    w.store.edit(a.guid, { due: "2030-01-02" }); // sent again and rejected again: told already
    deep((await run(w)).warnings, undefined);
  });

  it("thymer-todo-3e9m: an update that fails at any write request leaves every overwritten Vikunja value in the history", async () => {
    for (const status of [400, 403, 404, 500]) {
      for (let k = 1; ; k++) {
        const w = await world({ pair: { prefer: "thymer" } });
        const v = faultyVikunja();
        const deps = { ...w.deps, remote: v.remote };
        const go = () => sync(w.pair, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
        const [p1, p2, p3] = ["P1", "P2", "P3"].map((title) => w.store.seed(w.target, task({ title })));
        const a = w.store.seed(w.target, task({ title: "T", labels: ["a"] }), { parentGuid: p1 });
        await go(); // creates the four tasks
        eq((await go()).halted, undefined);
        const id = /** @type {number} */ (w.store.line(a)?.meta?.vikunjaId);
        const p3id = /** @type {number} */ (w.store.line(/** @type {string} */ (p3))?.meta?.vikunjaId);
        // A conflict on each field the update writes in its own request: the task, its labels and its parent.
        w.store.edit(a, { title: "L", labels: ["b"] });
        w.store.reparent(a, /** @type {string} */ (p2));
        const cur = (await v.user.get(id)).task;
        eq(await v.user.update(id, { title: "R", labels: ["c"], parent: p3id }, cur, undefined, 1), "done");
        const before = (await v.user.get(id)).task;
        v.arm(k, status);
        await go();
        if (!v.hit) {
          assert.ok(k > 3, `${status}: the update sent ${k - 1} write requests`);
          break;
        }
        const after = (await v.user.get(id)).task;
        const hist = w.store.entries(w.pair, "history").map((e) => e.entry);
        for (const f of /** @type {const} */ (["title", "labels", "parent"])) {
          if (JSON.stringify(after[f]) === JSON.stringify(before[f])) continue;
          assert.ok(hist.some((e) => e.field === f && JSON.stringify(e.remote) === JSON.stringify(before[f])), `${status}, write ${k}: Vikunja's ${f} ${JSON.stringify(before[f])} is overwritten with no history row`);
        }
        // A later load writes the rest: Thymer's values win on both sides.
        v.arm(0, 0);
        deps.cache = newCache();
        await go();
        const p2id = w.store.line(/** @type {string} */ (p2))?.meta?.vikunjaId;
        const end = (await v.user.get(id)).task;
        deep([end.title, end.labels, end.parent, lt(w, a).title, lt(w, a).labels], ["L", ["b"], p2id, "L", ["b"]], `${status}, write ${k}`);
      }
    }
  });

  it("thymer-todo-61xi: a park that fails at any write request keeps the tombstone of a task it parked", async () => {
    for (const status of [400, 403, 404, 500]) {
      for (let k = 1; ; k++) {
        const w = await world();
        const v = faultyVikunja();
        const deps = { ...w.deps, remote: v.remote };
        const go = () => sync(w.pair, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
        const a = w.store.seed(w.target, task({ title: "T" }));
        await go();
        const id = /** @type {number} */ (w.store.line(a)?.meta?.vikunjaId);
        w.store.deleteLine(a);
        v.arm(k, status);
        await go();
        if (!v.hit) {
          assert.ok(k > 2, `${status}: the park sent ${k - 1} write requests`);
          break;
        }
        const tombs = () => w.store.entries(w.pair, "tombstone").filter((e) => e.entry.guid === a).length;
        const t = await v.user.get(id);
        if (t.reserved.length || t.markerGuid === null) eq(tombs(), 1, `${status}, write ${k}: the task is parked with no tombstone`);
        v.arm(0, 0);
        deps.cache = newCache();
        w.box.t += ORPHAN_GRACE_MS; // a new load waits for a line it never linked
        await go();
        const end = await v.user.get(id);
        deep([end.reserved, tombs()], [["deleted"], 1], `${status}, write ${k}`);
      }
    }
  });

  it("thymer-todo-3e9m: a create that fails at any write request overwrites nothing and makes no second task", async () => {
    for (const status of [400, 403, 404, 500]) {
      for (let k = 1; ; k++) {
        const w = await world();
        const v = faultyVikunja();
        const deps = { ...w.deps, remote: v.remote };
        const go = () => sync(w.pair, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
        const p = w.store.seed(w.target, task({ title: "P" }));
        await go();
        const a = w.store.seed(w.target, task({ title: "T", labels: ["a"] }), { parentGuid: p });
        v.arm(k, status);
        await go();
        if (!v.hit) {
          assert.ok(k > 3, `${status}: the create sent ${k - 1} write requests`);
          break;
        }
        deep(lt(w, a), task({ title: "T", labels: ["a"] }), `${status}, write ${k}: the line changed`);
        v.arm(0, 0);
        deps.cache = newCache();
        w.box.t += ORPHAN_GRACE_MS;
        await go();
        await go();
        const ts = (await v.user.list(1)).tasks.filter((t) => t.task.title === "T");
        eq(ts.length, 1, `${status}, write ${k}: tasks titled T`);
        const pid = w.store.line(p)?.meta?.vikunjaId;
        deep([ts[0]?.task.labels, ts[0]?.task.parent, ts[0]?.markerGuid, lt(w, a).labels], [["a"], pid, a, ["a"]], `${status}, write ${k}`);
      }
    }
  });

  it("Early exits: every exit of a step, with every re-edit between runs, keeps its records (property, design: Early exits)", async () => {
    /** @type {string[]} */ const broken = [];
    /** Runs one case and says whether its exit fired; a broken invariant is listed, and the other cases still run.
     * @param {(out: { fired: boolean }) => Promise<void>} one */
    const tryCase = async (one) => {
      const out = { fired: false };
      await one(out).catch((/** @type {Error} */ e) => broken.push(e.message.split("\n")[0] ?? ""));
      return out.fired;
    };
    /** Every exit at every write request of a step, each with every re-edit between runs.
     * @param {(out: { fired: boolean }, exit: Exit, k: number, reedit: "none" | "thymer" | "vikunja") => Promise<void>} step */
    const every = async (step) => {
      for (const exit of EXITS) {
        for (let k = 1; ; k++) {
          let fired = false;
          for (const reedit of /** @type {const} */ (["none", "thymer", "vikunja"])) fired = (await tryCase((out) => step(out, exit, k, reedit))) || fired;
          if (!fired || ONCE.has(String(exit))) break;
        }
      }
    };
    for (const prefer of /** @type {const} */ (["none", "thymer", "vikunja"])) {
      await every((out, exit, k, reedit) => pairStep(out, prefer, exit, k, reedit));
      await every((out, exit, k, reedit) => unparkStep(out, prefer, exit, k, reedit));
      await every((out, exit, k, reedit) => createStep(out, prefer, exit, k, reedit));
      await every((out, exit, k, reedit) => lineStep(out, prefer, exit, k, reedit));
    }
    /** @type {Array<{ side: "thymer" | "vikunja", mode: Pair["deleteMode"], half?: boolean }>} */
    const losses = [{ side: "thymer", mode: "flag" }, { side: "thymer", mode: "flag", half: true }, { side: "thymer", mode: "delete" }, { side: "vikunja", mode: "flag" }, { side: "vikunja", mode: "delete" }];
    for (const loss of losses) {
      for (const phase of /** @type {Array<"park" | "restore">} */ (loss.half ? ["restore"] : ["park", "restore"])) await every((out, exit, k, reedit) => lossStep(out, loss, phase, exit, k, reedit));
    }
    deep(broken, []);
  });

  it("thymer-todo-ve6: a refused unpark or attachment write is not tried again until its task changes", async () => {
    for (const path of ["match", "restore", "attachment"]) {
      const w = await world();
      let first;
      if (path === "match") { // a new line pairs a parked task: the marker and the unpark are refused
        const t = task({ title: "Same", due: "2026-03-01" });
        const l = w.store.seed(w.target, t);
        w.remote.seed(1, t, { reserved: ["unmatched"] });
        w.remote.fault({ op: "write", error: "forbidden" });
        first = await run(w);
        eq(w.store.line(l)?.meta, null, "match: no link to a task that stays parked (thymer-todo-9zu)");
      } else if (path === "restore") { // a restore from a parked survivor: its unpark and marker are refused
        const s = link(w, { title: "S" });
        await run(w);
        w.store.deleteLine(s.guid);
        await run(w); // flag mode: the survivor is parked deleted
        w.store.tick(w.pair, "tombstone", true);
        w.remote.fault({ op: "write", error: "forbidden" });
        first = await run(w);
        await run(w); // the unpark is refused again: the tombstone stays (thymer-todo-9zu)
      } else {
        const a = link(w);
        await run(w);
        w.store.addFileLine(a.guid, "t.txt", "from thymer");
        w.remote.fault({ op: "write", error: "forbidden" });
        first = await run(w);
        eq(first.counts.skipped, 1, path);
      }
      deep([first.halted, first.errors, first.warnings?.filter((t) => /may only read project 1/.test(t)).length], [undefined, [], 1], path);
      reset(w);
      const r = await run(w);
      // restore: the linked line of the parked task and its tombstone are skipped (thymer-todo-9zu)
      deep([r.counts.skipped, w.remote.writes, w.store.writes, w.remote.calls.filter((c) => /update|park|remove|attach|detach/.test(c))], [path === "restore" ? 2 : 1, 0, 0, []], `${path}: no write planned`);
    }
  });

  for (const path of ["match", "restore"]) {
    for (const later of /** @type {const} */ (["full", "incremental"])) {
      it(`thymer-todo-9zu: a refused unpark links no line to the parked task; a later load unparks it (${path}, ${later} run between)`, async () => {
        const w = await world({ remote: { pageSize: 1 } }); // many pages: an incremental run lists only changed tasks
        const other = link(w, { title: "Other" });
        const lines = (/** @type {string} */ title) => w.store.tasks(w.pair).filter((l) => l.task.title === title);
        let id;
        if (path === "match") {
          await run(w);
          const t = task({ title: "Same", due: "2026-03-01" });
          w.store.seed(w.target, t);
          id = w.remote.seed(1, t, { reserved: ["unmatched"] });
          w.remote.fault({ op: "write", error: "forbidden" });
          await run(w);
          deep(lines("Same").map((l) => l.meta), [null]);
        } else {
          const s = link(w, { title: "S" });
          id = s.id;
          await run(w);
          w.store.deleteLine(s.guid);
          await run(w); // flag mode: the survivor is parked deleted
          w.store.tick(w.pair, "tombstone", true);
          w.remote.fault({ op: "write", error: "forbidden" });
          await run(w);
        }
        w.remote.edit(other.id, { title: "Other2" }); // the watermark passes the parked task: only the cache knows it
        await run(w);
        reset(w);
        const r = await run(w, { kind: later }); // the same load: the unpark is not tried again
        deep([r.halted, w.remote.writes, w.store.writes], [undefined, 0, 0], [...w.store.calls, ...w.remote.calls].join(","));
        eq(w.remote.tasks(1).length, 2, "no new task");
        assert.ok(lines(path === "match" ? "Same" : "S").length <= 1);
        eq(w.store.entries(w.pair, "tombstone").length, path === "match" ? 0 : 1, "the tombstone stays");
        w.remote.fault(null); // the project becomes writable; a new load
        w.deps.cache = newCache();
        await run(w);
        await run(w);
        deep(w.remote.row(id)?.reserved, []);
        const [l] = lines(path === "match" ? "Same" : "S");
        deep([lines(path === "match" ? "Same" : "S").length, l?.meta?.vikunjaId, w.store.entries(w.pair, "tombstone").length], [1, id, 0]);
        await settle(w);
      });
    }
  }

  it("thymer-todo-sixf: a refused unpark under prefer none skips the pair: no hidden conflict, and the runs after it write nothing", async () => {
    const w = await world();
    const t = task({ title: "Same", due: "2026-03-01" });
    const l = w.store.seed(w.target, { ...t, description: "mine" });
    const id = w.remote.seed(1, { ...t, description: "theirs" }, { reserved: ["unmatched"] });
    w.remote.fault({ op: "write", error: "forbidden" });
    await run(w); // the marker write and the unpark are refused
    reset(w);
    const r = await run(w);
    deep([r.halted, r.counts.conflicts, w.store.entries(w.pair, "conflict").length, w.remote.writes, w.store.writes], [undefined, 0, 0, 0, 0], [...w.store.calls, ...w.remote.calls].join(","));
    deep([lt(w, l).description, w.store.line(l)?.meta], ["mine", null]);
    w.remote.fault(null); // a new load in a writable project: the pair links and the conflict opens
    w.deps.cache = newCache();
    await run(w);
    deep([w.remote.row(id)?.reserved, w.store.entries(w.pair, "conflict").map((e) => e.entry.field)], [[], ["description"]]);
  });

  it("thymer-todo-jbgq: a restore's create the server refuses is not sent again until the line changes", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    await run(w);
    w.remote.deleteTask(a.id);
    await run(w); // flag mode: the line is parked deleted, with its tombstone
    w.store.tick(w.pair, "tombstone", true);
    w.remote.fault({ op: "create", error: "invalid" });
    await run(w);
    reset(w);
    const r = await run(w);
    deep([r.counts.skipped, w.remote.calls.filter((x) => x === "create"), w.remote.writes, w.store.writes], [1, [], 0, 0], [...w.store.calls, ...w.remote.calls].join(","));
    w.remote.fault(null);
    w.store.edit(a.guid, { title: "A2" });
    await run(w);
    deep(w.remote.tasks(1).map((t) => t.task.title), ["A2"]);
  });

  it("m8c: the run after a create writes nothing", async () => {
    const w = await world();
    w.store.seed(w.target, task({ title: "A" }));
    const v = miniVikunja(); // answers assignees: null, as Vikunja does for a task without assignees
    const go = () => sync(w.pair, { ...w.deps, remote: v.remote }, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
    eq((await go()).counts.created, 1);
    w.store.resetCounters();
    v.server.log.length = 0;
    eq((await go()).halted, undefined);
    eq(w.store.writes, 0, `store writes in run 2: ${w.store.calls.join(",")}`);
    eq(v.writes(), 0);
  });

  it("bj6.191: text Thymer cannot store (tab, form feed, vertical tab, control characters, no-break space) is never written back to Vikunja", async () => {
    const w = await world();
    // Thymer drops these from a line segment, and keeps spaces (live probe 2026-12-13); the fake store does the same here.
    const gone = new RegExp(`(?! )[\\p{Cc}\\p{Zs}\\p{Zl}\\p{Zp}${String.fromCodePoint(0x180e, 0x200b, 0x200c, 0x200d, 0xfeff, 0xfffc)}]`, "gu");
    /** @template {Partial<Task>} T @param {T} t @returns {T} */
    const stored = (t) => ({ ...t, ...(t.title === undefined ? {} : { title: t.title.replace(gone, "") }), ...(t.labels === undefined ? {} : { labels: t.labels.map((s) => s.replace(gone, "")) }), ...(t.description === undefined ? {} : { description: t.description.split("\n").map((s) => s.replace(gone, "")).join("\n") }) });
    const { create, update } = w.store;
    w.store.create = (pair, t, meta, pg, rec) => create(pair, stored(t), meta, pg, rec);
    w.store.update = (guid, changed, expect, pg, pair) => update(guid, stored(changed), expect, pg, pair);
    const v = miniVikunja();
    v.server.edit(v.server.seed(1), { title: "T\x01i\xa0t\x7f u", description: "<p>a&#9;b&#12;c&#11;d&nbsp;e&#1;f&#127;g  h&#8203;&#159;&#8201;i&#12288;j&#8232;k&#128512;</p><pre>\tindent</pre>", done: false, due_date: "0001-01-01T00:00:00Z", start_date: "0001-01-01T00:00:00Z", labels: [{ id: 1, title: "x​y" }], related_tasks: {} });
    const go = () => sync(w.pair, { ...w.deps, remote: v.remote }, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
    eq((await go()).counts.created, 1);
    for (const n of [2, 3]) {
      w.store.resetCounters();
      v.server.log.length = 0;
      eq((await go()).halted, undefined);
      eq(v.writes(), 0, `Vikunja writes in run ${n}`);
      eq(w.store.writes, 0, `store writes in run ${n}: ${w.store.calls.join(",")}`);
    }
    const [line] = w.store.tasks(w.pair);
    deep([line?.task.title, line?.task.labels, line?.task.description], ["Ti t u", [], "a b c d efg  h i j\nk\u{1f600}\n indent"]); // a blank still parts words, a line separator breaks the line
  });

  // ------------------------------------------------------------------ 35
  describe("Records", () => {
    it("activation creates the target and both log records with their roles", async () => {
      const store = fakeStore();
      /** @type {Pair} */
      const pair = { id: "p", collectionGuid: "Cx", projectId: 5, deleteMode: "flag", prefer: "none", active: false };
      const roles = await store.ensureRecords(pair, { activate: true });
      deep([roles.target.length, roles.conflicts.length, roles.tombstones.length], [1, 1, 1]);
      deep(await store.ensureRecords(pair), roles); // idempotent
    });

    it("a deleted log record is recreated empty by the next run with a write, not by an idle one (bj6.206)", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      const before = await w.store.roles(w.pair);
      w.store.deleteRecord(before.conflicts[0] ?? "");
      eq((await run(w)).halted, undefined);
      eq((await w.store.roles(w.pair)).conflicts.length, 0, "an idle run writes nothing");
      w.store.edit(a.guid, { title: "A2" });
      eq((await run(w)).halted, undefined);
      const after = await w.store.roles(w.pair);
      eq(after.conflicts.length, 1);
      assert.notEqual(after.conflicts[0], before.conflicts[0]);
      eq(w.store.entries(w.pair, "conflict").length, 0);
    });

    it("a deleted target record returns target-missing", async () => {
      const w = await world();
      link(w, { title: "A" });
      w.store.deleteRecord(w.state);
      reset(w);
      const r = await run(w);
      eq(r.halted, "target-missing");
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("bj6.99: a target record Activate creates again rebuilds the lines of the marked tasks; a moved line still parks; no Vikunja write is planned", async () => {
      const w = await world();
      const a = link(w, { title: "A", description: "d" });
      const b = link(w, { title: "B", done: true });
      const away = w.store.addRecord("C9");
      const m = link(w, { title: "M" });
      await run(w);
      w.store.moveLine(m.guid, away); // into another collection: moved, not gone
      w.store.deleteRecord(w.state);
      w.store.deleteRecord(w.target); // the lines went with their record
      eq((await run(w)).halted, "target-missing");
      await w.store.ensureRecords(w.pair, { activate: true }); // Activate
      const dry = await run(w, { mode: "dry", allowInitialMatch: true });
      deep(dry.plan?.map((x) => `${x.op} ${x.side} ${x.title}`).sort(), ["create thymer A", "create thymer B", "park vikunja M"]);
      eq((await w.store.roles(w.pair)).rebuild, true, "a dry run keeps the flag");
      const r = await run(w, { allowInitialMatch: true, confirmedPlan: dry.plan });
      eq(r.halted, undefined);
      eq(r.counts.created, 2);
      eq((await w.store.roles(w.pair)).rebuild, false, "cleared after a run without errors");
      eq(w.remote.tasks(1).length, 3);
      deep(w.remote.row(m.id)?.reserved, ["moved"]);
      for (const x of [a, b]) deep(w.remote.row(x.id)?.reserved, [], "not parked");
      deep(w.store.tasks(w.pair).map((l) => l.task.title).sort(), ["A", "B"]);
      eq(w.store.entries(w.pair, "tombstone").length, 0);
      deep({ ...lt(w, /** @type {string} */ (w.remote.row(a.id)?.markerGuid)), parent: null }, task({ title: "A", description: "d" }));
      assertMirrored(w);
      await settle(w);
    });

    it("bj6.99: a young marked task this device never linked is rebuilt too, not left for the grace time", async () => {
      const NOW_S = 1_800_000_000;
      const w = await world({ remote: { clock: NOW_S - 60 } });
      const a = link(w, { title: "A" });
      w.store.deleteRecord(w.state);
      w.store.deleteRecord(w.target);
      await w.store.ensureRecords(w.pair, { activate: true });
      const r = await run(w, { allowInitialMatch: true });
      eq(r.counts.created, 1);
      eq(w.store.tasks(w.pair).length, 1);
      eq(w.remote.row(a.id)?.markerGuid, w.store.tasks(w.pair)[0]?.guid);
      await settle(w);
    });

    it("bj6.99: a rebuild survives a fault at each write twice in a row: the flag stays until a clean run; no line twice, nothing parked", async () => {
      /** @type {Array<{ on: "store" | "remote", f: import("./fakes.js").Fault }>} */
      const cases = [
        { on: "store", f: { op: "create", error: "lost-response", to: 2 } },
        { on: "store", f: { op: "create", error: "store", to: 2 } },
        { on: "remote", f: { op: "update", error: "lost-response", to: 2 } },
        { on: "remote", f: { op: "update", error: "server", to: 2 } },
        { on: "store", f: { op: "setMeta", error: "lost-response", to: 2 } },
        { on: "store", f: { op: "setMeta", error: "store", to: 2 } },
        { on: "store", f: { op: "clearRebuild", error: "store", to: 2 } },
      ];
      for (const c of cases) {
        const name = `${c.on} ${c.f.op} ${c.f.error}`;
        const w = await world();
        link(w, { title: "A" });
        link(w, { title: "B", description: "d" });
        await run(w);
        w.store.deleteRecord(w.state);
        w.store.deleteRecord(w.target);
        await w.store.ensureRecords(w.pair, { activate: true });
        w[c.on].fault(c.f);
        let errors = 0;
        for (let i = 0; i < 3; i++) {
          const r = await run(w, { allowInitialMatch: true });
          if (r.halted === "error") {
            errors++;
            eq((await w.store.roles(w.pair)).rebuild, true, `${name}: a failed run keeps the flag`);
          }
        }
        w[c.on].fault(null);
        eq((await run(w)).halted, undefined, name);
        eq(errors, 2, `${name}: two failed runs`);
        eq((await w.store.roles(w.pair)).rebuild, false, name);
        deep(w.store.tasks(w.pair).map((l) => l.task.title).sort(), ["A", "B"], name);
        eq(w.remote.tasks(1).length, 2, name);
        assert.ok(w.remote.tasks(1).every((x) => !x.reserved.length), `${name}: nothing parked`);
        eq(w.store.entries(w.pair, "tombstone").length, 0, name);
        assertMirrored(w);
        await settle(w);
      }
    });

    it("a second record with the same role is reported by Audit; the lowest GUID wins", async () => {
      const w = await world();
      link(w, { title: "A" });
      const extra = w.store.addRecord("C1", "conflicts");
      const a = await audit(w.pair, w.deps);
      deep(a.roleConflicts, [extra]);
    });
  });

  describe("Round F", () => {
    it("bj6.196: links stored for another server address halt every run with no request and no write", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      await w.store.setServer(w.pair, "https://old.example");
      w.store.edit(a.guid, { title: "A2" });
      for (const mode of /** @type {const} */ (["dry", "apply"])) {
        reset(w);
        const r = await run(w, { mode });
        eq(r.halted, "server", mode);
        eq(w.remote.requests, 0, mode);
        eq(w.store.writes + w.remote.writes, 0, mode);
      }
      await w.store.setServer(w.pair, w.config.baseUrl); // the user said: same server at a new address
      eq((await run(w)).halted, undefined);
      eq(rt(w, a.id).title, "A2");
    });

    it("bj6.196: no stored address and no link: the first run with writes stores config.baseUrl under the lease; idle and dry runs store nothing", async () => {
      const w = await world({ server: null });
      await run(w);
      await run(w, { mode: "dry" });
      eq(await w.store.server(w.pair), null, "no step, no write");
      const b = w.store.seed(w.target, task({ title: "B" }));
      reset(w);
      eq((await run(w)).halted, undefined);
      eq(await w.store.server(w.pair), w.config.baseUrl);
      const calls = w.store.calls;
      assert.ok(calls.indexOf("setLease") < calls.indexOf("setServer"), calls.join(","));
      assert.ok(w.store.line(b)?.meta);
      await settle(w);
    });

    it("bj6.196: after forgetLinks a tombstone with Vikunja id 0 restores as a fresh task, with no request for task 0", async () => {
      const w = await world();
      const s = link(w, { title: "S" });
      await run(w);
      w.store.deleteLine(s.guid);
      await run(w); // the survivor is parked deleted in Vikunja
      await w.store.forgetLinks(w.pair);
      w.store.tick(w.pair, "tombstone", true);
      /** @type {number[]} */ const got = [];
      const get = w.remote.get;
      w.remote.get = async (id) => { got.push(id); return get(id); };
      const r = await run(w, { allowInitialMatch: true }); // Activate pair (bj6.267)
      eq(r.halted, undefined);
      eq(r.counts.restored, 1);
      assert.ok(!got.includes(0), `requests for task 0: ${got}`);
      const [line] = w.store.tasks(w.pair);
      const id = /** @type {number} */ (line?.meta?.vikunjaId);
      assert.notEqual(id, s.id);
      eq(w.remote.row(id)?.markerGuid, line?.guid);
      deep(w.remote.row(s.id)?.reserved, ["deleted"], "the old task is untouched");
    });

    it("bj6.196: a forgotten tombstone's parent ID names a task of the old server: the restore does not nest under this server's task of that ID", async () => {
      const w = await world();
      const x = link(w, { title: "X" });
      await w.store.log(w.pair, "tombstone", { guid: "gone", vikunjaId: 0, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: "S", parent: x.id }), base: null, mode: "flag" });
      w.store.tick(w.pair, "tombstone", true);
      eq((await run(w)).halted, undefined);
      const s = w.store.tasks(w.pair).find((l) => l.task.title === "S");
      eq(s?.parentGuid, null);
      eq(rt(w, /** @type {number} */ (s?.meta?.vikunjaId)).parent, null);
    });

    it("bj6.198: an equal Vikunja copy is parked duplicate, never deleted; no tombstone", async () => {
      const w = await world();
      const s = link(w, { title: "S" });
      const copy = w.remote.seed(1, task({ title: "S" }), { markerGuid: s.guid });
      const r = await run(w);
      eq(r.halted, undefined);
      eq(r.counts.deleted, 0);
      eq(r.counts.repaired, 1);
      deep(w.remote.row(copy)?.reserved, ["duplicate"]);
      eq(w.remote.row(s.id)?.markerGuid, s.guid);
      eq(w.store.entries(w.pair, "tombstone").length, 0);
      deep((r.plan ?? []).map((p) => p.op), ["park"]);
      await settle(w);
    });

    it("bj6.201: a task moved to another project while its update waits is stale, not written", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      await run(w);
      w.store.edit(a.guid, { title: "A2" });
      const gate = w.remote.barrier("update");
      const done = run(w);
      await gate.reached(1);
      w.remote.moveTask(a.id, 2);
      gate.resolve();
      const r = await done;
      eq(r.counts.stale, 1);
      eq(rt(w, a.id).title, "A", "the other project's task keeps its title");
    });

    it("bj6.201: a task moved to another project while its park waits is not parked", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      await run(w);
      w.store.deleteLine(a.guid);
      const gate = w.remote.barrier("park");
      const done = run(w);
      await gate.reached(1);
      w.remote.moveTask(a.id, 2);
      gate.resolve();
      eq((await done).halted, undefined);
      deep(w.remote.row(a.id)?.reserved, [], "the other project's task is not tagged");
      eq(w.remote.row(a.id)?.markerGuid, a.guid);
    });

    it("bj6.239: a task moved to another project while its delete waits is not deleted, its tombstone is dropped, and the next run writes nothing", async () => {
      const w = await world({ pair: { deleteMode: "delete" } });
      const a = link(w, { title: "A" });
      await run(w);
      w.store.deleteLine(a.guid);
      const gate = w.remote.barrier("remove");
      const done = run(w);
      await gate.reached(1);
      w.remote.moveTask(a.id, 2);
      gate.resolve();
      const r = await done;
      eq(r.halted, undefined);
      eq(r.counts.deleted, 0);
      eq(r.counts.stale, 1);
      eq(w.remote.row(a.id)?.markerGuid, a.guid, "the other project's task is not deleted");
      eq(w.store.entries(w.pair, "tombstone").length, 0, "no tombstone of a deletion that did not happen");
      reset(w);
      const n = await run(w);
      eq(n.halted, undefined);
      deep(n.plan, []);
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("bj6.241: a line moved to another collection while its delete waits is not deleted, its tombstone is dropped, and the next run writes nothing", async () => {
      const w = await world({ pair: { deleteMode: "delete" } });
      const a = link(w, { title: "A" });
      await run(w);
      w.remote.deleteTask(a.id);
      const gate = w.store.barrier("remove");
      const done = run(w);
      await gate.reached(1);
      w.store.moveLine(a.guid, w.store.addRecord("C9"));
      gate.resolve();
      const r = await done;
      eq(r.halted, undefined);
      eq(r.counts.deleted, 0);
      eq(r.counts.stale, 1);
      eq((await w.store.locate(w.pair, a.guid)), "elsewhere", "the other collection's line is not deleted");
      eq(w.store.entries(w.pair, "tombstone").length, 0, "no tombstone of a deletion that did not happen");
      reset(w);
      const n = await run(w);
      eq(n.halted, undefined);
      deep(n.plan, []);
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("bj6.275: links with no stored address halt 'server' with no request and no write, Activate's run too, until the address is stored", async () => {
      const w = await world({ server: null });
      link(w, { title: "A" });
      for (const mode of /** @type {const} */ (["dry", "apply"])) {
        for (const allowInitialMatch of [false, true]) {
          reset(w);
          const r = await run(w, { mode, allowInitialMatch });
          const label = `${mode}, allowInitialMatch ${allowInitialMatch}`;
          eq(r.halted, "server", label);
          eq(r.reason, "the address of the server the links belong to is unknown", label);
          eq(w.remote.requests + w.remote.writes + w.store.writes, 0, label);
        }
      }
      await w.store.setServer(w.pair, w.config.baseUrl); // the user said: same server
      reset(w);
      eq((await run(w)).halted, undefined);
      eq(w.store.callCount("setLease"), 0, "a later idle run takes no lease");
      eq(w.store.writes + w.remote.writes, 0);
      w.config.baseUrl = "https://new.example";
      w.deps.authBaseUrl = "https://new.example";
      reset(w);
      const h = await run(w);
      eq(h.halted, "server");
      eq(w.remote.requests, 0);
    });

    it("bj6.275: a first activation stopped after one link has stored the address: the next normal run does not halt 'server'", async () => {
      const w = await world({ server: null });
      w.store.seed(w.target, task({ title: "A" }));
      w.store.seed(w.target, task({ title: "B" }));
      w.remote.fault({ op: "write", from: 2, error: "server" });
      eq((await run(w, { allowInitialMatch: true })).halted, "error");
      w.remote.fault(null);
      eq(w.store.tasks(w.pair).filter((l) => l.meta).length, 1, "one link made");
      const r = await run(w);
      eq(r.halted, undefined);
      eq(w.store.tasks(w.pair).filter((l) => l.meta).length, 2);
      await settle(w);
    });

    for (const how of /** @type {const} */ (["prefer", "pick"])) {
      it(`bj6.202: a parent conflict resolved by ${how} that closes a cycle is counted and written to neither side`, async () => {
        const w = await world(how === "prefer" ? { pair: { prefer: "thymer" } } : {});
        const a = link(w, { title: "A" });
        const b = link(w, { title: "B" });
        const c = link(w, { title: "C" });
        await run(w);
        w.store.reparent(a.guid, b.guid); // Thymer: A under B
        w.remote.edit(a.id, { parent: c.id }); // Vikunja: A under C (a conflict on A's parent)
        if (how === "pick") {
          eq((await run(w)).cycles, 0);
          eq(w.store.entries(w.pair, "conflict").length, 1);
          w.store.tick(w.pair, "conflict", "local"); // the pick: A under B
        }
        w.remote.edit(b.id, { parent: a.id }); // Vikunja: B under A
        const r = await run(w);
        eq(r.halted, undefined);
        eq(r.cycles, 2);
        eq(rt(w, a.id).parent, c.id, "Vikunja: A not moved under B");
        eq(w.store.line(b.guid)?.parentGuid, null, "Thymer: B not moved under A");
      });
    }

    it("bj6.204: a conflict entry with a choice missing is logged afresh; one with a tick is applied", async () => {
      const w = await world();
      const a = link(w, { title: "T" });
      w.store.edit(a.guid, { title: "L" });
      w.remote.edit(a.id, { title: "V" });
      await run(w);
      const [before] = w.store.entries(w.pair, "conflict");
      w.store.breakChoice(w.pair);
      await run(w);
      const after = w.store.entries(w.pair, "conflict");
      eq(after.length, 1);
      assert.notEqual(after[0]?.id, before?.id);
      eq(after[0]?.incomplete, undefined);
      w.store.breakChoice(w.pair);
      w.store.tick(w.pair, "conflict", "remote");
      await run(w);
      eq(lt(w, a.guid).title, "V");
      eq(w.store.entries(w.pair, "conflict").length, 0);
      await settle(w);
    });

    for (const gone of /** @type {const} */ (["both", "thymer", "vikunja"])) {
      it(`bj6.205: restoring a deleted parent and child keeps the child under the parent (${gone} side gone)`, async () => {
        const w = await world({ pair: { deleteMode: gone === "both" ? "delete" : "flag" } });
        const c = link(w, { title: "C" }); // listed and logged before its parent on both sides
        const p = link(w, { title: "P" });
        w.store.reparent(c.guid, p.guid);
        w.remote.edit(c.id, { parent: p.id });
        await run(w);
        eq(rt(w, c.id).parent, p.id);
        if (gone === "vikunja") {
          w.remote.deleteTask(c.id);
          w.remote.deleteTask(p.id);
        } else {
          w.store.deleteLine(c.guid);
          w.store.deleteLine(p.guid);
        }
        await run(w);
        w.store.tick(w.pair, "tombstone", true);
        eq((await run(w)).halted, undefined);
        eq(w.store.entries(w.pair, "tombstone").length, 0);
        const lines = w.store.tasks(w.pair);
        const pl = lines.find((l) => l.task.title === "P");
        const cl = lines.find((l) => l.task.title === "C");
        eq(cl?.parentGuid, pl?.guid, "Thymer: C under P");
        eq(rt(w, /** @type {number} */ (cl?.meta?.vikunjaId)).parent, pl?.meta?.vikunjaId, "Vikunja: C under P");
        await settle(w);
      });
    }

    it("bj6.251: a parent restored on its surviving line (Vikunja side) keeps a child restored from both sides gone under it", async () => {
      const w = await world();
      const c = link(w, { title: "C" });
      const p = link(w, { title: "P" });
      w.store.reparent(c.guid, p.guid);
      w.remote.edit(c.id, { parent: p.id });
      await run(w);
      w.store.deleteLine(c.guid); // C: deleted in Thymer, its task parked
      w.remote.deleteTask(p.id); // P: deleted in Vikunja, its line parked
      await run(w);
      w.remote.deleteTask(c.id); // C's parked task goes too: its restore makes a new line from the survivor
      w.store.tick(w.pair, "tombstone", true);
      eq((await run(w)).halted, undefined);
      eq(w.store.entries(w.pair, "tombstone").length, 0);
      const lines = w.store.tasks(w.pair);
      const cl = lines.find((l) => l.task.title === "C");
      eq(cl?.parentGuid, p.guid, "Thymer: C under P's line");
      eq(rt(w, /** @type {number} */ (cl?.meta?.vikunjaId)).parent, w.store.line(p.guid)?.meta?.vikunjaId, "Vikunja: C under P's new task");
      await settle(w);
    });

    it("bj6.250: forgetLinks between a restore's line and its tombstone drop keeps the mark: one line, one task", async () => {
      const w = await world({ pair: { deleteMode: "delete" } });
      const s = link(w, { title: "S" });
      await run(w);
      w.store.deleteLine(s.guid);
      await run(w); // delete mode: the Vikunja task goes too, after its tombstone
      w.store.tick(w.pair, "tombstone", true);
      w.store.fault({ op: "create", error: "lost-response", to: 1 }); // the marked line is made, the run stops
      eq((await run(w)).halted, "error");
      w.store.fault(null);
      await w.store.forgetLinks(w.pair); // the user said: another server
      eq((await run(w, { allowInitialMatch: true })).halted, undefined); // Activate pair (bj6.267)
      eq(w.store.tasks(w.pair).length, 1, "one line");
      eq(w.remote.tasks(1).length, 1, "one task");
      eq(w.store.entries(w.pair, "tombstone").length, 0);
      await settle(w);
    });

    for (const at of /** @type {const} */ (["the lease confirmation", "a step's lease renewal"])) {
      it(`bj6.247: links forgotten during a run, read at ${at}, halt it 'server' before any link is written`, async () => {
        const w = await world();
        await w.store.setServer(w.pair, w.config.baseUrl);
        const x = w.store.seed(w.target, task({ title: "X" }));
        const forget = () => w.store.forgetLinks(w.pair); // another device: another server
        /** @type {Promise<unknown> | null} */ let gated = null;
        if (at === "the lease confirmation") {
          w.deps.sleep = async (ms) => { w.box.t += ms; await forget(); };
        } else {
          const gate = w.remote.barrier("create");
          gated = gate.reached(1).then(async () => {
            w.box.t += 70_000; // past the renew interval
            await forget();
            gate.resolve();
          });
        }
        const r = await run(w);
        await gated;
        eq(r.halted, "server");
        eq(r.reason, "the links are forgotten; Activate pair matches the tasks by title and due date");
        eq(w.remote.writes, 0);
        eq(w.store.line(x)?.meta, null, "no link of the old server written back");
        eq(await w.store.lease(w.pair), null, "released");
      });
    }

    it("bj6.260: a run reads the stored server with the roles scan, not with a read of its own", async () => {
      const w = await world();
      link(w, { title: "A" });
      await w.store.setServer(w.pair, "https://old.example");
      reset(w);
      eq((await run(w)).halted, "server");
      await w.store.setServer(w.pair, w.config.baseUrl);
      eq((await run(w)).halted, undefined);
      eq(w.store.callCount("server"), 0);
    });

    it("bj6.267: FORGETTING halts every run, FORGOTTEN every run but Activate's; the start, the lease confirmation and a renewal agree", async () => {
      const url = "https://v.example";
      for (const stored of [null, url, "https://old.example", engine.FORGETTING, engine.FORGOTTEN]) {
        for (const initial of [false, true]) {
          const want = stored === "https://old.example" || stored === engine.FORGETTING || (stored === engine.FORGOTTEN && !initial);
          const label = `${stored}, allowInitialMatch ${initial}`;
          const a = await world({ server: null });
          a.store.seed(a.target, task({ title: "X" }));
          if (stored !== null) await a.store.setServer(a.pair, stored);
          reset(a);
          const ra = await run(a, { allowInitialMatch: initial });
          eq(ra.halted === "server", want, `start: ${label}`);
          if (want) eq(a.remote.requests + a.store.writes + a.remote.writes, 0, `start: ${label}`);
          // Another device writes the value while this run waits for its lease confirmation, or before a renewal.
          const b = await world();
          await b.store.setServer(b.pair, url);
          b.store.seed(b.target, task({ title: "X" }));
          b.deps.sleep = async (ms) => { b.box.t += ms; await b.store.setServer(b.pair, stored); };
          eq((await run(b, { allowInitialMatch: initial })).halted === "server", want, `confirmation: ${label}`);
          const c = await world();
          await c.store.setServer(c.pair, url);
          c.store.seed(c.target, task({ title: "X" }));
          const gate = c.remote.barrier("create");
          const moved = gate.reached(1).then(async () => {
            c.box.t += 70_000; // past the renew interval
            await c.store.setServer(c.pair, stored);
            gate.resolve();
          });
          const rc = await run(c, { allowInitialMatch: initial });
          await moved;
          eq(rc.halted === "server", want, `renewal: ${label}`);
          if (want) eq(c.remote.writes, 0, `renewal: ${label}`);
        }
      }
    });

    it("bj6.267: an Activate apply replaces FORGOTTEN with the address under the lease, also with an empty plan; a dry, failed or cancelled run leaves it", async () => {
      const w = await world();
      await w.store.setServer(w.pair, engine.FORGOTTEN);
      reset(w);
      const r = await run(w, { allowInitialMatch: true });
      deep([r.halted, r.plan], [undefined, []]);
      eq(await w.store.server(w.pair), w.config.baseUrl);
      const calls = w.store.calls;
      assert.ok(calls.indexOf("setLease") < calls.indexOf("setServer"), calls.join(","));
      eq(await w.store.lease(w.pair), null, "released");
      const f = await world();
      f.store.seed(f.target, task({ title: "A" }));
      f.remote.seed(1, task({ title: "A" }));
      f.store.seed(f.target, task({ title: "B" }));
      await f.store.setServer(f.pair, engine.FORGOTTEN);
      await run(f, { mode: "dry", allowInitialMatch: true });
      eq(await f.store.server(f.pair), engine.FORGOTTEN, "dry");
      f.remote.fault({ op: "create", error: "server" });
      eq((await run(f, { allowInitialMatch: true })).halted, "error");
      eq(await f.store.server(f.pair), engine.FORGOTTEN, "failed");
      f.remote.fault(null);
      f.deps.cancelled = () => true;
      eq((await run(f, { allowInitialMatch: true })).halted, "cancelled");
      eq(await f.store.server(f.pair), engine.FORGOTTEN, "cancelled");
      f.deps.cancelled = () => false;
      eq((await run(f, { allowInitialMatch: true })).halted, undefined);
      eq(await f.store.server(f.pair), f.config.baseUrl);
      deep([f.store.tasks(f.pair).length, f.remote.tasks(1).length], [2, 2], "A matched, B created: no duplicate");
      await settle(f);
    });

    it("bj6.273: an Activate apply that skipped a stale match halts and keeps FORGOTTEN; the next one finishes without a duplicate", async () => {
      for (const forgotten of [true, false]) {
        const w = await world({ pair: { active: forgotten } });
        const guid = w.store.seed(w.target, task({ title: "A" }));
        const id = w.remote.seed(1, task({ title: "A" }));
        if (forgotten) await w.store.setServer(w.pair, engine.FORGOTTEN);
        const gate = w.remote.barrier("update");
        const p = run(w, { allowInitialMatch: true });
        await gate.reached(1);
        w.remote.setReserved(id, ["deleted"]); // parked meanwhile: the marker write alone depends on no field (thymer-todo-jdj)
        gate.resolve();
        const r = await p;
        deep([r.halted, r.counts.stale, r.errors], ["incomplete", 1, []], `forgotten ${forgotten}`);
        w.remote.setReserved(id, []); // the user un-parks it
        assert.match(r.reason ?? "", /run Activate pair again/);
        if (forgotten) eq(await w.store.server(w.pair), engine.FORGOTTEN);
        eq(await w.store.lease(w.pair), null, "released");
        eq((await run(w, { allowInitialMatch: true })).halted, undefined);
        deep([w.store.tasks(w.pair).length, w.remote.tasks(1).length, lt(w, guid).title], [1, 1, "A"]);
      }
    });

    it("bj6.270: a run refused the lease, or one that lost it at the confirmation, reads it no more to release it", async () => {
      for (const at of /** @type {const} */ (["refused", "lost"])) {
        const w = await world();
        w.store.seed(w.target, task({ title: "X" }));
        if (at === "refused") w.store.pokeLease(w.pair, { instance: "B", until: w.box.t + 60_000 });
        else w.deps.sleep = async (ms) => { w.box.t += ms; w.store.pokeLease(w.pair, { instance: "B", until: w.box.t + 60_000 }); };
        reset(w);
        eq((await run(w)).halted, "lease", at);
        eq(w.store.callCount("lease"), at === "refused" ? 1 : 2, at);
        eq((await w.store.lease(w.pair))?.instance, "B", at);
      }
    });

    it("bj6.261: a picked parent that would close a cycle keeps its conflict row and pick; each run says it as a cycle", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      const b = link(w, { title: "B" });
      const c = link(w, { title: "C" });
      await run(w);
      w.store.reparent(a.guid, b.guid);
      w.remote.edit(a.id, { parent: c.id });
      await run(w);
      w.store.tick(w.pair, "conflict", "local"); // the pick: A under B
      w.remote.edit(b.id, { parent: a.id }); // Vikunja: B under A
      for (let i = 0; i < 2; i++) {
        const r = await run(w);
        eq(r.cycles, 2, `run ${i}`);
        deep(w.store.entries(w.pair, "conflict").map((e) => [e.entry.field, e.picked]), [["parent", "local"]], `run ${i}`);
      }
    });

    it("bj6.206: a missing log record is not created when the breaker halts the run", async () => {
      const w = await world();
      const rows = [];
      for (let i = 0; i < 10; i++) rows.push(link(w, { title: `t${i}` }));
      await run(w);
      w.store.deleteRecord((await w.store.roles(w.pair)).conflicts[0] ?? "");
      for (const x of rows.slice(0, 4)) w.remote.deleteTask(x.id);
      reset(w);
      eq((await run(w)).halted, "breaker");
      eq(w.store.writes + w.remote.writes, 0);
      eq((await w.store.roles(w.pair)).conflicts.length, 0);
    });

    it("bj6.209: a run cancelled while a step waits sends no request, writes nothing more and releases its lease", async () => {
      const w = await world();
      w.store.seed(w.target, task({ title: "X" }));
      w.store.seed(w.target, task({ title: "Y" }));
      let stop = false;
      w.deps.cancelled = () => stop;
      const gate = w.remote.barrier("create");
      const done = run(w);
      await gate.reached(1);
      stop = true;
      gate.resolve();
      const r = await done;
      eq(r.halted, "cancelled");
      eq(w.remote.writes, 0);
      eq(w.remote.tasks(1).length, 0);
      eq(await w.store.lease(w.pair), null, "the lease is released");
      eq(w.remote.hooks.before, null);
    });

    it("bj6.209: a run cancelled before its steps takes no lease and writes nothing", async () => {
      const w = await world();
      w.store.seed(w.target, task({ title: "X" }));
      w.deps.cancelled = () => true;
      reset(w);
      const r = await run(w);
      eq(r.halted, "cancelled");
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("bj6.222: a conflict whose two tasks are gone is retired to history with its values", async () => {
      const w = await world();
      const a = link(w, { title: "T" });
      w.store.edit(a.guid, { title: "L" });
      w.remote.edit(a.id, { title: "V" });
      await run(w);
      eq(w.store.entries(w.pair, "conflict").length, 1);
      w.store.deleteLine(a.guid);
      w.remote.deleteTask(a.id);
      eq((await run(w)).halted, undefined);
      eq(w.store.entries(w.pair, "conflict").length, 0);
      deep(w.store.entries(w.pair, "history").map((e) => [e.entry.guid, e.entry.local, e.entry.remote]), [[a.guid, "L", "V"]]);
      await settle(w);
    });

    it("bj6.331: the plan names a retired conflict by the first tombstone of its line", async () => {
      const w = await world();
      const a = link(w, { title: "T" });
      w.store.edit(a.guid, { title: "L" });
      w.remote.edit(a.id, { title: "V" });
      await run(w);
      for (const title of ["First", "Second"]) await w.store.log(w.pair, "tombstone", { guid: a.guid, vikunjaId: a.id, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title }), base: null, mode: "flag" });
      w.store.deleteLine(a.guid);
      w.remote.deleteTask(a.id);
      const r = await run(w, { mode: "dry" });
      deep((r.plan ?? []).filter((x) => x.op === "resolve").map((x) => x.title), ["First"]);
    });

    it("bj6.223: knownRecords entries leave with their knownLinks entries", async () => {
      const w = await world();
      for (let i = 0; i < 10; i++) {
        const g = w.store.seed(w.target, task({ title: `T${i}` }));
        await run(w);
        await run(w); // the line is listed, so its record is known
        w.store.deleteLine(g);
        await run(w);
      }
      eq(w.deps.cache.knownLinks.size, 0);
      eq(w.deps.cache.knownRecords.size, 0);
    });
  });

  describe("Round G", () => {
    it("bj6.277: a Vikunja reparent under an unlinked local parent becomes a conflict", async () => {
      const w = await world();
      const c = link(w, { title: "C" });
      const q = link(w, { title: "Q" });
      await run(w);
      w.store.reparent(c.guid, w.store.seed(w.target, task({ title: "N" }))); // under a new line
      w.remote.edit(c.id, { parent: q.id });
      await run(w);
      const r = await run(w);
      deep(r.conflicts.map((e) => e.field), ["parent"]);
      eq(rt(w, c.id).parent, q.id, "Vikunja's move is not overwritten");
    });

    it("bj6.277: a Vikunja reparent made while the local parent line is parked is not overwritten after the unpark", async () => {
      const w = await world();
      const p = link(w, { title: "P" });
      const q = link(w, { title: "Q" });
      const c = link(w, { title: "C" }, { parentGuid: p.guid, parentId: p.id });
      await run(w);
      await w.store.park(p.guid, "duplicate", w.pair);
      w.remote.edit(c.id, { parent: q.id });
      await run(w);
      w.store.setReserved(p.guid, []); // the user removes the tag
      await run(w);
      eq(rt(w, c.id).parent, q.id, "Vikunja's move is not overwritten");
      eq(w.store.line(c.guid)?.parentGuid, q.guid, "it reaches Thymer");
    });

    it("bj6.278: a restore whose mark is stale counts stale only", async () => {
      const w = await world();
      const s = link(w, { title: "S" });
      await run(w);
      w.store.deleteLine(s.guid);
      await run(w); // the task is parked deleted, its tombstone logged
      w.store.tick(w.pair, "tombstone", true);
      const gate = w.remote.barrier("update");
      const done = run(w);
      await gate.reached(1);
      w.remote.setReserved(s.id, ["deleted"]); // parked again while the marker write waits (a field edit no longer makes it stale: thymer-todo-jdj)
      gate.resolve();
      const r = await done;
      eq(r.counts.stale, 1);
      eq(r.counts.restored, 0);
    });

    it("bj6.279: clearRebuild runs under the lease, also on an idle run, and so does the trim", async () => {
      const w = await world();
      w.store.deleteRecord(w.state);
      await w.store.ensureRecords(w.pair, { activate: true }); // Activate made the target again: rebuild is set
      await w.store.setServer(w.pair, w.config.baseUrl);
      const sv = task({ title: "S" });
      for (let i = 0; i < 501; i++) await w.store.log(w.pair, "tombstone", { guid: `g${i}`, vikunjaId: 1000 + i, side: "thymer", recordGuid: null, at: i, reason: "deleted", survivor: sv, base: null, mode: "flag" });
      /** @type {string[]} */ const seen = [];
      const holder = async () => (await w.store.lease(w.pair))?.instance;
      const clear = w.store.clearRebuild.bind(w.store);
      w.store.clearRebuild = async (pair) => { seen.push(`clear:${await holder()}`); return clear(pair); };
      const drop = w.store.dropLog.bind(w.store);
      w.store.dropLog = async (pair, kind, ids) => { seen.push(`drop:${await holder()}`); return drop(pair, kind, ids); };
      eq((await run(w)).halted, undefined);
      deep(seen, ["drop:A", "clear:A"]);
      eq((await w.store.roles(w.pair)).rebuild, false);
      eq(await w.store.lease(w.pair), null);
    });

    it("bj6.281: a flag park that finds the task moved leaves no tombstone", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      await run(w);
      w.store.deleteLine(a.guid);
      const gate = w.remote.barrier("park");
      const done = run(w);
      await gate.reached(1);
      w.remote.moveTask(a.id, 2);
      gate.resolve();
      const r = await done;
      eq(r.halted, undefined);
      eq(r.counts.parked, 0);
      eq(r.counts.stale, 1);
      eq(w.store.entries(w.pair, "tombstone").length, 0, "no tombstone of a park that did not happen");
      reset(w);
      const n = await run(w);
      eq(n.halted, undefined);
      deep(n.plan, []);
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("bj6.281: a moved park that finds the task gone from the project counts stale, not parked", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      await run(w);
      w.store.moveLine(a.guid, w.store.addRecord("C9")); // the line left the collection: its task parks "moved"
      const gate = w.remote.barrier("park");
      const done = run(w);
      await gate.reached(1);
      w.remote.moveTask(a.id, 2);
      gate.resolve();
      const r = await done;
      eq(r.halted, undefined);
      eq(r.counts.parked, 0);
      eq(r.counts.stale, 1);
    });

    it("bj6.280: a stale deleted park of a moved line leaves no tombstone", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      await run(w);
      w.remote.deleteTask(a.id);
      const gate = w.store.barrier("park");
      const done = run(w);
      await gate.reached(1);
      w.store.moveLine(a.guid, w.store.addRecord("C9"));
      gate.resolve();
      const r = await done;
      eq(r.halted, undefined);
      eq(r.counts.parked, 0);
      eq(r.counts.stale, 1);
      eq(w.store.entries(w.pair, "tombstone").length, 0, "no tombstone of a park that did not happen");
      deep(w.store.line(a.guid)?.reserved, [], "the other collection's line is not parked");
      reset(w);
      const n = await run(w);
      eq(n.halted, undefined);
      deep(n.plan, []);
      eq(w.store.writes + w.remote.writes, 0);
    });

    it("bj6.323: a cached parked task deleted after a stopped restore does not halt incremental runs", async () => {
      const w = await world({ remote: { pageSize: 1 } }); // not one page: an incremental run reads the cache
      const s = link(w, { title: "S" });
      link(w, { title: "T" });
      await run(w);
      w.remote.setReserved(s.id, ["deleted"]); // parked, its line kept: a restore stopped before the unpark (bj6.188)
      await run(w);
      assert.ok(w.deps.cache.parkedRemote.has(s.id));
      await w.store.log(w.pair, "tombstone", { guid: "gone", vikunjaId: s.id, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: "S" }), base: null, mode: "flag" });
      w.store.tick(w.pair, "tombstone", true);
      w.remote.deleteTask(s.id);
      for (let i = 0; i < 2; i++) eq((await run(w, { kind: "incremental" })).halted, undefined, `run ${i}`);
    });

    it("bj6.287: a task moved under a depth-40 new chain is nested in the same run", async () => {
      const w = await world();
      const x = link(w, { title: "X" });
      await run(w);
      /** @type {number[]} */ const ids = [];
      for (let i = 0; i <= 40; i++) ids.push(w.remote.seed(1, task({ title: `C${i}` })));
      for (let i = 0; i < 40; i++) w.remote.edit(/** @type {number} */ (ids[i]), { parent: ids[i + 1] }); // C0, the lowest ID, is the deepest
      w.remote.edit(x.id, { parent: ids[0] });
      eq((await run(w)).halted, undefined);
      eq(w.store.line(x.guid)?.parentGuid, w.store.tasks(w.pair).find((l) => l.task.title === "C0")?.guid);
      await settle(w);
      eq(rt(w, x.id).parent, ids[0]);
    });

    it("bj6.290: a trim of 120 excess tombstones reads and drops them in 3 calls", async () => {
      const w = await world();
      const a = link(w, { title: "A" });
      await run(w);
      const sv = task({ title: "S" });
      for (let i = 0; i < 620; i++) await w.store.log(w.pair, "tombstone", { guid: `g${i}`, vikunjaId: 1000 + i, side: "thymer", recordGuid: null, at: i, reason: "deleted", survivor: sv, base: null, mode: "flag" });
      w.store.edit(a.guid, { title: "A2" }); // a write: the run holds the lease, so it trims
      reset(w);
      eq((await run(w)).halted, undefined);
      eq(w.store.callCount("dropLog"), 3);
      eq(w.store.entries(w.pair, "tombstone").length, 500);
    });

    it("bj6.292: a full-run resolve of a task the listing missed sends one request", async () => {
      const w = await world();
      const x = link(w, { title: "X" });
      await run(w);
      const list = w.remote.list.bind(w.remote);
      w.remote.list = async (p, o) => { const l = await list(p, o); return { ...l, tasks: l.tasks.filter((t) => t.id !== x.id) }; }; // made after the listing
      w.remote.resetCounters();
      eq((await run(w)).halted, undefined);
      eq(w.remote.requests, 2, `the listing and one GET: ${w.remote.calls.join(",")}`);
    });

    /** A pair whose conflict row the user deleted, with the watermark past its task. @param {(w: World) => Promise<{ guid: string, id: number }>} conflict */
    async function rowDeleted(conflict) {
      const w = await world({ remote: { pageSize: 2 } });
      const y = link(w, { title: "Y" });
      link(w, { title: "Z" });
      await run(w);
      const x = await conflict(w);
      w.remote.edit(y.id, { title: "Y2" }); // a later bump: the watermark moves past the task
      await run(w);
      const [row] = w.store.entries(w.pair, "conflict");
      assert.ok(row);
      await w.store.dropLog(w.pair, "conflict", [row.id]);
      return { w, x };
    }

    it("bj6.295: a deleted conflict row of a matched pair does not stale incremental runs", async () => {
      const { w, x } = await rowDeleted(async (w) => {
        const guid = w.store.seed(w.target, task({ title: "M", description: "L" }));
        const id = w.remote.seed(1, task({ title: "M", description: "R" }));
        await run(w, { allowInitialMatch: true }); // matched with no base: the description waits as a conflict
        return { guid, id };
      });
      w.store.edit(x.guid, { title: "M2" });
      for (let i = 0; i < 2; i++) eq((await run(w, { kind: "incremental" })).counts.stale, 0, `run ${i}`);
      eq(rt(w, x.id).title, "M2");
      eq(rt(w, x.id).description, "R");
    });

    it("bj6.295: a deleted conflict row of a linked pair does not stale incremental runs", async () => {
      const { w, x } = await rowDeleted(async (w) => {
        const a = link(w, { title: "A" });
        await run(w);
        w.store.edit(a.guid, { title: "L" });
        w.remote.edit(a.id, { title: "V" });
        await run(w); // the title waits as a conflict; the base keeps "A"
        return a;
      });
      for (let i = 0; i < 2; i++) eq((await run(w, { kind: "incremental" })).counts.stale, 0, `run ${i}`);
      eq(rt(w, x.id).title, "V", "Vikunja's side is not overwritten");
    });

    it("bj6.315: a line restored into its record and deleted again is restored there again", async () => {
      const w = await world();
      const rec = w.store.addRecord(w.pair.collectionGuid);
      const s = link(w, { title: "S" }, { record: rec });
      await run(w);
      w.store.deleteLine(s.guid);
      await run(w); // its tombstone names the record, the task is parked
      w.store.tick(w.pair, "tombstone", true);
      eq((await run(w)).counts.restored, 1);
      const back = w.store.tasks(w.pair).find((l) => l.task.title === "S");
      eq(back?.recordGuid, rec);
      w.store.deleteLine(back?.guid ?? ""); // before a run lists it
      await run(w);
      deep(w.store.entries(w.pair, "tombstone").map((e) => e.entry.recordGuid), [rec]);
    });

    it("bj6.328: a known task taken as an orphan is read once, also when a second known line names it", async () => {
      const w = await world({ remote: { pageSize: 1 } }); // not one page: the run is incremental
      const a = link(w, { title: "A" });
      link(w, { title: "B" });
      await run(w);
      w.store.deleteLine(a.guid);
      w.deps.cache.knownLinks.set("older", a.id); // an older line that named the same task
      w.remote.resetCounters();
      eq((await run(w, { kind: "incremental" })).halted, undefined);
      eq(w.remote.calls.filter((c) => c === "get").length, 1);
    });

    it("bj6.329: a forgotten tombstone's old parent ID does not order its restore", async () => {
      const w = await world();
      await w.store.log(w.pair, "tombstone", { guid: "f", vikunjaId: 0, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: "F", parent: 7 }), base: null, mode: "flag" });
      await w.store.log(w.pair, "tombstone", { guid: "r", vikunjaId: 7, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: "R" }), base: null, mode: "flag" });
      w.store.tick(w.pair, "tombstone", true);
      const r = await run(w, { mode: "dry" });
      deep((r.plan ?? []).map((p) => p.title), ["F", "R"]);
    });

    it("thymer-todo-cuwv: two tombstones that name each other as parent still restore", async () => {
      const w = await world();
      for (const [guid, vikunjaId, parent] of /** @type {const} */ ([["x", 501, 502], ["y", 502, 501]]))
        await w.store.log(w.pair, "tombstone", { guid, vikunjaId, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: guid, parent }), base: null, mode: "flag" });
      w.store.tick(w.pair, "tombstone", true);
      eq((await run(w)).halted, undefined);
      deep(w.store.tasks(w.pair).map((l) => l.task.title).sort(), ["x", "y"]);
      eq(w.remote.tasks(1).length, 2);
      eq(w.store.entries(w.pair, "tombstone").length, 0);
    });

    it("bj6.283: a tag that is no label stays on the line and is not sent", async () => {
      const w = await world();
      const g = w.store.seed(w.target, task({ title: "A", labels: ["a_b", "x"] }));
      eq((await run(w)).halted, undefined);
      deep(rt(w, /** @type {number} */ (w.store.line(g)?.meta?.vikunjaId)).labels, ["x"]);
      deep(lt(w, g).labels, ["a_b", "x"]);
      await settle(w);
    });

    it("bj6.317: normalize reads exactly 12:00 UTC and the zero date", () => {
      const due = (/** @type {string} */ s) => normalize({ due: s }).due;
      eq(due("2026-07-15T12:00:00Z"), "2026-07-15");
      eq(due("2026-07-15T12:00:00.000Z"), "2026-07-15");
      eq(due("2026-07-15T14:00:00+02:00"), "2026-07-15");
      eq(due("2026-07-15T12:00:01Z"), "2026-07-15T12:00:01Z");
      eq(due("2026-07-15T00:00:00Z"), "2026-07-15T00:00:00Z");
      eq(due("2026-07-15"), "2026-07-15");
      eq(normalize({ start: "0001-01-01T00:00:00Z" }).start, null);
    });
  });
});

describe("thymer-todo-jb2: the fakes answer as the adapters do", () => {
  it("rebuild needs every target record to carry it, as rolesOf in thymer.js", async () => {
    const w = await world();
    await w.store.ensureRecords({ ...w.pair, id: "p2", collectionGuid: "C2" }, { activate: true });
    eq((await w.store.roles({ ...w.pair, collectionGuid: "C2" })).rebuild, true);
    w.store.addRecord("C2", "target");
    eq((await w.store.roles({ ...w.pair, collectionGuid: "C2" })).rebuild, false);
  });

  it("thymer-todo-ljr: an entry in a second log record is read, picked and forgotten", async () => {
    const w = await world();
    const conflicts = w.store.seedEntry(w.store.addRecord("C1", "conflicts"), "conflict", { guid: "g", vikunjaId: 1 });
    const tombstones = w.store.seedEntry(w.store.addRecord("C1", "tombstones"), "tombstone", { guid: "g", vikunjaId: 1 });
    await w.store.pick(w.pair, "conflict", conflicts);
    deep((await w.store.readLog(w.pair, "conflict")).map((e) => e.id), [conflicts]);
    await w.store.forgetLinks(w.pair);
    deep(await w.store.readLog(w.pair, "conflict"), []);
    deep((await w.store.readLog(w.pair, "tombstone")).map((e) => [e.id, e.entry.vikunjaId]), [[tombstones, 0]]);
  });

  it("an incremental listing of exactly one full page is one page", async () => {
    const remote = fakeRemote({ pageSize: 2 });
    remote.seed(1, task());
    remote.seed(1, task());
    eq((await remote.list(1, { since: "2020-01-01T00:00:00Z" })).onePage, true);
  });
});

storeContract("fakeStore", async (opts = {}) => {
  const store = fakeStore();
  /** @type {Pair} */
  const pair = { id: "p", collectionGuid: "C1", projectId: 1, deleteMode: "flag", prefer: "none", active: true };
  await store.ensureRecords(pair, opts.noTarget ? {} : { activate: true });
  return {
    store, pair,
    away: async (guid, where) => store.moveLine(guid, where === "log" ? /** @type {string} */ ((await store.roles(pair)).tombstones[0]) : store.addRecord("C9")),
  };
});
remoteContract("fakeRemote", async () => ({ remote: fakeRemote(), projectId: 1 }));

describe("round G review", () => {
  it("bj6.336: a stored or configured old spelling of the address is no moved server", async () => {
    const w = await world();
    await w.store.setServer(w.pair, "HTTPS://V.Example:443/");
    eq((await run(w)).halted, undefined);
    w.config.baseUrl = "https://V.EXAMPLE/";
    eq((await run(w)).halted, undefined);
    w.config.baseUrl = "https://v.example";
    await w.store.setServer(w.pair, "https://v.example/other");
    eq((await run(w)).halted, "server");
  });

  it("bj6.338: a child of an unlinked parent line costs a read only when it changed", async () => {
    const w = await world({ remote: { pageSize: 1 } });
    const p = w.store.seed(w.target, task({ title: "P" }), { reserved: ["unmatched"] });
    const c = link(w, { title: "C" }, { parentGuid: p });
    link(w, { title: "D" }); // the later bump: the watermark is above C
    await run(w);
    const gets = async () => {
      w.remote.resetCounters();
      eq((await run(w, { kind: "incremental" })).halted, undefined);
      return w.remote.calls.filter((x) => x === "get").length;
    };
    eq(await gets(), 0);
    w.store.edit(c.guid, { title: "C2" });
    eq(await gets(), 1);
    eq(rt(w, c.id).title, "C2");
  });

  it("bj6.338: the parent in the base does not count while the parent line has no link", async () => {
    const w = await world({ remote: { pageSize: 1 } });
    const q = link(w, { title: "Q" });
    const p = w.store.seed(w.target, task({ title: "P" }), { reserved: ["unmatched"] });
    link(w, { title: "C" }, { parentGuid: p, parentId: q.id });
    link(w, { title: "D" }); // the later bump: the watermark is above C
    await run(w);
    w.remote.resetCounters();
    eq((await run(w, { kind: "incremental" })).halted, undefined);
    eq(w.remote.calls.filter((x) => x === "get").length, 0);
  });

  it("bj6.338: a line moved under another linked parent is still read", async () => {
    const w = await world({ remote: { pageSize: 1 } });
    const p = link(w, { title: "P" });
    const q = link(w, { title: "Q" });
    const c = link(w, { title: "C" }, { parentGuid: p.guid, parentId: p.id });
    link(w, { title: "D" }); // the later bump: the watermark is above C
    await run(w);
    eq(await w.store.update(c.guid, {}, normalize(lt(w, c.guid)), q.guid, w.pair), "done");
    w.remote.resetCounters();
    eq((await run(w, { kind: "incremental" })).halted, undefined);
    eq(w.remote.calls.filter((x) => x === "get").length, 1);
    eq(rt(w, c.id).parent, q.id);
  });

  it("bj6.339: the fakes treat a label that is no hashtag as the adapters do", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "A", labels: ["a_b", "x"] }));
    const seen = (await w.remote.get(id)).task;
    deep(seen.labels, ["x"]);
    eq(await w.remote.update(id, { labels: ["y"] }, seen), "done");
    deep(rt(w, id).labels, ["y", "a_b"]);
    const g = w.store.seed(w.target, task({ title: "A", labels: ["a_b", "x"] }));
    eq(await w.store.update(g, { labels: ["y"] }, normalize(lt(w, g)), undefined, w.pair), "done");
    deep(lt(w, g).labels, ["y", "a_b"]);
  });
});

describe("Attachments (thymer-todo-7r3)", () => {
  const BIG = 20 * 1024 * 1024 + 1;
  /** @param {World} w @param {number} id */
  const names = (w, id) => w.remote.attachments(id).map((a) => a[1]);
  /** @param {World} w @param {string} guid */
  const stamps = (w, guid) => w.store.fileLines(guid).map((f) => f[1]);

  it("both ways: an attachment becomes a file line and a file line an attachment; the next run writes nothing", async () => {
    const w = await world();
    const a = link(w);
    const up = w.remote.addAttachment(a.id, "v.txt", "from vikunja");
    w.store.addFileLine(a.guid, "t.txt", "from thymer");
    const r = await run(w);
    deep([r.halted, r.errors, r.counts.attached], [undefined, [], 2]);
    deep(names(w, a.id), ["v.txt", "t.txt"]);
    const own = /** @type {number} */ (w.remote.attachments(a.id)[1]?.[0]);
    deep(w.store.fileLines(a.guid), [["t.txt", own], ["v.txt", up]]);
    deep(w.store.line(a.guid)?.known, { vid: a.id, ids: [up, own].sort((x, y) => x - y), at: w.box.t });
    await settle(w);
  });

  it("a task that is new on either side carries its files in the same run", async () => {
    const w = await world();
    const id = w.remote.seed(1, task({ title: "R" }));
    w.remote.addAttachment(id, "r.txt", "r");
    const g = w.store.seed(w.target, task({ title: "L" }));
    w.store.addFileLine(g, "l.txt", "l");
    await run(w);
    const made = w.store.tasks(w.pair).find((l) => l.task.title === "R");
    deep(w.store.fileLines(/** @type {string} */ (made?.guid)).map((f) => f[0]), ["r.txt"]);
    deep(names(w, /** @type {number} */ (w.store.line(g)?.meta?.vikunjaId)), ["l.txt"]);
    await settle(w);
  });

  it("thymer-todo-hrm: same-named files are claimed by content with one download per attachment", async () => {
    const w = await world();
    const a = link(w);
    const texts = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, "0"));
    const ids = texts.map((t) => w.remote.addAttachment(a.id, "f.txt", t));
    for (const t of [...texts].reverse()) w.store.addFileLine(a.guid, "f.txt", t);
    reset(w);
    const r = await run(w);
    deep([r.errors, w.remote.calls.filter((c) => c === "download").length, w.remote.attachments(a.id).length], [[], 20, 20]);
    deep([...stamps(w, a.guid)].sort((x, y) => /** @type {number} */ (x) - /** @type {number} */ (y)), ids);
  });

  it("thymer-todo-5ce: the attachments seen of a task whose link is gone leave the cache", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    const b = link(w, { title: "B" });
    w.remote.addAttachment(a.id, "a.txt", "a");
    w.remote.addAttachment(b.id, "b.txt", "b");
    await run(w);
    const vids = () => [...w.deps.cache.seen].map((k) => Number(k.split(":")[0])).sort();
    deep(vids(), [a.id, b.id].sort());
    const held = `t:${w.store.line(b.guid)?.files?.[0]?.blob}`; // the blob of b's file line
    for (const k of [`v:${a.id}:9`, `v:${b.id}:9`, "t:blob", held]) w.deps.cache.oversize.add(k); // found too big when moved
    for (const k of [`v:${a.id}:9`, `v:${b.id}:9`, "t:f:blob"]) w.deps.cache.digests.set(k, "d"); // read once (thymer-todo-4is)
    w.remote.deleteTask(a.id);
    await run(w);
    deep([vids(), [...w.deps.cache.oversize]], [[b.id], [`v:${b.id}:9`, held]]); // no file line holds blob "blob" (thymer-todo-7ux)
    deep([...w.deps.cache.digests.keys()], [`v:${b.id}:9`]);
  });

  it("thymer-todo-hrm: a file and an attachment that cannot be read are not alike", async () => {
    const w = await world();
    const a = link(w);
    w.remote.addAttachment(a.id, "f.txt", "abc");
    w.store.addFileLine(a.guid, "f.txt", "xyz");
    const store = Object.create(w.store, { readFile: { value: async () => null } });
    const remote = Object.create(w.remote, { download: { value: async () => null } });
    await run(w, {}, w.pair, { ...w.deps, store, remote });
    deep(stamps(w, a.guid), [null]);
  });

  it("thymer-todo-7y1: no file comes down from a task moved to another project since the plan", async () => {
    const w = await world();
    const a = link(w);
    w.remote.addAttachment(a.id, "v.txt", "from vikunja");
    const download = w.remote.download;
    w.remote.download = async (taskId, fileId, projectId) => {
      /** @type {any} */ (w.remote.row(a.id)).projectId = 2;
      return download(taskId, fileId, projectId);
    };
    const r = await run(w);
    deep([r.errors, r.counts.attached, r.counts.stale, w.store.fileLines(a.guid)], [[], 0, 1, []]);
  });

  it("rule 1: a task that was not read keeps its lines; only a read says an attachment is gone", async () => {
    const w = await world({ pair: { deleteMode: "delete" }, remote: { pageSize: 1 } }); // more than a page: incremental runs list changes only
    const a = link(w, { title: "A" });
    link(w, { title: "B" });
    const f = w.remote.addAttachment(a.id, "v.txt", "v");
    await run(w);
    w.remote.removeAttachment(a.id, f);
    reset(w);
    await run(w, { kind: "incremental" });
    deep([w.remote.calls.filter((c) => c === "get").length, stamps(w, a.guid)], [0, [f]]);
    await run(w);
    deep(w.store.fileLines(a.guid), []);
  });

  it("rule 1: a task with a new file line that is not listed is read once to plan, and the file goes up", async () => {
    const w = await world({ remote: { pageSize: 1 } });
    const a = link(w, { title: "A" });
    link(w, { title: "B" });
    await run(w);
    w.store.addFileLine(a.guid, "t.txt", "t");
    reset(w);
    await run(w, { kind: "incremental" });
    deep([w.remote.calls.filter((c) => c === "get").length, names(w, a.id)], [2, ["t.txt"]]); // and once under the lease before the upload (thymer-todo-wie)
  });

  it("rule 2: known ids stored for another task count for nothing, so nothing is deleted", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w);
    const f = w.remote.addAttachment(a.id, "v.txt", "v");
    /** @type {any} */ (w.store.line(a.guid)).known = { vid: a.id + 100, ids: [f] };
    await run(w);
    deep([names(w, a.id), stamps(w, a.guid)], [["v.txt"], [f]]);
  });

  it("rule 3: a file line moved to another task goes up there and stays, also in delete mode", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w, { title: "A" });
    const b = link(w, { title: "B" });
    const f = w.remote.addAttachment(a.id, "v.txt", "v");
    await run(w);
    const line = /** @type {string} */ (w.store.line(a.guid)?.files?.[0]?.guid);
    w.store.moveFileLine(line, b.guid);
    const r = await run(w);
    deep([r.errors, names(w, b.id)], [[], ["v.txt"]]);
    const own = w.remote.attachments(b.id)[0]?.[0];
    assert.notEqual(own, f);
    deep([w.store.fileLines(b.guid), names(w, a.id)], [[["v.txt", own]], []]);
    await settle(w);
  });

  it("rule 4: a stop between the upload and its stamp does not upload twice", async () => {
    const w = await world();
    const a = link(w);
    w.store.addFileLine(a.guid, "t.txt", "t");
    w.store.fault({ op: "stampFile", error: "server" });
    eq((await run(w)).halted, "error");
    w.store.fault(null);
    w.box.t += 200_000;
    await run(w);
    deep([names(w, a.id), stamps(w, a.guid)], [["t.txt"], [w.remote.attachments(a.id)[0]?.[0]]]);
  });

  it("rule 4: a line that lost its stamp claims its attachment before anything is deleted", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w);
    const f = w.remote.addAttachment(a.id, "v.txt", "same");
    await run(w);
    w.store.deleteFileLine(/** @type {string} */ (w.store.line(a.guid)?.files?.[0]?.guid));
    w.store.addFileLine(a.guid, "v.txt", "same");
    reset(w);
    await run(w);
    deep([names(w, a.id), stamps(w, a.guid), w.remote.calls.filter((c) => c === "attach" || c === "detach")], [["v.txt"], [f], []]);
  });

  it("thymer-todo-mmu: a device that has the known set but not yet the file line deletes nothing; after the grace time it does", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w);
    const f = w.remote.addAttachment(a.id, "v.txt", "v");
    await run(w); // device A makes the line and the known set
    const line = /** @type {any} */ (w.store.line(a.guid));
    const lines = line.files;
    const b = { ...w.deps, cache: newCache(), instance: "B" };
    line.files = []; // device B: the known set has arrived, the line not yet
    const early = await run(w, {}, w.pair, b);
    deep([early.errors, names(w, a.id)], [[], ["v.txt"]]);
    line.files = lines; // the line arrives
    await run(w);
    await run(w, {}, w.pair, b);
    deep([names(w, a.id), stamps(w, a.guid)], [["v.txt"], [f]]);
    line.files = []; // deleted, and device B never saw it go
    const c = { ...w.deps, cache: newCache(), instance: "C" };
    await run(w, {}, w.pair, c);
    deep(names(w, a.id), ["v.txt"]);
    w.box.t += ORPHAN_GRACE_MS;
    await run(w, {}, w.pair, c);
    deep(names(w, a.id), []);
  });

  for (const other of [true, false]) {
    it(`thymer-todo-awh: a Thymer upload that outlasts the lease makes no line${other ? ", with another device holding it" : ""}`, async () => {
      const w = await world();
      const a = link(w);
      w.remote.addAttachment(a.id, "v.txt", "v");
      const gate = w.store.barrier("addFile"); // the upload: the file line comes after it
      const done = run(w);
      await gate.reached(1);
      w.box.t += 200_000; // longer than the lease
      if (other) await w.store.setLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
      gate.resolve();
      deep([(await done).halted, w.store.fileLines(a.guid)], ["lease", []]);
    });
  }

  it("thymer-todo-dow: a file found too big only when moved is not moved again in this load, on either side", async () => {
    const w = await world();
    const a = link(w);
    const huge = "x".repeat(BIG);
    w.remote.addAttachment(a.id, "big.bin", huge, { size: 1 }); // the row states 1 byte
    w.store.addFileLine(a.guid, "huge.bin", huge, { size: 1 });
    reset(w);
    const r = await run(w);
    deep([r.halted, r.errors, w.remote.calls.filter((c) => c === "download"), w.store.calls.filter((c) => c === "readFile").length], [undefined, [], ["download"], 1]);
    deep(r.warnings?.map((t) => /over 20 MB.*(big\.bin|huge\.bin)/.test(t)), [true, true]);
    reset(w);
    await run(w);
    deep([w.remote.calls.filter((c) => c === "download"), w.store.calls.filter((c) => c === "readFile"), w.store.fileLines(a.guid), w.store.line(a.guid)?.known], [[], [], [["huge.bin", null]], undefined]);
  });

  it("4is: a dry run and its apply download each attachment once", async () => {
    const w = await world();
    const a = link(w);
    w.remote.addAttachment(a.id, "f.txt", "same");
    w.store.addFileLine(a.guid, "f.txt", "same"); // an unlinked file of the same name: the plan compares the bytes
    reset(w);
    await run(w, { mode: "dry" });
    await run(w);
    deep([w.remote.calls.filter((c) => c === "download").length, w.store.calls.filter((c) => c === "readFile").length], [1, 1]);
    deep([stamps(w, a.guid), w.remote.attachments(a.id).length], [[w.remote.attachments(a.id)[0]?.[0]], 1]); // claimed, not uploaded again
  });

  it("thymer-todo-bm8: a file of the same name and size but other content is no claim: both files reach both sides", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w);
    w.remote.addAttachment(a.id, "report.txt", "BBB");
    w.store.addFileLine(a.guid, "report.txt", "AAA");
    await run(w);
    const text = async (/** @type {number} */ id) => new TextDecoder().decode(/** @type {ArrayBuffer} */ (await w.remote.download(a.id, id)));
    const there = await Promise.all(w.remote.attachments(a.id).map(([id]) => text(/** @type {number} */ (id))));
    const here = await Promise.all((w.store.line(a.guid)?.files ?? []).map(async (f) => new TextDecoder().decode((await w.store.readFile(f.guid))?.data)));
    deep([there.sort(), here.sort()], [["AAA", "BBB"], ["AAA", "BBB"]]);
    await settle(w);
  });

  for (const stated of [BIG, 3]) {
    it(`thymer-todo-5w8: a replacement that cannot go up keeps the attachment it replaces, in delete mode (${stated === BIG ? "stated" : "found"} too big)`, async () => {
      const w = await world({ pair: { deleteMode: "delete" } });
      const a = link(w);
      w.remote.addAttachment(a.id, "report.txt", "old");
      await run(w);
      const line = /** @type {any} */ (w.store.line(a.guid)).files[0];
      // the user puts another file on the line; the stamp still names the old one
      Object.assign(line, { name: "report.txt", size: stated, data: new TextEncoder().encode("x".repeat(BIG)).buffer, blob: "replaced" });
      await run(w);
      await run(w);
      deep(names(w, a.id), ["report.txt"]);
      Object.assign(line, { name: "new.txt", size: 3, data: new TextEncoder().encode("new").buffer, blob: "small" }); // a file that fits replaces it in one run
      await run(w);
      deep(names(w, a.id), ["new.txt"]);
    });
  }

  /** Device B, which waits before it takes the lease, so its plan is made before device A's run (thymer-todo-zr8). @param {World} w @param {Partial<Deps>} [over] */
  const paused = (w, over = {}) => {
    /** @type {() => void} */ let arrived = () => {};
    /** @type {() => void} */ let go = () => {};
    const reached = new Promise((r) => (arrived = () => r(undefined)));
    const open = new Promise((r) => (go = () => r(undefined)));
    const store = Object.create(w.store, { lease: { value: async (/** @type {Pair} */ p) => (arrived(), await open, w.store.lease(p)) } });
    return { done: run(w, {}, w.pair, { ...w.deps, instance: "B", cache: newCache(), ...over, store }), reached, go };
  };

  it("thymer-todo-zr8: a file plan made before another device wrote is checked again under the lease: no file goes either way twice", async () => {
    const w = await world();
    const a = link(w);
    w.remote.addAttachment(a.id, "report.txt", "OLD");
    w.store.addFileLine(a.guid, "report.txt", "NEW");
    const b = paused(w);
    await b.reached;
    eq((await run(w)).counts.attached, 2); // device A moves both files
    b.go();
    const r = await b.done;
    deep([r.halted, r.errors, names(w, a.id), w.store.fileLines(a.guid).length], [undefined, [], ["report.txt", "report.txt"], 2]);
  });

  it("thymer-todo-zr8: a claim planned before another device uploaded the line stamps nothing", async () => {
    const w = await world();
    const a = link(w);
    const f = w.remote.addAttachment(a.id, "report.txt", "same");
    w.store.addFileLine(a.guid, "report.txt", "same");
    const b = paused(w);
    await b.reached;
    w.remote.removeAttachment(a.id, f); // the user deletes the attachment: device A uploads the line
    await run(w);
    const up = w.remote.attachments(a.id)[0]?.[0];
    b.go();
    eq((await b.done).errors.length, 0);
    deep(w.store.fileLines(a.guid), [["report.txt", up]]);
  });

  it("thymer-todo-zr8: a deletion planned before another device claimed the attachment for a new line deletes nothing, in delete mode", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w);
    const f = w.remote.addAttachment(a.id, "v.txt", "same");
    await run(w);
    const cache = newCache();
    await run(w, {}, w.pair, { ...w.deps, instance: "B", cache }); // device B sees the line
    w.store.deleteFileLine(/** @type {string} */ (w.store.line(a.guid)?.files?.[0]?.guid));
    const b = paused(w, { cache });
    await b.reached;
    w.store.addFileLine(a.guid, "v.txt", "same"); // the user puts the file back
    await run(w); // device A claims the attachment for the new line
    deep(stamps(w, a.guid), [f]);
    b.go();
    eq((await b.done).errors.length, 0);
    await run(w);
    deep([names(w, a.id), stamps(w, a.guid)], [["v.txt"], [f]]);
  });

  it("thymer-todo-57b: a known set planned before another device wrote keeps that device's IDs, so a deleted line stays deleted", async () => {
    const w = await world();
    const a = link(w);
    const f = w.remote.addAttachment(a.id, "v.txt", "v");
    await run(w);
    /** @type {any} */ (w.store.line(a.guid)).known = { vid: a.id, ids: [f, 999], at: w.box.t }; // 999: gone, so device B's plan drops it
    w.remote.addAttachment(a.id, "w.txt", "w");
    const b = paused(w);
    await b.reached;
    await run(w); // device A makes the line of w.txt and remembers it
    b.go();
    eq((await b.done).errors.length, 0);
    const line = /** @type {any} */ (w.store.line(a.guid)).files.find((/** @type {any} */ x) => x.name === "w.txt");
    w.store.deleteFileLine(line.guid);
    await run(w);
    deep(w.store.fileLines(a.guid).map((x) => x[0]), ["v.txt"]);
  });

  /** A promise and the call that settles it. */
  const signal = () => {
    /** @type {() => void} */ let fire = () => {};
    const p = new Promise((r) => (fire = () => r(undefined)));
    return { p, fire };
  };

  it("thymer-todo-wie: a Vikunja upload that outlasts the lease stamps no line; the next run claims it and uploads nothing again", async () => {
    const w = await world();
    const a = link(w);
    w.store.addFileLine(a.guid, "t.txt", "t");
    const [landed, wake] = [signal(), signal()];
    const remote = Object.create(w.remote, { attach: { value: async (/** @type {any[]} */ ...x) => { const id = await w.remote.attach(...(/** @type {[any, any, any]} */ (x))); landed.fire(); await wake.p; return id; } } });
    const done = run(w, {}, w.pair, { ...w.deps, remote });
    await landed.p;
    w.box.t += 200_000; // longer than the lease
    await w.store.setLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
    wake.fire();
    deep([(await done).halted, stamps(w, a.guid)], ["lease", [null]]);
    w.box.t += 200_000;
    await run(w);
    deep([names(w, a.id), stamps(w, a.guid)], [["t.txt"], [w.remote.attachments(a.id)[0]?.[0]]]);
  });

  it("thymer-todo-hlx: a Thymer upload that outlasts the lease stores no known set after it", async () => {
    const w = await world();
    const a = link(w);
    await run(w);
    w.remote.addAttachment(a.id, "v.txt", "v");
    const [landed, wake] = [signal(), signal()];
    const store = Object.create(w.store, { addFile: { value: async (/** @type {any[]} */ ...v) => { const r = await w.store.addFile(...(/** @type {[any, any, any, any]} */ (v))); landed.fire(); await wake.p; return r; } } });
    const done = run(w, {}, w.pair, { ...w.deps, store });
    await landed.p;
    w.box.t += 200_000; // longer than the lease
    await w.store.setLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
    wake.fire();
    deep([(await done).halted, w.store.line(a.guid)?.known], ["lease", undefined]);
  });

  it("thymer-todo-hlx: a Vikunja update whose answer outlasts the lease writes no link after it", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    await run(w);
    const meta = w.store.line(a.guid)?.meta;
    w.store.edit(a.guid, { title: "B" });
    w.remote.afterWrite = () => {
      w.remote.afterWrite = null;
      w.box.t += 200_000; // the answer comes after the lease ran out, and another device took it
      void w.store.setLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
    };
    const r = await run(w);
    deep([r.halted, w.remote.row(a.id)?.task.title, w.store.line(a.guid)?.meta], ["lease", "B", meta]);
  });

  it("thymer-todo-hlx: a Vikunja call that outlasts the lease deletes no file line and stores no known set after it", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w);
    const x = w.remote.addAttachment(a.id, "x.txt", "x");
    w.remote.addAttachment(a.id, "y.txt", "y");
    await run(w);
    const known = w.store.line(a.guid)?.known;
    w.remote.removeAttachment(a.id, x); // its line goes
    w.store.deleteFileLine(/** @type {string} */ (w.store.line(a.guid)?.files?.find((f) => f.name === "y.txt")?.guid)); // its attachment goes
    const [landed, wake] = [signal(), signal()];
    const remote = Object.create(w.remote, { detach: { value: async (/** @type {any[]} */ ...v) => { const r = await w.remote.detach(...(/** @type {[any, any, any]} */ (v))); landed.fire(); await wake.p; return r; } } });
    const done = run(w, {}, w.pair, { ...w.deps, remote });
    await landed.p;
    w.box.t += 200_000; // longer than the lease
    await w.store.setLease(w.pair, { instance: "B", until: w.box.t + 120_000 });
    wake.fire();
    deep([(await done).halted, w.store.fileLines(a.guid).map((f) => f[0]), w.store.line(a.guid)?.known], ["lease", ["x.txt"], known]);
  });

  for (const n of [1, 2]) it(`thymer-todo-wie: a device that planned before another device's late upload landed claims that upload under the lease, for one of ${n} equal lines`, async () => {
    const w = await world();
    const a = link(w);
    for (let i = 0; i < n; i++) w.store.addFileLine(a.guid, "t.txt", "t");
    const all = Array(n).fill("t.txt");
    const [started, go, landed, wake] = [signal(), signal(), signal(), signal()];
    const remote = Object.create(w.remote, { attach: { value: async (/** @type {any[]} */ ...x) => {
      started.fire();
      await go.p;
      const id = await w.remote.attach(...(/** @type {[any, any, any]} */ (x)));
      landed.fire();
      await wake.p;
      return id;
    } } });
    const da = run(w, {}, w.pair, { ...w.deps, remote }); // device A holds the lease, its upload under way
    await started.p;
    const b = paused(w, { now: () => w.box.t + 200_000 }); // device B plans, no attachment yet; device A sleeps past its lease
    await b.reached;
    go.fire();
    await landed.p;
    b.go();
    deep([(await b.done).halted, (await b.done).errors, names(w, a.id)], [undefined, [], all]);
    w.box.t += 200_000;
    wake.fire();
    eq((await da).halted, "lease");
    deep([names(w, a.id), stamps(w, a.guid)], [all, w.remote.attachments(a.id).map((x) => x[0])]);
  });

  for (const deleteMode of /** @type {const} */ (["delete", "flag"])) {
    it(`rule 5: a deleted file line, ${deleteMode} mode`, async () => {
      const w = await world({ pair: { deleteMode } });
      const a = link(w);
      const f = w.remote.addAttachment(a.id, "v.txt", "v");
      await run(w);
      deep(stamps(w, a.guid), [f]);
      w.store.deleteFileLine(/** @type {string} */ (w.store.line(a.guid)?.files?.[0]?.guid));
      await run(w);
      await run(w);
      deep([names(w, a.id), w.store.fileLines(a.guid)], [deleteMode === "delete" ? [] : ["v.txt"], []]);
      await settle(w);
    });

    it(`rule 5: a deleted attachment, ${deleteMode} mode`, async () => {
      const w = await world({ pair: { deleteMode } });
      const a = link(w);
      const f = w.remote.addAttachment(a.id, "v.txt", "v");
      await run(w);
      deep(stamps(w, a.guid), [f]);
      w.remote.removeAttachment(a.id, f);
      await run(w);
      await run(w);
      deep([names(w, a.id), stamps(w, a.guid)], [[], deleteMode === "delete" ? [] : [f]]);
      await settle(w);
    });
  }

  it("rule 6: attachment writes are planned; a dry run writes nothing and many deletions trip the breaker", async () => {
    const w = await world({ pair: { deleteMode: "delete" } });
    const a = link(w);
    for (let i = 0; i < 4; i++) w.remote.addAttachment(a.id, `v${i}.txt`, `v${i}`);
    reset(w);
    const dry = await run(w, { mode: "dry" });
    deep(dry.plan?.map((p) => `${p.op} ${p.side}`), Array(4).fill("create thymer"));
    deep([w.store.writes, w.remote.writes, w.remote.calls.includes("download")], [0, 0, false]);
    await run(w);
    for (const f of [.../** @type {any} */ (w.store.line(a.guid)).files]) w.store.deleteFileLine(f.guid);
    const stopped = await run(w);
    deep([stopped.halted, stopped.breaker?.map((p) => `${p.op} ${p.side}`), names(w, a.id).length], ["breaker", Array(4).fill("delete vikunja"), 4]);
    await run(w, { confirmBreaker: true });
    deep(names(w, a.id), []);
    for (let i = 0; i < 4; i++) w.remote.addAttachment(a.id, `u${i}.txt`, `u${i}`);
    await run(w);
    for (const [id] of w.remote.attachments(a.id)) w.remote.removeAttachment(a.id, /** @type {number} */ (id));
    const lines = await run(w);
    deep([lines.halted, lines.breaker?.map((p) => `${p.op} ${p.side}`), w.store.fileLines(a.guid).length], ["breaker", Array(4).fill("delete thymer"), 4]);
  });

  it("rule 10: a token without attachment rights stops attachment calls only, and is told once", async () => {
    const w = await world();
    const a = link(w, { title: "A" });
    const b = link(w, { title: "B" });
    w.remote.addAttachment(a.id, "a.txt", "a");
    w.remote.addAttachment(b.id, "b.txt", "b");
    w.remote.edit(a.id, { title: "A2" });
    w.remote.fault({ op: "download", error: "auth" });
    reset(w);
    const r = await run(w);
    deep([r.halted, r.errors, lt(w, a.guid).title, w.remote.calls.filter((c) => c === "download").length], [undefined, [], "A2", 1]);
    eq(r.warnings?.length, 1);
    assert.match(r.warnings?.[0] ?? "", /token/);
    eq((await run(w)).warnings, undefined);
    deep(w.store.fileLines(a.guid), []);
  });

  it("rule 11: a file over 20 MB is not moved, not remembered, and told once", async () => {
    const w = await world();
    const a = link(w);
    w.remote.addAttachment(a.id, "big.bin", "x", { size: BIG });
    w.store.addFileLine(a.guid, "huge.bin", "y", { size: BIG });
    reset(w);
    const r = await run(w);
    deep([w.remote.calls.filter((c) => ["download", "attach"].includes(c)), w.store.line(a.guid)?.known], [[], undefined]);
    deep(r.warnings?.map((t) => /over 20 MB.*(big\.bin|huge\.bin)/.test(t)), [true, true]);
    eq((await run(w)).warnings, undefined);
  });
});
