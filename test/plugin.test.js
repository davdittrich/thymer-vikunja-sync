// @ts-check
// plugin.js in node: AppPlugin, document and localStorage are stubbed so the module loads
// and its scheduling, status and Activate logic run against a counting fetch stub.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, describe, test } from "node:test";
import * as engine from "../src/engine.js";
import { newCache, sync } from "../src/engine.js";
import { fakeRemote, fakeStore, task } from "./fakes.js";

const g = /** @type {any} */ (globalThis);
/** @type {Map<string, string>} */ let store = new Map();
const own = (/** @type {string} */ k, /** @type {unknown} */ value) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
own("AppPlugin", class {});
// Web Locks in memory: Node 20.19, the floor in package.json, has no navigator (thymer-todo-b1m).
/** @type {Map<string, Promise<void>>} */ const heldLocks = new Map();
own("navigator", {
  locks: {
    /** @param {string} name @param {any} a options or the callback @param {any} [b] */
    async request(name, a, b) {
      const [o, cb] = b ? [a, b] : [{}, a];
      while (heldLocks.has(name)) {
        if (o.ifAvailable) return cb(null);
        await heldLocks.get(name);
      }
      let free = () => {};
      heldLocks.set(name, new Promise((r) => (free = () => r())));
      try {
        return await cb({ name });
      } finally {
        heldLocks.delete(name);
        free();
      }
    },
  },
});
/** DOM stub for h(): an element is { tag, children, append, replaceChildren }; Object.assign adds the props. @returns {any} */
const createElement = (/** @type {string} */ tag) => ({
  tag,
  children: /** @type {any[]} */ ([]),
  append(/** @type {any[]} */ ...k) { this.children.push(...k); },
  replaceChildren(/** @type {any[]} */ ...k) { this.children = k; },
});
own("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, createElement });
/** @returns {any[]} every element under `el`, `el` first */
const nodes = (/** @type {any} */ el) => (typeof el === "string" ? [] : [el, ...el.children.flatMap(nodes)]);
const tick = () => new Promise((r) => setTimeout(r, 0));
/** @returns {any} a settings root stub */
const settingsRoot = () => ({ children: /** @type {any[]} */ ([]), isConnected: true, replaceChildren(/** @type {any[]} */ ...k) { this.children = k; } });
own("localStorage", {
  getItem: (/** @type {string} */ k) => store.get(k) ?? null,
  setItem: (/** @type {string} */ k, /** @type {string} */ v) => void store.set(k, String(v)),
  removeItem: (/** @type {string} */ k) => void store.delete(k),
});

const { DEFAULTS, Plugin } = await import("../plugin.js");

const AUTH_KEY = "davdittrich.vikunja-sync.auth";
const TOKEN = "s3cr3t-token";
/** @typedef {import("../src/engine.js").Pair} Pair */
/** @param {string} id @returns {Pair} */
const pair = (id, projectId = 7) => ({ id, collectionGuid: `c-${id}`, projectId, deleteMode: "flag", prefer: "none", active: true });

/** @type {string[]} */ let requests;
/** @type {any[]} */ let toasts;
/** @type {(url: string) => Response} */ let answer;

beforeEach(() => {
  store = new Map([[AUTH_KEY, JSON.stringify({ baseUrl: "https://vikunja.example", token: TOKEN })]]);
  requests = [];
  toasts = [];
  answer = () => new Response("{}", { status: 401 });
  own("fetch", async (/** @type {string} */ url) => {
    requests.push(String(url));
    return answer(String(url));
  });
});

/** @param {Pair[]} pairs @returns {any} A Plugin; typed loose because the test replaces members. */
function make(pairs) {
  const p = /** @type {any} */ (new Plugin());
  p.cfg = { baseUrl: "https://vikunja.example", intervalMinutes: 5, fullMinutes: 60, pairs };
  p.ui = { addToaster: (/** @type {any} */ t) => (toasts.push(t), { destroy() {} }) };
  p.instance = "A";
  p.sleep = async () => {}; // the lease confirmation wait of the server question (bj6.266)
  return p;
}

/** A stub store's `read`, from its own `roles` and `list`, as the adapter's one scan answers both. @this {any} @param {Pair} pair */
async function read(pair) {
  return { roles: await this.roles(pair), lines: await this.list(pair) };
}

/** A run body that sends one request and reports the engine's way: a RemoteError in `errors`. */
const probe = () => async (/** @type {any} */ deps) => {
  try {
    await deps.remote.projects();
    return { kind: "full", mode: "apply", errors: [] };
  } catch (e) {
    return { kind: "full", mode: "apply", errors: [e] };
  }
};

describe("attachment warnings (thymer-todo-7r3)", () => {
  test("each warning of a run is shown", async () => {
    const a = pair("a");
    const p = make([a]);
    const before = toasts.length;
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [], warnings: ["too big: x"] }), false);
    assert.deepEqual(toasts.slice(before).map((t) => t.message), ["too big: x"]);
  });
});

describe("auth halt (bj6.23)", () => {
  test("one rejected token stops the queued run of the other pair", async () => {
    const [a, b] = [pair("a"), pair("b")];
    const p = make([a, b]);
    const ra = p.exec(a, "full", probe(), false);
    const rb = p.exec(b, "full", probe(), false); // queued on the chain before A fails
    await Promise.all([ra, rb]);
    assert.equal(requests.length, 1);
    assert.equal(p.pairState("a").authHalt, true);
    assert.equal(p.pairState("b").authHalt, true);
    assert.equal(p.pairState("b").running, null);
  });

  test("a token event clears the halt of every pair", async () => {
    const [a, b] = [pair("a"), pair("b")];
    const p = make([a, b]);
    await Promise.all([p.exec(a, "full", probe(), false), p.exec(b, "full", probe(), false)]);
    p.autoRun = () => Promise.resolve(null);
    p.all({ type: "token" });
    assert.equal(p.pairState("a").authHalt, false);
    assert.equal(p.pairState("b").authHalt, false);
  });
});

describe("Activate asks, then makes the state record (bj6.25, thymer-todo-64s)", () => {
  /** @param {any} p @param {string[]} asked @param {unknown[]} created */
  function wire(p, asked, created) {
    p.store = { roles: async () => ({ target: [] }), server: async () => null, list: async () => [], read, ensureRecords: async (/** @type {unknown} */ _pair, /** @type {unknown} */ o) => void created.push(o) };
    p.ui.getActivePanel = () => null;
    p.ui.getPanels = () => [];
    p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => (asked.push(m), true);
    p.runCommand = async () => null; // the dry run after the records is not under test
  }

  test("one prompt, no open-record offer and no request", async () => {
    const p = make([{ ...pair("a"), active: false }]);
    /** @type {string[]} */ const asked = [];
    /** @type {any[]} */ const created = [];
    wire(p, asked, created);
    await p.activate("a");
    assert.deepEqual([created, asked.length, requests.length], [[{ activate: true }], 1, 0]);
  });

  // bj6.94: an active pair whose target record was deleted must be recoverable
  for (const arg of ["a", undefined]) {
    test(`an active pair without a target is activated again (${arg ? "pairId" : "no argument"})`, async () => {
      const p = make([pair("a")]);
      /** @type {any[]} */ const created = [];
      wire(p, [], created);
      await p.activate(arg);
      assert.deepEqual(created, [{ activate: true }]);
      assert.deepEqual(toasts, []);
    });

    test(`an active pair with a target keeps the toast and creates nothing (${arg ? "pairId" : "no argument"})`, async () => {
      const p = make([pair("a")]);
      /** @type {any[]} */ const created = [];
      wire(p, [], created);
      p.store.roles = async () => ({ target: ["t1"] });
      await p.activate(arg);
      assert.deepEqual(created, []);
      assert.match(toasts[0].message, /Every pair is already active/);
    });
  }

  test("a re-activated active pair is not saved again (a save reloads the plugin)", async () => {
    const p = make([pair("a")]);
    wire(p, [], []);
    p.runCommand = async () => ({ kind: "full", mode: "apply", errors: [] });
    let saves = 0;
    p.saveConfig = async () => void saves++;
    await p.activate("a");
    assert.equal(saves, 0);
  });

  test("an inactive pair is still saved as active", async () => {
    const p = make([{ ...pair("a"), active: false }]);
    wire(p, [], []);
    p.runCommand = async () => ({ kind: "full", mode: "apply", errors: [] });
    /** @type {any[]} */ const saved = [];
    p.saveConfig = async (/** @type {any} */ c) => void saved.push(c);
    await p.activate("a");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].pairs[0].active, true);
  });
});

describe("Activate scans roles once (bj6.105)", () => {
  test("an active pair that lost its target is scanned once", async () => {
    const p = make([pair("a")]);
    let scans = 0;
    p.store = { roles: async () => (scans++, { target: [] }), ensureRecords: async () => {} };
    p.ui.getActivePanel = () => null;
    p.ui.getPanels = () => [];
    p.ask = async () => true;
    p.runCommand = async () => null;
    await p.activate("a");
    assert.equal(scans, 1);
  });

  test("a roles scan error shows a toast and does not throw", async () => {
    const p = make([pair("a")]);
    p.store = { roles: async () => { throw new Error("scan boom"); } };
    await p.activate("a");
    assert.match(toasts[0].message, /scan boom/);
  });
});

describe("the Settings panel lists conflicts and deleted tasks (thymer-todo-ywe)", () => {
  const COLS = [["c-a", "Coll", {}], ["d", "Vikunja Sync data", { custom: { vikunjaSyncData: true } }]].map(([guid, name, conf]) => ({ getGuid: () => guid, getName: () => name, getConfiguration: () => conf }));

  async function render() {
    const pr = pair("a");
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    const guid = await st.create(pr, task({ title: "Buy milk" }), null, null);
    await st.log(pr, "conflict", { guid, vikunjaId: 1, field: "due", local: "2026-03-01", remote: "2026-03-02" });
    await st.log(pr, "tombstone", { guid: "x", vikunjaId: 2, side: "thymer", recordGuid: null, at: 1, reason: "deleted", survivor: task({ title: "Old one" }), base: null, mode: "flag" });
    const p = make([pr]);
    p.store = st;
    /** @type {string[]} */ const synced = [];
    p.syncNow = async (/** @type {Pair} */ x) => void synced.push(x.id);
    p.data = { getAllCollections: async () => COLS };
    const root = settingsRoot();
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    const button = (/** @type {string} */ label) => nodes(root).find((n) => n.tag === "button" && n.textContent === label);
    const text = () => nodes(root).map((n) => n.textContent ?? "").join("\n");
    const picked = (/** @type {string} */ kind) => st.entries(pr, kind)[0]?.picked;
    return { p, st, root, button, text, picked, synced };
  }

  test("a conflict shows the task, the field and both values; Keep Vikunja picks it and syncs", async () => {
    const r = await render();
    for (const want of ["Conflicts", "Buy milk", "due", "2026-03-01", "2026-03-02"]) assert.match(r.text(), new RegExp(want));
    assert.ok(r.button("Keep Thymer"));
    r.button("Keep Vikunja").onclick();
    await flush();
    assert.deepEqual([r.picked("conflict"), r.synced, r.button("Keep Vikunja"), toasts], ["remote", ["a"], undefined, []]);
  });

  test("thymer-todo-53a: History shows the overwritten values with the task, newest first and without buttons", async () => {
    const r = await render();
    const guid = r.st.entries(pair("a"), "conflict")[0].entry.guid;
    for (const [local, remote] of [["older T", "older V"], ["newer T", "newer V"]]) await r.st.log(pair("a"), "history", { guid, vikunjaId: 1, field: "title", local, remote });
    const before = nodes(r.root).filter((n) => n.tag === "button").length;
    const root = settingsRoot();
    await r.p.renderSettings({ getElement: () => root, setTitle() {} });
    const text = nodes(root).map((n) => n.textContent ?? "").join("\n");
    assert.match(text, /History\n[^]*Buy milk, title: Thymer newer T, Vikunja newer V[^]*Buy milk, title: Thymer older T, Vikunja older V/);
    assert.equal(nodes(root).filter((n) => n.tag === "button").length, before);
  });

  test("thymer-todo-qotu: the panel reads the titles of its rows' lines, not every line of the pair", async () => {
    const pr = pair("a");
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    const guid = await st.create(pr, task({ title: "Buy milk" }), null, null);
    await st.log(pr, "conflict", { guid, vikunjaId: 1, field: "due", local: "2026-03-01", remote: "2026-03-02" });
    let lists = 0;
    const p = make([pr]);
    p.store = Object.assign(Object.create(st), { list: (/** @type {Pair} */ x) => (lists++, st.list(x)) });
    p.data = { getAllCollections: async () => COLS };
    const root = settingsRoot();
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    assert.match(nodes(root).map((n) => n.textContent ?? "").join("\n"), /Buy milk, due/);
    assert.equal(lists, 0);
  });

  test("thymer-todo-uyzi: a log that cannot be read says why, without the token", async () => {
    const p = make([pair("a")]);
    p.store = { readLog: async () => { throw new Error(`refused ${TOKEN}`); } };
    p.data = { getAllCollections: async () => COLS };
    const root = settingsRoot();
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    const text = nodes(root).map((n) => n.textContent ?? "").join("\n");
    assert.match(text, /refused/);
    assert.ok(!text.includes(TOKEN));
  });

  test("Keep Thymer picks the local side", async () => {
    const r = await render();
    r.button("Keep Thymer").onclick();
    await flush();
    assert.equal(r.picked("conflict"), "local");
  });

  test("a deleted task shows title and reason; Restore picks it and syncs", async () => {
    const r = await render();
    for (const want of ["Deleted tasks", "Old one", "deleted"]) assert.match(r.text(), new RegExp(want));
    r.button("Restore").onclick();
    await flush();
    assert.deepEqual([r.picked("tombstone"), r.synced, r.button("Restore")], [true, ["a"], undefined]);
  });

  test("the data collection is not offered to a pair", async () => {
    const r = await render();
    const values = nodes(r.root).filter((n) => n.tag === "option").map((n) => n.value);
    assert.ok(values.includes("c-a"));
    assert.ok(!values.includes("d"));
  });

  test("the log commands open the panel", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    own("window", { addEventListener() {}, removeEventListener() {} });
    own("DateTime", {});
    const p = /** @type {any} */ (new Plugin());
    p.getConfiguration = () => ({});
    /** @type {any[]} */ const commands = [];
    p.ui = { addStatusBarItem: () => ({ setLabel() {}, setTooltip() {}, remove() {} }), registerCustomPanelType() {}, addCommandPaletteCommand: (/** @type {any} */ c) => (commands.push(c), { remove() {} }) };
    let opened = 0;
    p.openSettings = async () => void opened++;
    p.onLoad();
    for (const c of commands.filter((x) => /conflict log|Restore deleted/.test(x.label))) c.onSelected();
    p.onUnload();
    assert.equal(opened, 2);
  });
});

describe("status text (bj6.28)", () => {
  test("a parent cycle adds a warning to the status text", async () => {
    const a = pair("a");
    const p = make([a]);
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [], cycles: 2 }), false);
    assert.match(p.lastText, /^Synced \d\d:\d\d.*[Ww]arning.*2/);
  });

  test("no cycle, no warning", async () => {
    const a = pair("a");
    const p = make([a]);
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [], cycles: 0 }), false);
    assert.match(p.lastText, /^Synced/);
    assert.doesNotMatch(p.lastText, /[Ww]arning/);
  });
});

describe("the server question reads the pair once (thymer-todo-kx9u)", () => {
  test("with no stored address: one read, no separate list or roles", async () => {
    const a = pair("a");
    const p = make([a]);
    /** @type {string[]} */ const asked = [];
    const lines = [{ meta: { vikunjaId: 1 } }];
    p.store = {
      server: async () => null,
      read: async () => (asked.push("read"), { roles: { target: ["t1"] }, lines }),
      list: async () => (asked.push("list"), lines),
      roles: async () => (asked.push("roles"), { target: ["t1"] }),
    };
    const url = "https://vikunja.example";
    assert.deepEqual([await p.linkedElsewhere(a, url, url), asked], [true, ["read"]]);
  });
});

describe("status bar with two pairs (thymer-todo-b2s)", () => {
  test("a failed pair stays in the bar, by its collection name, until it syncs or is switched off", async () => {
    const [a, b] = [pair("a"), pair("b")];
    const p = make([a, b]);
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Work" }], getPluginByGuid: () => ({ getConfiguration: () => ({}), saveConfiguration: async () => true }) };
    p.getGuid = () => "plugin";
    /** @type {string[]} */ const shown = [];
    p.bar = { setLabel: (/** @type {string} */ s) => shown.push(s), setTooltip() {} };
    const ok = async () => ({ kind: "full", mode: "apply", errors: [] });
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [{ class: "server", message: "HTTP 500" }] }), false);
    await p.exec(b, "full", ok, false);
    assert.match(String(shown.at(-1)), /^Vikunja: Work: Sync failed \(server\): HTTP 500$/);
    await p.exec(a, "full", ok, false);
    assert.match(String(shown.at(-1)), /^Vikunja: Synced/);
    await p.exec(a, "full", async () => { throw new Error("boom"); }, false);
    assert.match(String(shown.at(-1)), /^Vikunja: Work: .*boom/);
    await p.saveConfig({ ...p.cfg, pairs: [{ ...a, active: false }, b] });
    assert.equal(shown.at(-1), "Vikunja: boom", "the latest text, no longer the switched-off pair's");
  });

  test("a dry run or an audit leaves a failed pair in the bar (thymer-todo-aahw)", async () => {
    const a = pair("a");
    const p = make([a]);
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Work" }] };
    /** @type {string[]} */ const shown = [];
    p.bar = { setLabel: (/** @type {string} */ s) => shown.push(s), setTooltip() {} };
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [{ class: "server", message: "HTTP 500" }] }), false);
    await p.exec(a, "full", async () => ({ kind: "full", mode: "dry", errors: [] }), true);
    await p.exec(a, "full", async () => ({ kind: "full", mode: "dry", audit: true, errors: [] }), true);
    assert.match(String(shown.at(-1)), /^Vikunja: Work: Sync failed \(server\): HTTP 500$/);
  });

  test("a lease or cancelled halt leaves the bar as it is: a failed pair or a rejected token stays (thymer-todo-7tec)", async () => {
    const [a, b] = [pair("a"), pair("b")];
    const p = make([a, b]);
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Work" }] };
    /** @type {string[]} */ const shown = [];
    p.bar = { setLabel: (/** @type {string} */ s) => shown.push(s), setTooltip() {} };
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [{ class: "server", message: "HTTP 500" }] }), false);
    for (const halted of ["lease", "cancelled"]) await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", halted, errors: [] }), false);
    assert.match(String(shown.at(-1)), /^Vikunja: Work: Sync failed \(server\): HTTP 500$/);
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [] }), false);
    await p.setStatus("Token rejected: syncing stops until the token changes");
    await p.exec(b, "full", async () => ({ kind: "full", mode: "apply", halted: "lease", errors: [] }), false);
    assert.equal(shown.at(-1), "Vikunja: Token rejected: syncing stops until the token changes");
  });
});

describe("device storage (bj6.30)", () => {
  test("a good run stores lastFull and no unread watermark", async () => {
    const a = pair("a");
    const p = make([a]);
    await p.exec(a, "full", async () => ({ kind: "full", mode: "apply", errors: [], watermark: "2026-01-01T00:00:00Z" }), false);
    const keys = [...store.keys()];
    assert.ok(keys.some((k) => k.includes(".lastFull.a")), "positive control: lastFull is written");
    assert.deepEqual(keys.filter((k) => k.includes("watermark")), []);
  });
});

describe("redact (bj6.34)", () => {
  test("the token never reaches the status bar, a toaster or a prompt", async () => {
    const p = make([]);
    p.ui.addToaster = (/** @type {any} */ t) => (toasts.push(t), t.onCancel?.(), { destroy() {} }); // answers a prompt at once
    p.setStatus(`failed with ${TOKEN} in it`);
    p.show(`Bearer ${TOKEN}`);
    await p.ask("t", `send ${TOKEN}?`, "ok");
    assert.equal(p.lastText, "failed with *** in it");
    assert.equal(toasts.length, 2);
    for (const t of toasts) assert.ok(t.message.includes("***") && !t.message.includes(TOKEN));
  });
});

describe("the address the token is bound to (bj6.54)", () => {
  test("a changed shared address: no request, the toast says it differs", async () => {
    const p = make([pair("a")]);
    p.cfg.baseUrl = "https://other.example";
    await p.testConnection();
    assert.equal(requests.length, 0);
    assert.match(toasts[0].message, /differs/);
  });

  test("a changed shared address: the project picker falls back to the number input", async () => {
    const p = make([pair("a")]);
    p.cfg.baseUrl = "https://other.example";
    assert.deepEqual(await p.loadProjects(), []);
    assert.equal(requests.length, 0);
  });

  describe("saveSettings runs the engine rules before it saves", () => {
    /** @param {Record<string, unknown>} [over] @param {Record<string, unknown>} [pairOver] */
    const draft = (over = {}, pairOver = {}) => ({ baseUrl: "https://vikunja.example", intervalMinutes: 10, fullMinutes: 60, pairs: [{ ...pair("a"), ...pairOver }], ...over });
    /** @param {unknown} d */
    async function save(d) {
      const p = make([pair("a")]);
      /** @type {unknown[]} */ const saved = [];
      p.saveConfig = async (/** @type {unknown} */ c) => void saved.push(c);
      await p.saveSettings(d, "");
      return { saved, toasts };
    }

    test("positive control: a valid change is saved", async () => {
      assert.equal((await save(draft())).saved.length, 1);
    });
    test("an unchanged configuration is not saved again", async () => {
      assert.equal((await save(draft({ intervalMinutes: 5 }))).saved.length, 0);
    });
    for (const [name, d, re] of /** @type {Array<[string, any, RegExp]>} */ ([
      ["intervalMinutes 0", draft({ intervalMinutes: 0 }), /intervalMinutes/],
      ["empty collectionGuid", draft({}, { collectionGuid: "" }), /collectionGuid/],
      ["projectId 0 (the unfinished Add-pair default)", draft({}, { projectId: 0 }), /projectId/],
    ])) {
      test(`${name}: saveConfig is not called and the toast names the problem`, async () => {
        const r = await save(d);
        assert.equal(r.saved.length, 0);
        assert.match(r.toasts[0].message, re);
      });
    }
  });
});

describe("Sync now confirms the plan it showed (bj6.46)", () => {
  /** Ten linked tasks, then four of them deleted in Vikunja: BREAKER(10) = 3, so the run halts at the breaker. */
  async function breakerWorld() {
    const store = fakeStore();
    const remote = fakeRemote();
    const pr = { ...pair("p1", 1), collectionGuid: "C1" };
    await store.ensureRecords(pr, { activate: true });
    await store.setServer(pr, "https://v.example");
    const target = store.addRecord(pr.collectionGuid);
    const box = { t: 1_800_000_000_000 };
    const deps = { store, remote, cache: newCache(), instance: "A", now: () => box.t, config: { baseUrl: "https://v.example", intervalMinutes: 5, fullMinutes: 60, pairs: [pr] }, authBaseUrl: "https://v.example", sleep: async (/** @type {number} */ ms) => void (box.t += ms) };
    /** @type {number[]} */ const ids = [];
    for (let i = 0; i < 10; i++) {
      const t = task({ title: `t${i}` });
      const guid = store.seed(target, t);
      const id = remote.seed(1, t, { markerGuid: guid });
      store.pokeMeta(guid, { v: 1, vikunjaId: id, base: t });
      ids.push(id);
    }
    await sync(pr, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
    for (const id of ids.slice(0, 4)) remote.deleteTask(id);
    store.resetCounters();
    remote.resetCounters();
    return { store, remote, pr, deps, ids };
  }

  /** @param {Awaited<ReturnType<typeof breakerWorld>>} w @param {(m: string) => void} onAsk */
  function wire(w, onAsk) {
    const p = make([w.pr]);
    const seen = { runs: 0 };
    p.runCommand = async (/** @type {any} */ _pair, /** @type {any} */ body) => (seen.runs++, body(w.deps));
    p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => (onAsk(m), true);
    return { p, seen };
  }

  test("the plan grows after the prompt: plan-changed, nothing more is parked", async () => {
    const w = await breakerWorld();
    const { p, seen } = wire(w, () => {
      w.remote.deleteTask(w.ids[4]);
      w.remote.deleteTask(w.ids[5]);
    });
    await p.syncNow(w.pr);
    assert.equal(seen.runs, 2);
    assert.equal(w.store.writes + w.remote.writes, 0);
  });

  test("positive control: an unchanged plan is applied after the confirmation", async () => {
    const w = await breakerWorld();
    const { p, seen } = wire(w, () => {});
    await p.syncNow(w.pr);
    assert.equal(seen.runs, 2);
    assert.ok(w.store.writes + w.remote.writes > 0);
  });

  test("the prompt names the tasks, not their GUIDs", async () => {
    const w = await breakerWorld();
    /** @type {string[]} */ const asked = [];
    const { p } = wire(w, (m) => asked.push(m));
    await p.syncNow(w.pr);
    assert.equal(asked.length, 1);
    for (const t of ["t0", "t1", "t2", "t3"]) assert.ok(asked[0].includes(t), `${t} in ${asked[0]}`);
    assert.doesNotMatch(asked[0], /g\d{5}/);
  });

  test("a confirmed run asks once, even if it halts at the breaker again", async () => {
    const p = make([pair("a")]);
    let runs = 0;
    p.runCommand = async () => {
      if (++runs > 3) throw new Error("retry loop");
      return { kind: "full", mode: "apply", errors: [], halted: "breaker", plan: [], breaker: [{ op: "delete", side: "thymer", ref: "g1", title: "x" }] };
    };
    let asks = 0;
    p.ask = async () => (asks++, true);
    await p.syncNow(pair("a"));
    assert.deepEqual([runs, asks], [2, 1]);
  });
});

describe("ask() has no X (bj6.65)", () => {
  test("the prompt toaster is not dismissible; a message toaster stays dismissible", async () => {
    const p = make([]);
    p.ui.addToaster = (/** @type {any} */ t) => (toasts.push(t), t.onCancel?.(), { destroy() {} });
    await p.ask("t", "m", "ok");
    p.show("m");
    assert.deepEqual(toasts.map((t) => t.dismissible), [false, true]);
  });

  test("without any callback ask() resolves null (no answer) only at 120 s", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const p = make([]);
    /** @type {boolean | null | undefined} */ let answer;
    p.ask("t", "m", "ok").then((/** @type {boolean} */ v) => (answer = v));
    t.mock.timers.tick(119_999);
    await Promise.resolve();
    assert.equal(answer, undefined);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(answer, null);
  });
});

describe("an unloaded instance starts no queued run (bj6.66)", () => {
  test("two runs queued, onUnload during the first: the second body never runs", async () => {
    const a = pair("a");
    const p = make([a]);
    /** @type {number[]} */ const ran = [];
    const r1 = p.exec(a, "full", async () => (ran.push(1), p.onUnload(), { kind: "full", mode: "apply", errors: [] }), false);
    const r2 = p.exec(a, "full", async () => (ran.push(2), { kind: "full", mode: "apply", errors: [] }), false);
    await Promise.all([r1, r2]);
    assert.deepEqual(ran, [1]);
  });
});

describe("one message per command (bj6.122)", () => {
  /** @param {any} report @param {string[]} [asked] @param {boolean} [answerYes] */
  function wire(report, asked = [], answerYes = false) {
    const p = make([pair("a")]);
    p.exec = async () => report;
    p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => (asked.push(m), answerYes);
    return p;
  }
  const plan = [{ op: "create", side: "vikunja", ref: "r", title: "t" }];

  test("a dry run shows only the plan", async () => {
    const p = wire({ kind: "full", mode: "dry", errors: [], counts: { create: 1 }, plan });
    await p.dryRun(pair("a"));
    assert.deepEqual(toasts.map((t) => t.message), ["Plan: 1 create in Vikunja"]);
  });

  test("a dry run with an error shows only the failure", async () => {
    const p = wire({ kind: "full", mode: "dry", errors: [{ class: "network", message: "boom" }], plan });
    await p.dryRun(pair("a"));
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].message, /boom/);
  });

  test("the breaker shows only the prompt", async () => {
    /** @type {string[]} */ const asked = [];
    const p = wire({ kind: "full", mode: "apply", errors: [], counts: {}, halted: "breaker", plan: [], breaker: [{ op: "delete", side: "thymer", ref: "g1", title: "x" }] }, asked);
    await p.syncNow(pair("a"));
    assert.equal(toasts.length, 0);
    assert.equal(asked.length, 1);
  });

  test("Activate's dry run shows only the prompt", async () => {
    /** @type {string[]} */ const asked = [];
    const p = wire({ kind: "full", mode: "dry", errors: [], counts: { create: 1 }, plan }, asked);
    p.cfg.pairs = [{ ...pair("a"), active: false }];
    p.store = { roles: async () => ({ target: ["t1"] }) };
    await p.activate("a");
    assert.equal(toasts.length, 0);
    assert.equal(asked.length, 1);
  });

  test("positive control: an applied run still shows its result", async () => {
    const p = wire({ kind: "full", mode: "apply", errors: [], counts: { create: 1 } });
    await p.syncNow(pair("a"));
    assert.match(toasts[0].message, /^Synced/);
  });
});

describe("a held pair lock is told to the user (bj6.115)", () => {
  const MSG = /Another window runs this pair/;
  const saved = Object.getOwnPropertyDescriptor(g, "navigator");
  /** @param {unknown} nav */
  const useNavigator = (nav) => Object.defineProperty(g, "navigator", { value: nav, configurable: true, writable: true });
  /** @param {any} p */
  const commands = (p) => ({
    "Sync now": () => p.syncNow(pair("a")),
    "Dry run": () => p.dryRun(pair("a")),
    Audit: () => p.audit(pair("a")),
    Activate: () => {
      p.cfg.pairs = [{ ...pair("a"), active: false }];
      p.store = { roles: async () => ({ target: ["t1"] }) };
      return p.activate("a");
    },
  });
  for (const name of ["Sync now", "Dry run", "Audit", "Activate"]) {
    test(`${name}, Web Lock held elsewhere: one toast and the status`, async () => {
      const p = make([pair("a")]);
      useNavigator({ locks: { request: async (/** @type {string} */ _n, /** @type {any} */ _o, /** @type {(l: unknown) => unknown} */ cb) => cb(null) } });
      try {
        await /** @type {any} */ (commands(p))[name]();
      } finally {
        if (saved) Object.defineProperty(g, "navigator", saved);
      }
      assert.equal(toasts.length, 1);
      assert.match(toasts[0].message, MSG);
      assert.match(p.lastText, MSG);
    });
  }

  test("an automatic run is status only", async () => {
    const p = make([pair("a")]);
    useNavigator({ locks: { request: async (/** @type {string} */ _n, /** @type {any} */ _o, /** @type {(l: unknown) => unknown} */ cb) => cb(null) } });
    try {
      await p.autoRun(pair("a"), "full");
    } finally {
      if (saved) Object.defineProperty(g, "navigator", saved);
    }
    assert.equal(toasts.length, 0);
    assert.match(p.lastText, MSG);
  });
});

describe("the Settings panel renders before the project list (bj6.114)", () => {
  /** A Plugin with one pair; `fetch` waits for `release()`; `root` is the panel element. */
  function world() {
    const p = make([pair("a")]);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll", getConfiguration: () => ({}) }] };
    /** @type {() => void} */ let release = () => {};
    const gate = new Promise((r) => (release = () => r(undefined)));
    own("fetch", async () => (await gate, new Response(JSON.stringify([{ id: 7, title: "Home Lab" }]), { status: 200, headers: { "x-pagination-total-pages": "1" } })));
    const render = p.renderSettings({ getElement: () => root, setTitle() {} });
    return { p, root, release, render };
  }
  const projectControl = (/** @type {any} */ root) => nodes(root).find((n) => n.tag === "select" && n.children.some((/** @type {any} */ o) => o.textContent === "Home Lab") || n.placeholder === "Vikunja project ID");

  test("the panel is drawn while the request is pending; the answer turns the input into a select", async () => {
    const { root, release, render } = world();
    await tick();
    assert.ok(root.children.length > 0, "rendered before loadProjects answers");
    assert.equal(projectControl(root).tag, "input");
    release();
    await render;
    assert.equal(projectControl(root).tag, "select");
  });

  test("an unloaded instance does not redraw", async () => {
    const { p, root, release, render } = world();
    await tick();
    p.unloaded = true;
    release();
    await render;
    assert.equal(projectControl(root).tag, "input");
  });

  test("a disconnected panel is not redrawn", async () => {
    const { root, release, render } = world();
    await tick();
    root.isConnected = false;
    release();
    await render;
    assert.equal(projectControl(root).tag, "input");
  });
});

describe("a saved collection that is gone stays visible (bj6.113)", () => {
  /** @param {string} collectionGuid */
  async function render(collectionGuid) {
    const p = make([{ ...pair("a"), collectionGuid }]);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll", getConfiguration: () => ({}) }] };
    /** @type {any[]} */ const saved = [];
    p.saveSettings = async (/** @type {any} */ d) => void saved.push(d);
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    const select = nodes(root).find((n) => n.tag === "select" && n.children.some((/** @type {any} */ o) => o.textContent === "Coll"));
    return { root, select, saved };
  }

  test("a missing collection gets a selected fallback option and the draft keeps the GUID", async () => {
    const { root, select, saved } = await render("GONE");
    const first = select.children[0];
    assert.deepEqual([first.value, first.textContent, first.selected], ["GONE", "Missing collection", true]);
    nodes(root).find((n) => n.textContent === "Save").onclick();
    await tick();
    assert.equal(saved[0].pairs[0].collectionGuid, "GONE");
  });

  test("an empty collection asks to choose one", async () => {
    const { select } = await render("");
    assert.equal(select.children[0].textContent, "Choose a collection");
  });

  test("positive control: an existing collection adds no fallback option", async () => {
    const { select } = await render("c-a");
    assert.deepEqual(select.children.map((/** @type {any} */ o) => o.textContent), ["Coll"]);
    assert.equal(select.children[0].selected, true);
  });
});

describe("every saved pair has an Activate button (bj6.120)", () => {
  /** @param {boolean} active */
  async function render(active) {
    const p = make([{ ...pair("a"), active }]);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll", getConfiguration: () => ({}) }] };
    const seen = { scans: 0 };
    /** @type {any[]} */ const created = [];
    p.store = { roles: async () => (seen.scans++, { target: ["t1"] }), server: async () => null, read: async () => ({ roles: { target: ["t1"] }, lines: [] }), ensureRecords: async (/** @type {unknown} */ _p, /** @type {unknown} */ o) => void created.push(o) };
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    const button = nodes(root).find((n) => n.tag === "button" && /ctivate$/.test(n.textContent ?? ""));
    return { p, button, seen, created };
  }

  test("an active pair shows Re-activate; opening Settings scans nothing", async () => {
    const { button, seen } = await render(true);
    assert.equal(button?.textContent, "Re-activate");
    assert.equal(seen.scans, 0);
  });

  test("an inactive pair still shows Activate", async () => {
    assert.equal((await render(false)).button?.textContent, "Activate");
  });

  test("a click on a healthy active pair gives the toast and creates nothing", async () => {
    const { button, seen, created } = await render(true);
    button.onclick();
    await tick();
    assert.deepEqual(created, []);
    assert.equal(seen.scans, 1);
    assert.match(toasts[0].message, /Every pair is already active/);
  });
});

describe("Clear token (bj6.116)", () => {
  async function render() {
    answer = () => new Response("{}", { status: 404 }); // a 401 to the project picker halts every pair (bj6.211)
    const p = make([pair("a")]);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll", getConfiguration: () => ({}) }] };
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    const clear = nodes(root).find((n) => n.textContent === "Clear token");
    return { p, root, clear, token: nodes(root).find((n) => n.type === "password") };
  }

  test("the button deletes the stored token, resets the control and sets the status; a sync then sends nothing", async () => {
    const { p, clear, token } = await render();
    assert.ok(clear && !clear.hidden, "shown while a token is stored");
    clear.onclick();
    await tick();
    assert.equal(store.has(AUTH_KEY), false);
    assert.equal(clear.hidden, true);
    assert.equal(token.placeholder, "API token");
    assert.match(p.lastText, /Set the server address and token/);
    const text = p.lastText;
    requests.length = 0;
    await p.syncNow(pair("a"));
    assert.equal(requests.length, 0);
    assert.match(toasts.at(-1).message, /Set the server address and token/);
    assert.equal(p.lastText, text);
  });

  test("bj6.126: the 'address differs' paragraph is hidden after Clear token", async () => {
    store.set(AUTH_KEY, JSON.stringify({ baseUrl: "https://other.example", token: TOKEN }));
    const { clear, root } = await render();
    const para = nodes(root).find((n) => n.tag === "p" && /differs/.test(n.textContent));
    assert.ok(para && !para.hidden, "shown while the stored token is bound to another address");
    clear.onclick();
    await tick();
    assert.equal(para.hidden, true);
  });

  test("the button is hidden when no token is stored", async () => {
    store.delete(AUTH_KEY);
    assert.equal((await render()).clear.hidden, true);
  });

  test("pin: Save with an empty token field keeps the stored token", async () => {
    const p = make([pair("a")]);
    await p.saveSettings(JSON.parse(JSON.stringify(p.cfg)), "");
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, TOKEN);
  });
});

describe("Activate with zero pairs (bj6.119)", () => {
  test("shows only the 'Add a pair' message", async () => {
    const p = make([]);
    p.ui.getActivePanel = () => null;
    await p.activate();
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].message, /Add a pair/);
  });
});

/** Lets the pending promise chains run; setImmediate stays real under mocked timers. */
const flush = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => g.setImmediate(r));
};
/** /info answers; every authenticated request gets `status`. */
const tokenAnswers = (/** @type {number} */ status) => (/** @type {string} */ url) =>
  url.endsWith("/info")
    ? new Response(JSON.stringify({ version: "0.24.0" }), { status: 200 })
    : new Response("[]", { status, headers: { "x-pagination-total-pages": "1" } });
const authed = () => requests.filter((u) => !u.endsWith("/info"));
/** Runs a call that waits on the request pace on mock timers, so the test spends no real time (bj6.303). @param {any} t @param {() => Promise<unknown>} call */
async function paced(t, call) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const done = call();
  for (let i = 0; i < 20; i++) {
    await flush();
    t.mock.timers.tick(1_000);
  }
  return done;
}

describe("a rejected token stops at the first request (bj6.134)", () => {
  test("plugin load sends exactly one authenticated request and halts every pair", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    own("window", { addEventListener() {}, removeEventListener() {} });
    own("DateTime", {});
    answer = tokenAnswers(401);
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const p = /** @type {any} */ (new Plugin());
    p.getConfiguration = () => ({ custom: { baseUrl: "https://vikunja.example", pairs: [pr, pair("b", 8)] } });
    p.getGuid = () => "PLUGIN";
    p.data = {};
    p.ui = {
      addToaster: () => ({ destroy() {} }),
      addStatusBarItem: () => ({ setLabel() {}, setTooltip() {}, remove() {} }),
      registerCustomPanelType() {},
      getPanels: () => [],
      addCommandPaletteCommand: () => ({ remove() {} }),
    };
    p.onLoad();
    p.store = fakeStore();
    await p.store.ensureRecords(pr, { activate: true });
    t.mock.timers.tick(3_000);
    // the adapter may wait on a timer between requests
    for (let i = 0; i < 20; i++) {
      await flush();
      t.mock.timers.tick(1_000);
    }
    p.onUnload();
    assert.equal(authed().length, 1, authed().join(" "));
    assert.equal(p.pairState("a").authHalt, true);
    assert.equal(p.pairState("b").authHalt, true);
  });

  test("Test connection with a rejected token halts every pair; the next tick sends nothing", async (/** @type {any} */ t) => {
    answer = tokenAnswers(401);
    const p = make([pair("a"), pair("b")]);
    await paced(t, () => p.testConnection());
    assert.equal(p.pairState("a").authHalt, true);
    assert.equal(p.pairState("b").authHalt, true);
    assert.match(p.lastText, /Token rejected/);
    requests.length = 0;
    p.all({ type: "tick" });
    await flush();
    assert.deepEqual(requests, []);
  });

  test("positive control: an accepted token sets no halt", async (/** @type {any} */ t) => {
    answer = tokenAnswers(200);
    const p = make([pair("a")]);
    await paced(t, () => p.testConnection());
    assert.ok(requests.length > 0, "the check was sent");
    assert.equal(p.pairState("a").authHalt, false);
  });
});

describe("the pair controls are named for screen readers (bj6.138)", () => {
  /** @param {(url: string) => Response} projects */
  async function labels(projects) {
    answer = projects;
    const p = make([pair("a")]);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll", getConfiguration: () => ({}) }] };
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    return nodes(root).filter((n) => n.tag === "select" || (n.tag === "input" && n.ariaLabel)).map((n) => [n.tag, n.ariaLabel]);
  }

  test("with the number input (no project list)", async () => {
    assert.deepEqual(await labels(() => new Response("{}", { status: 404 })), [["select", "Collection"], ["input", "Vikunja project"], ["select", "Delete mode"], ["select", "Preferred side"]]);
  });

  test("with the project select", async () => {
    const got = await labels(() => new Response(JSON.stringify([{ id: 7, title: "Home Lab" }]), { status: 200, headers: { "x-pagination-total-pages": "1" } }));
    assert.deepEqual(got, [["select", "Collection"], ["select", "Vikunja project"], ["select", "Delete mode"], ["select", "Preferred side"]]);
  });
});

describe("Save keeps the typed token when it refuses (bj6.139)", () => {
  /** @param {Partial<Pair>} [over] */
  const draftOf = (over = {}) => ({ baseUrl: "https://vikunja.example", intervalMinutes: 5, fullMinutes: 60, pairs: [{ ...pair("a"), ...over }] });

  for (const [name, d, typed] of /** @type {Array<[string, any, string]>} */ ([
    ["an unsafe address", { ...draftOf(), baseUrl: "http://vikunja.example" }, "newtok"],
    ["a configuration problem", draftOf({ projectId: 0 }), "newtok"],
    ["a new address without a token", { ...draftOf(), baseUrl: "https://other.example" }, ""],
    ["a declined rebind", { ...draftOf(), baseUrl: "https://other.example" }, "newtok"],
  ])) {
    test(`saveSettings returns false for ${name}`, async () => {
      const p = make([pair("a")]);
      p.saveConfig = async () => assert.fail("not saved");
      p.ask = async () => false;
      assert.equal(await p.saveSettings(d, typed), false);
    });
  }

  test("saveSettings returns true when it accepts the token", async () => {
    const p = make([pair("a")]);
    p.autoRun = () => Promise.resolve(null);
    assert.equal(await p.saveSettings(draftOf(), "newtok"), true);
  });

  /** Renders the panel, types a token and clicks Save. @param {number} projectId */
  async function clickSave(projectId) {
    const p = make([pair("a", projectId)]);
    p.autoRun = () => Promise.resolve(null);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll", getConfiguration: () => ({}) }] };
    await p.renderSettings({ getElement: () => root, setTitle() {} });
    const token = nodes(root).find((n) => n.type === "password");
    token.value = "newtok";
    nodes(root).find((n) => n.textContent === "Save").onclick();
    await flush();
    return token;
  }

  test("a refused Save keeps the field", async () => {
    assert.equal((await clickSave(0)).value, "newtok");
    assert.match(toasts[0].message, /projectId/);
  });

  test("an accepted Save clears the field and stores the token", async () => {
    assert.equal((await clickSave(7)).value, "");
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, "newtok");
  });
});

describe("Activate lists the planned writes by title (bj6.181)", () => {
  /** @param {number} count */
  async function confirmText(count, extra = {}) {
    const plan = Array.from({ length: count }, (_, i) => ({ op: "create", side: "vikunja", ref: `r${i}`, title: `task ${i + 1}`, ...extra }));
    const p = make([{ ...pair("a"), active: false }]);
    p.exec = async () => ({ kind: "full", mode: "dry", errors: [], counts: {}, plan });
    p.store = { roles: async () => ({ target: ["t1"] }) };
    /** @type {string[]} */ const asked = [];
    p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => (asked.push(m), false);
    await p.activate("a");
    assert.equal(asked.length, 1);
    return /** @type {string} */ (asked[0]);
  }

  test("kind and title, one per line, the first 20 and the number of the rest", async () => {
    const lines = (await confirmText(25)).split("\n");
    assert.ok(lines.includes("create in Vikunja: task 1"), lines.join("|"));
    assert.ok(lines.includes("create in Vikunja: task 20"));
    assert.ok(lines.includes("and 5 more"));
    assert.ok(!lines.some((l) => l.endsWith("task 21")));
  });

  test("a park line says why", async () => {
    const text = await confirmText(1, { op: "park", why: "unmatched" });
    assert.match(text, /park \(unmatched\) in Vikunja: task 1/);
  });

  test("a short plan lists every write and no 'more' line", async () => {
    const text = await confirmText(2);
    assert.match(text, /create in Vikunja: task 1\ncreate in Vikunja: task 2/);
    assert.doesNotMatch(text, /more/);
  });
});

describe("without Web Locks a run goes ahead (bj6.157)", () => {
  test("the body runs", async () => {
    const saved = Object.getOwnPropertyDescriptor(g, "navigator");
    Object.defineProperty(g, "navigator", { value: {}, configurable: true, writable: true });
    try {
      const p = make([pair("a")]);
      let ran = 0;
      await p.exec(pair("a"), "full", async () => (ran++, { kind: "full", mode: "apply", errors: [] }), false);
      assert.equal(ran, 1);
    } finally {
      if (saved) Object.defineProperty(g, "navigator", saved);
    }
  });
});

describe("an unload stops the run that is going (bj6.209)", () => {
  /** @param {boolean} unload */
  async function run(unload) {
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    st.seed(st.addRecord(pr.collectionGuid), task({ title: "new here" }));
    const remote = fakeRemote();
    st.resetCounters();
    const p = make([pr]);
    p.store = st;
    p.makeRemote = () => ({ remote, auth: { baseUrl: "https://vikunja.example", token: "x" } });
    const gate = st.barrier("list");
    const job = p.exec(pr, "full", (/** @type {any} */ deps) => sync(pr, { ...deps, sleep: async () => {} }, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false }), false);
    await gate.reached(1);
    if (unload) p.onUnload();
    gate.resolve();
    const r = await job;
    return { r, writes: st.writes + remote.writes };
  }

  test("a run released after onUnload writes nothing and halts cancelled", async () => {
    const { r, writes } = await run(true);
    assert.equal(writes, 0);
    assert.equal(r.halted, "cancelled");
  });

  test("positive control: the same run without the unload writes", async () => {
    assert.ok((await run(false)).writes > 0);
  });
});

describe("a refused configuration save is a failed save (bj6.210)", () => {
  /** @param {any} p @param {unknown} result */
  const thymerSaves = (p, result) => {
    p.getGuid = () => "g";
    p.data = { getPluginByGuid: () => ({ getConfiguration: () => ({}), saveConfiguration: async () => result }) };
  };
  const changed = () => ({ baseUrl: "https://vikunja.example", intervalMinutes: 10, fullMinutes: 60, pairs: [pair("a")] });

  test("Save returns false, keeps the old token and says so", async () => {
    const p = make([pair("a")]);
    thymerSaves(p, false);
    assert.equal(await p.saveSettings(changed(), "newtok"), false);
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, TOKEN);
    assert.match(toasts.at(-1).message, /did not save/);
  });

  test("positive control: an accepted save returns true and stores the token", async () => {
    const p = make([pair("a")]);
    thymerSaves(p, true);
    assert.equal(await p.saveSettings(changed(), "newtok"), true);
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, "newtok");
  });

  test("Activate reports a refused save", async () => {
    const p = make([{ ...pair("a"), active: false }]);
    thymerSaves(p, false);
    p.store = { roles: async () => ({ target: ["t1"] }) };
    p.runCommand = async () => ({ kind: "full", mode: "apply", errors: [] });
    await p.activate("a");
    assert.match(toasts.at(-1).message, /did not save/);
  });
});

describe("the project picker halts on a rejected token (bj6.211)", () => {
  test("a 401 halts every pair", async () => {
    const p = make([pair("a"), pair("b")]);
    assert.deepEqual(await p.loadProjects(), []);
    assert.equal(p.pairState("a").authHalt, true);
    assert.equal(p.pairState("b").authHalt, true);
    assert.match(p.lastText, /Token rejected/);
  });

  test("positive control: a network error halts nothing", async () => {
    let sent = 0;
    own("fetch", async () => { sent++; throw new TypeError("down"); });
    const p = make([pair("a")]);
    assert.deepEqual(await p.loadProjects(), []);
    assert.ok(sent > 0, "the list was asked for");
    assert.equal(p.pairState("a").authHalt, false);
  });
});

describe("automatic runs wait for the first connection check (bj6.212)", () => {
  test("thymer-todo-3h6: a focus and a visibility change each start a run of their kind", (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    /** @type {Record<string, () => void>} */ const on = {};
    const keep = { addEventListener: (/** @type {string} */ type, /** @type {() => void} */ fn) => { on[type] = fn; }, removeEventListener() {} };
    const doc = g.document;
    t.after(() => own("document", doc));
    own("document", { ...doc, ...keep });
    own("window", keep);
    own("DateTime", {});
    const p = /** @type {any} */ (new Plugin());
    p.getConfiguration = () => ({ custom: {} });
    p.getGuid = () => "PLUGIN";
    p.data = {};
    p.ui = {
      addToaster: () => ({ destroy() {} }),
      addStatusBarItem: () => ({ setLabel() {}, setTooltip() {}, remove() {} }),
      registerCustomPanelType() {},
      getPanels: () => [],
      addCommandPaletteCommand: () => ({ remove() {} }),
    };
    /** @type {string[]} */ const ran = [];
    p.all = (/** @type {{ type: string }} */ ev) => void ran.push(ev.type);
    p.onLoad();
    on.focus?.();
    on.visibilitychange?.();
    p.onUnload();
    assert.deepEqual(ran, ["focus", "visible"]);
  });

  test("a focus before the check sends nothing; the load sends one authenticated request", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    /** @type {() => void} */ let focus = () => {};
    own("window", { addEventListener: (/** @type {string} */ type, /** @type {() => void} */ fn) => { if (type === "focus") focus = fn; }, removeEventListener() {} });
    own("DateTime", {});
    answer = tokenAnswers(401);
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const p = /** @type {any} */ (new Plugin());
    p.getConfiguration = () => ({ custom: { baseUrl: "https://vikunja.example", pairs: [pr] } });
    p.getGuid = () => "PLUGIN";
    p.data = {};
    p.ui = {
      addToaster: () => ({ destroy() {} }),
      addStatusBarItem: () => ({ setLabel() {}, setTooltip() {}, remove() {} }),
      registerCustomPanelType() {},
      getPanels: () => [],
      addCommandPaletteCommand: () => ({ remove() {} }),
    };
    p.onLoad();
    p.store = fakeStore();
    await p.store.ensureRecords(pr, { activate: true });
    focus();
    await flush();
    assert.equal(authed().length, 0, "nothing before the check");
    t.mock.timers.tick(3_000);
    for (let i = 0; i < 20; i++) {
      await flush();
      t.mock.timers.tick(1_000);
    }
    p.onUnload();
    assert.equal(authed().length, 1, authed().join(" "));
    assert.equal(p.store.callCount("migrate"), 1, "the load migrates the active pair (thymer-todo-64s)");
  });
});

describe("migrate at load holds the pair lease (thymer-todo-64s)", () => {
  /** @param {boolean} active @param {string} [holder] another owner of the lease */
  async function run(active, holder) {
    const pr = { ...pair("a"), collectionGuid: "C1", active };
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    if (holder) st.pokeLease(pr, { instance: holder, until: Date.now() + 60_000 });
    /** @type {(string | undefined)[]} */ const held = [];
    st.migrate = async (/** @type {Pair} */ _p, hold = async () => {}) => (await hold(), void held.push((await st.lease(pr))?.instance));
    const p = make([pr]);
    p.store = st;
    await p.migrate();
    return { held, after: (await st.lease(pr))?.instance, p };
  }

  test("thymer-todo-02h: a load with nothing to migrate takes no lease", async () => {
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    st.resetCounters();
    const p = make([pr]);
    p.store = st;
    await p.migrate();
    assert.deepEqual([st.callCount("migrate"), st.callCount("setLease"), st.writes, toasts], [1, 0, 0, []]);
  });

  test("an active pair is migrated under the lease, which is released", async () => {
    const r = await run(true);
    assert.deepEqual([r.held, r.after, toasts], [["A:server"], undefined, []]);
  });

  test("an inactive pair and a pair leased elsewhere are left alone", async () => {
    assert.deepEqual([(await run(false)).held, toasts], [[], []]);
    const r = await run(true, "B");
    r.p.onUnload(); // drops the retry
    assert.deepEqual([r.held, r.after], [[], "B"]);
    assert.match(r.p.lastText, /Another window or device/);
  });

  test("thymer-todo-ypd: a migration blocked by the lease is told and tried again until it runs", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    st.pokeLease(pr, { instance: "B", until: Date.now() + 200_000 }); // a later one would be taken over as a wrong clock's
    let ran = 0;
    st.migrate = async (/** @type {Pair} */ _p, hold = async () => {}) => (await hold(), void ran++);
    const p = make([pr]);
    p.store = st;
    await p.migrate();
    assert.equal(ran, 0);
    assert.match(toasts[0].message, /has not run.*Another window or device/);
    t.mock.timers.tick(120_000);
    for (let i = 0; i < 10; i++) await flush();
    assert.deepEqual([ran, toasts.length], [0, 2], "still held: told again");
    st.pokeLease(pr, null);
    t.mock.timers.tick(120_000);
    for (let i = 0; i < 10; i++) await flush();
    t.mock.timers.tick(120_000);
    for (let i = 0; i < 10; i++) await flush();
    p.onUnload();
    assert.deepEqual([ran, toasts.length], [1, 2], "ran once, then no more tries");
  });

  test("thymer-todo-yur4: a fired retry leaves no cleanup entry; an unload drops the pending one", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    st.pokeLease(pr, { instance: "B", until: Date.now() + 200_000 });
    st.migrate = async (/** @type {Pair} */ _p, hold = async () => {}) => hold();
    const p = make([pr]);
    p.store = st;
    const before = p.cleanup.length;
    await p.migrate();
    for (let n = 0; n < 2; n++) {
      t.mock.timers.tick(120_000);
      for (let i = 0; i < 10; i++) await flush();
    }
    assert.deepEqual([toasts.length, p.cleanup.length - before], [3, 1], "three tries, one pending timer");
    p.onUnload();
    t.mock.timers.tick(120_000);
    for (let i = 0; i < 10; i++) await flush();
    assert.equal(toasts.length, 3);
  });

  test("thymer-todo-f59: a move longer than the lease renews it, and stops when another device holds it", async (/** @type {any} */ t) => {
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    /** @type {number[]} */ const left = [];
    let moves = 0;
    st.migrate = async (/** @type {Pair} */ _p, /** @type {() => Promise<void>} */ hold) => {
      for (; moves < 6; moves++) {
        if (moves === 4) st.pokeLease(pr, { instance: "B", until: now + 120_000 });
        await hold();
        left.push(/** @type {number} */ ((await st.lease(pr))?.until) - now);
        now += 50_000; // one move
      }
    };
    const p = make([pr]);
    p.store = st;
    await p.migrate();
    p.onUnload(); // drops the retry
    assert.deepEqual([left, (await st.lease(pr))?.instance, toasts.length], [[120_000, 120_000, 120_000, 120_000], "B", 1]);
    assert.match(p.lastText, /Another window or device/);
  });

  test("a failed migration is told and releases the lease", async () => {
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const st = fakeStore();
    await st.ensureRecords(pr, { activate: true });
    st.migrate = async (/** @type {Pair} */ _p, hold = async () => {}) => { await hold(); throw new Error("move boom"); };
    const p = make([pr]);
    p.store = st;
    await p.migrate();
    assert.match(toasts[0].message, /move boom/);
    assert.equal(await st.lease(pr), null);
  });
});

describe("one pace per plugin instance (bj6.213)", () => {
  test("two remotes of one plugin start their requests at least the minimum gap apart", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    /** @type {number[]} */ const at = [];
    own("fetch", async () => (at.push(Date.now()), new Response("[]", { status: 200, headers: { "x-pagination-total-pages": "1" } })));
    const p = make([pair("a")]);
    const [r1, r2] = [p.makeRemote(), p.makeRemote()];
    const done = Promise.all([r1.remote.projects(), r2.remote.projects()]);
    for (let i = 0; i < 40; i++) {
      await flush();
      t.mock.timers.tick(10);
    }
    await done;
    assert.equal(at.length, 2);
    assert.ok(Math.abs(at[1] - at[0]) >= 300, `gap ${at[1] - at[0]} ms`);
  });
});

describe("the halt texts of the server check and the unload (bj6.196, bj6.209)", () => {
  for (const [halted, reason, re] of /** @type {Array<[string, string | undefined, RegExp]>} */ ([
    ["server", "the links belong to https://old.example", /not confirmed.*Activate pair.*https:\/\/old\.example/],
    ["cancelled", undefined, /unloaded/],
  ])) {
    test(halted, async () => {
      const a = pair("a");
      const p = make([a]);
      const body = async () => ({ kind: "full", mode: "apply", errors: [], halted, reason, counts: {} });
      // an unload leaves the bar as it is (thymer-todo-7tec): its text is the command's toast
      const text = halted === "cancelled" ? (await p.runCommand(a, body), String(toasts.at(-1)?.message)) : (await p.exec(a, "full", body, false), p.lastText);
      assert.match(text, re);
      assert.doesNotMatch(text, /halted:/);
    });
  }
});

describe("a new server address asks whether it is the same server (bj6.196)", () => {
  const OLD = "https://vikunja.example";
  const NEW = "https://new.example";
  const QUESTION = /Are the linked tasks on the Vikunja server at this address\?/;
  /** @param {{ stored?: string | null, linked?: boolean }} [o] */
  async function world({ stored = OLD, linked = true } = {}) {
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const st = fakeStore();
    if (linked) {
      await st.ensureRecords(pr, { activate: true });
      const t = task({ title: "t" });
      const guid = st.seed(st.addRecord(pr.collectionGuid), t);
      st.pokeMeta(guid, { v: 1, vikunjaId: 5, base: t });
      if (stored !== null) await st.setServer(pr, stored);
    }
    const p = make([pr]);
    p.store = st;
    /** @type {any[]} */ const saved = [];
    p.saveConfig = async (/** @type {any} */ c) => (saved.push(c), true);
    const links = async () => (await st.list(pr)).filter((/** @type {any} */ l) => l.meta !== null).length;
    return { p, pr, st, saved, links };
  }
  /** The real ask(); the toaster answers: Confirm for the token prompt, `pick` for the server question. @param {any} p @param {"same" | "other"} pick */
  const answer = (p, pick) => {
    p.ui.addToaster = (/** @type {any} */ t) => {
      toasts.push(t);
      if (QUESTION.test(t.message)) (pick === "same" ? t.onPrimary : t.onCancel)();
      else t.onPrimary?.();
      return { destroy() {} };
    };
  };
  const draft = (/** @type {Pair} */ pr) => ({ baseUrl: NEW, intervalMinutes: 5, fullMinutes: 60, pairs: [pr] });

  test("same server: the links stay, the new address is stored and saved", async () => {
    const w = await world();
    answer(w.p, "same");
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), true);
    const q = toasts.find((t) => QUESTION.test(t.message));
    assert.deepEqual([q.dismissible, q.primaryLabel, q.cancelLabel], [false, "Same server", "Another server"]);
    assert.equal(await w.st.server(w.pr), NEW);
    assert.equal(await w.links(), 1);
    assert.deepEqual([w.saved.length, w.saved[0].baseUrl, w.saved[0].pairs[0].active], [1, NEW, true]);
  });

  test("another server: the links are forgotten, the task stays, the address is saved and the active flag is not changed (bj6.267)", async () => {
    const w = await world();
    answer(w.p, "other");
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), true);
    assert.equal(await w.links(), 0);
    assert.equal((await w.st.list(w.pr)).length, 1);
    assert.equal(await w.st.server(w.pr), engine.FORGOTTEN);
    assert.deepEqual(w.saved.map((c) => [c.baseUrl, c.pairs[0].active]), [[NEW, true]]);
  });

  test("another server and a refused save: the old configuration halts 'server' and creates no task (bj6.242)", async () => {
    const w = await world();
    answer(w.p, "other");
    const stored = w.p.cfg; // Thymer keeps this one: active pair, old address
    w.p.saveConfig = async () => false;
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
    assert.equal(await w.links(), 0);
    assert.equal(await w.st.server(w.pr), engine.FORGOTTEN);
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, TOKEN);
    const remote = fakeRemote();
    const r = await sync(w.pr, { store: w.st, remote, cache: newCache(), instance: "i", now: Date.now, config: stored, authBaseUrl: OLD, cancelled: () => false }, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
    assert.equal(r.halted, "server");
    assert.equal(remote.writes, 0);
  });

  test("a retried Save after a refused one is not asked again, and automatic runs stay halted (bj6.267)", async () => {
    const w = await world();
    answer(w.p, "other");
    w.p.saveConfig = async () => false;
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
    w.p.saveConfig = async (/** @type {any} */ c) => (w.saved.push(c), true);
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), true);
    assert.equal(toasts.filter((t) => QUESTION.test(t.message)).length, 1, "asked once");
    const remote = fakeRemote();
    remote.seed(w.pr.projectId, task({ title: "t" })); // the new server has the task too
    const r = await sync(w.pr, { store: w.st, remote, cache: newCache(), instance: "i", now: Date.now, config: w.saved[0], authBaseUrl: NEW, cancelled: () => false }, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false });
    assert.deepEqual([r.halted, remote.writes, (await w.st.list(w.pr)).length], ["server", 0, 1]);
  });

  test("no answer: nothing is saved or changed", async () => {
    const w = await world();
    w.p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => (QUESTION.test(m) ? null : true);
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
    assert.deepEqual(w.saved, []);
    assert.equal(await w.st.server(w.pr), OLD);
    assert.equal(await w.links(), 1);
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, TOKEN);
  });

  test("links made before the address was stored count: a target and an address change ask", async () => {
    const w = await world({ stored: null });
    answer(w.p, "same");
    await w.p.saveSettings(draft(w.pr), "newtok");
    assert.ok(toasts.some((t) => QUESTION.test(t.message)));
    assert.equal(await w.st.server(w.pr), NEW);
  });

  test("positive control: a pair without a target is not asked about", async () => {
    const w = await world({ linked: false });
    answer(w.p, "other");
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), true);
    assert.ok(!toasts.some((t) => QUESTION.test(t.message)));
    assert.equal(w.saved[0].pairs[0].active, true);
  });

  test("a failed forgetLinks saves nothing, changes no active flag and says so", async () => {
    const w = await world();
    answer(w.p, "other");
    w.st.forgetLinks = async () => { throw new Error("store boom"); };
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
    assert.match(toasts.at(-1).message, /store boom/);
    assert.deepEqual([w.saved, w.p.cfg.pairs[0].active, w.p.cfg.baseUrl], [[], true, OLD]);
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, TOKEN);
  });

  test("a failed setServer keeps the old address and says so", async () => {
    const w = await world();
    answer(w.p, "same");
    w.st.setServer = async () => { throw new Error("store boom"); };
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
    assert.match(toasts.at(-1).message, /store boom/);
    assert.deepEqual(w.saved, []);
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).token, TOKEN);
  });

  describe("Activate on a server halt (a configuration edited outside the settings)", () => {
    /** @param {"same" | "other"} pick */
    async function activate(pick) {
      const w = await world({ stored: "https://old.example" });
      answer(w.p, pick);
      /** @type {any[]} */ const runs = [];
      w.p.runCommand = async (/** @type {any} */ _p, /** @type {any} */ body) => {
        runs.push(body);
        return runs.length === 1 ? { kind: "full", mode: "dry", errors: [], halted: "server", reason: "the links belong to https://old.example" } : null;
      };
      await w.p.activate("a");
      return { ...w, runs };
    }

    for (const [pick, links, stored] of /** @type {const} */ ([["same", 1, OLD], ["other", 0, engine.FORGOTTEN]])) {
      test(`links with no stored address: Activate takes the active pair and asks, ${pick} server (bj6.275)`, async () => {
        const w = await world({ stored: null });
        answer(w.p, pick);
        const remote = fakeRemote();
        w.p.makeRemote = () => ({ remote, auth: { baseUrl: OLD, token: TOKEN } });
        const real = w.p.ask.bind(w.p);
        w.p.ask = async (/** @type {string} */ t, /** @type {string} */ m, /** @type {any[]} */ ...rest) => (QUESTION.test(m) ? real(t, m, ...rest) : false); // the plan is not confirmed
        await w.p.activate("a");
        assert.equal(toasts.filter((t) => QUESTION.test(t.message)).length, 1, "asked once");
        assert.deepEqual([await w.links(), await w.st.server(w.pr), w.saved.length], [links, stored, 0]);
      });
    }

    test("an active pair with a target, no links and no stored address is not taken (bj6.275)", async () => {
      const w = await world({ stored: null });
      const [line] = await w.st.list(w.pr);
      await w.st.setMeta(line.guid, null);
      w.p.runCommand = async () => assert.fail("no run");
      await w.p.activate("a");
      assert.match(toasts.at(-1).message, /already active/);
    });

    test("an active pair with a target whose links belong elsewhere is taken; same server: stored, then the dry run again", async () => {
      const w = await activate("same");
      assert.ok(toasts.some((t) => QUESTION.test(t.message)));
      assert.equal(await w.st.server(w.pr), OLD);
      assert.equal(w.runs.length, 2);
      assert.equal(await w.links(), 1);
    });

    test("another server: the links are forgotten, nothing is saved, and the dry run follows at once (bj6.267)", async () => {
      const w = await activate("other");
      assert.equal(await w.links(), 0);
      assert.equal(w.runs.length, 2);
      assert.deepEqual(w.saved, []);
      assert.equal(await w.st.server(w.pr), engine.FORGOTTEN, "replaced only by a finished activation");
    });

    test("an interrupted forget is finished without the question, and the dry run follows (bj6.246)", async () => {
      const w = await world({ stored: engine.FORGETTING });
      answer(w.p, "same");
      /** @type {unknown[]} */ const runs = [];
      w.p.runCommand = async () => (runs.push(1), runs.length === 1 ? { kind: "full", mode: "dry", errors: [], halted: "server", reason: "" } : null);
      await w.p.activate("a");
      assert.ok(!toasts.some((t) => QUESTION.test(t.message)));
      assert.deepEqual([await w.links(), await w.st.server(w.pr), w.saved.length, runs.length], [0, engine.FORGOTTEN, 0, 2]);
    });

    test("FORGOTTEN: Activate takes the active pair and goes straight to the dry run with no question (bj6.267)", async () => {
      const w = await world({ stored: engine.FORGOTTEN });
      answer(w.p, "same");
      /** @type {any[]} */ const runs = [];
      w.p.runCommand = async (/** @type {any} */ _p, /** @type {any} */ body) => (runs.push(body), null);
      await w.p.activate("a");
      assert.deepEqual([runs.length, toasts.some((t) => QUESTION.test(t.message))], [1, false]);
    });

    test("Activate after a refused save, then Activate again: no automatic run creates a duplicate (bj6.268)", async () => {
      const w = await world({ stored: "https://old.example" });
      const persisted = w.p.cfg; // Thymer keeps this one: the pair active
      answer(w.p, "other");
      w.p.saveConfig = async () => false;
      const remote = fakeRemote();
      remote.seed(w.pr.projectId, task({ title: "t" })); // the server at the configured address has the task too
      w.p.makeRemote = () => ({ remote, auth: { baseUrl: w.p.cfg.baseUrl, token: TOKEN } });
      await w.p.activate("a");
      await w.p.activate("a");
      w.p.cfg = persisted; // the plugin reloads
      await w.p.autoRun(w.pr, "full");
      assert.deepEqual([(await w.st.list(w.pr)).length, remote.tasks(w.pr.projectId).length], [1, 1]);
    });
  });

  test("one interrupted pair is finished alone; the other linked pair is asked about once (bj6.249)", async () => {
    const st = fakeStore();
    /** @type {Pair[]} */ const prs = [];
    for (const [id, stored, project] of /** @type {const} */ ([["a", engine.FORGETTING, 7], ["b", OLD, 8]])) {
      const pr = { ...pair(id, project), collectionGuid: `C-${id}` };
      await st.ensureRecords(pr, { activate: true });
      const t = task({ title: id });
      st.pokeMeta(st.seed(st.addRecord(pr.collectionGuid), t), { v: 1, vikunjaId: 5, base: t });
      await st.setServer(pr, stored);
      prs.push(pr);
    }
    const p = make(prs);
    p.store = st;
    /** @type {any[]} */ const saved = [];
    p.saveConfig = async (/** @type {any} */ c) => (saved.push(c), true);
    answer(p, "same");
    assert.equal(await p.saveSettings({ ...p.cfg, baseUrl: NEW }, "newtok"), true);
    assert.equal(toasts.filter((t) => QUESTION.test(t.message)).length, 1);
    const linked = async (/** @type {Pair} */ pr) => (await st.list(pr)).filter((/** @type {any} */ l) => l.meta !== null).length;
    assert.deepEqual([await linked(prs[0]), await st.server(prs[0])], [0, engine.FORGOTTEN], "a: the forget is finished");
    assert.deepEqual([await linked(prs[1]), await st.server(prs[1])], [1, NEW], "b: same server, the links stay");
    assert.deepEqual(saved.map((c) => c.pairs.map((/** @type {Pair} */ x) => x.active)), [[true, true]]);
  });

  test("the server question's store writes wait for this window's run and take the pair's lock (bj6.247)", async () => {
    const w = await world();
    answer(w.p, "other");
    /** @type {() => void} */ let release = () => {};
    const running = w.p.exec(w.pr, "full", async () => {
      await new Promise((r) => { release = () => r(null); });
      return { kind: "full", mode: "apply", errors: [] };
    }, false);
    await tick();
    const saving = w.p.saveSettings(draft(w.pr), "newtok");
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(await w.links(), 1, "no link forgotten while the run goes");
    release();
    await running;
    assert.equal(await saving, true);
    assert.equal(await w.links(), 0);
    const held = await world();
    answer(held.p, "other");
    // Another window holds the pair's lock: nothing is forgotten, nothing saved
    const busy = navigator.locks.request(`davdittrich.vikunja-sync:${held.pr.id}`, async () => {
      assert.equal(await held.p.saveSettings(draft(held.pr), "newtok"), false);
    });
    await busy;
    assert.deepEqual([await held.links(), held.saved.length], [1, 0]);
    assert.match(toasts.at(-1).message, /Another window runs this pair/);
  });

  describe("the server question's store writes hold the pair lease a run holds (bj6.266)", () => {
    /** Records who holds the lease when each store write and the save start. @param {any} w */
    const spy = (w) => {
      /** @type {Array<[string, string | null]>} */ const seen = [];
      const holder = async () => (await w.st.lease(w.pr))?.instance ?? null;
      for (const op of ["forgetLinks", "setServer"]) {
        const real = w.st[op];
        w.st[op] = async (/** @type {any[]} */ ...a) => (seen.push([op, await holder()]), real(...a));
      }
      const save = w.p.saveConfig;
      w.p.saveConfig = async (/** @type {any} */ c) => (seen.push(["save", await holder()]), save(c));
      return seen;
    };
    const other = (/** @type {any} */ w) => w.st.pokeLease(w.pr, { instance: "B", until: Date.now() + 60_000 });

    test("another device holds the lease: 'Another server' changes nothing and says so", async () => {
      const w = await world();
      other(w);
      answer(w.p, "other");
      assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
      assert.deepEqual([await w.links(), await w.st.server(w.pr), w.saved.length, w.p.cfg.pairs[0].active], [1, OLD, 0, true]);
      assert.match(toasts.at(-1).message, /not changed.*Another window or device runs this pair/);
      assert.equal(w.st.callCount("lease"), 1, "refused: no read to release it (bj6.270)");
      assert.equal((await w.st.lease(w.pr))?.instance, "B", "another device's lease stays");
    });

    test("a free lease: the forget holds it and it is released before the save", async () => {
      const w = await world();
      const seen = spy(w);
      answer(w.p, "other");
      assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), true);
      assert.deepEqual(seen, [["forgetLinks", "A:server"], ["save", null]]);
      assert.equal(await w.st.lease(w.pr), null);
    });

    /** Activate on a server halt; the first run halts "server", none follows. @param {any} w @param {"same" | "other"} pick */
    const activate = async (w, pick) => {
      answer(w.p, pick);
      w.p.runCommand = async () => ({ kind: "full", mode: "dry", errors: [], halted: "server", reason: "" });
      await w.p.activate("a");
    };

    test("Activate, another server: the forget holds the lease, released before the dry run; nothing is saved", async () => {
      const w = await world({ stored: "https://old.example" });
      const seen = spy(w);
      await activate(w, "other");
      assert.deepEqual(seen, [["forgetLinks", "A:server"]]);
      assert.equal(await w.st.lease(w.pr), null);
      assert.equal(await w.st.server(w.pr), engine.FORGOTTEN);
    });

    test("Activate, another device holds the lease: nothing is forgotten or saved", async () => {
      const w = await world({ stored: "https://old.example" });
      other(w);
      await activate(w, "other");
      assert.deepEqual([await w.links(), await w.st.server(w.pr), w.saved.length], [1, "https://old.example", 0]);
      assert.match(toasts.at(-1).message, /Another window or device runs this pair/);
    });

    test("a marker written while the question was open decides: an interrupted forget is finished, a done one is left alone (bj6.272)", async () => {
      for (const [stored, pick, writes, links] of /** @type {const} */ ([
        [engine.FORGETTING, true, [["forgetLinks", "A:server"]], 0],
        [engine.FORGOTTEN, true, [], 1],
        [engine.FORGOTTEN, false, [], 1],
      ])) {
        const w = await world();
        const elsewhere = w.st.setServer;
        const seen = spy(w);
        w.p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => {
          if (!QUESTION.test(m)) return true;
          await elsewhere(w.pr, stored);
          return pick;
        };
        const label = `${stored}, same ${pick}`;
        assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), true, label);
        assert.deepEqual(seen, [...writes, ["save", null]], label);
        assert.deepEqual([await w.st.server(w.pr), await w.links()], [engine.FORGOTTEN, links], label);
      }
    });

    test("a lease that ran out before its write is refused, not renewed into a write (bj6.274)", async () => {
      const st = fakeStore();
      const prs = [{ ...pair("a", 7), collectionGuid: "C-a" }, { ...pair("b", 8), collectionGuid: "C-b" }];
      for (const pr of prs) {
        await st.ensureRecords(pr, { activate: true });
        await st.setServer(pr, OLD);
      }
      const p = make(prs);
      p.store = st;
      const real = st.setServer;
      st.setServer = async (/** @type {any} */ pr, /** @type {string} */ url) => {
        if (pr.id === "a") st.pokeLease(prs[1], { instance: "A:server", until: Date.now() - 1 }); // a's write took longer than b's lease
        return real(pr, url);
      };
      answer(p, "same");
      assert.equal(await p.saveSettings({ ...p.cfg, baseUrl: NEW }, "newtok"), false);
      assert.deepEqual([await st.server(prs[1]), await st.lease(prs[1])], [OLD, null]);
      assert.match(toasts.at(-1).message, /Another window or device runs this pair/);
    });

    test("a run of this device can neither take nor release the server question's lease (bj6.269)", async () => {
      const w = await world();
      answer(w.p, "other");
      const deps = { store: w.st, instance: w.p.instance, now: Date.now, sleep: async () => {} };
      /** @type {unknown[]} */ const got = [];
      const real = w.st.forgetLinks;
      w.st.forgetLinks = async (/** @type {any[]} */ ...a) => {
        got.push(await engine.takeLease(w.pr, deps));
        await engine.releaseLease(w.pr, deps);
        got.push((await w.st.lease(w.pr))?.instance);
        return real(...a);
      };
      assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), true);
      assert.deepEqual(got, [null, "A:server"]);
    });
  });

  test("every interruption of the server change leaves automatic sync halted with 0 duplicates; a finished Activate then syncs (bj6.267, bj6.268)", async () => {
    /** Two lines linked on the old server; the server the address names now holds the same two tasks. @param {string | null} [stored] */
    const setup = async (stored) => {
      const w = await world(stored === undefined ? {} : { stored });
      const u = task({ title: "u" });
      w.st.pokeMeta(w.st.seed(w.st.addRecord(w.pr.collectionGuid), u), { v: 1, vikunjaId: 6, base: u });
      const remote = fakeRemote();
      for (const title of ["t", "u"]) remote.seed(w.pr.projectId, task({ title }));
      w.p.makeRemote = () => ({ remote, auth: { baseUrl: w.p.cfg.baseUrl, token: TOKEN } });
      const first = w.p.cfg;
      /** The automatic sync of the configuration Thymer keeps, after a reload. */
      const auto = async () => {
        w.p.cfg = w.saved.at(-1) ?? first;
        const r = await w.p.autoRun(w.p.cfg.pairs[0], "full");
        return [r?.halted, (await w.st.list(w.pr)).length, remote.tasks(w.pr.projectId).length];
      };
      return { ...w, remote, auto };
    };
    const halted = ["server", 2, 2];

    const refused = await setup();
    answer(refused.p, "other");
    refused.p.saveConfig = async () => false;
    assert.equal(await refused.p.saveSettings(draft(refused.pr), "newtok"), false);
    assert.deepEqual(await refused.auto(), halted, "refused save");
    refused.p.saveConfig = async (/** @type {any} */ c) => (refused.saved.push(c), true);
    assert.equal(await refused.p.saveSettings(draft(refused.pr), "newtok"), true);
    assert.deepEqual(await refused.auto(), halted, "retried save");

    const midway = await setup();
    answer(midway.p, "other");
    midway.st.fault({ op: "forgetLine", from: 2, error: "store" });
    assert.equal(await midway.p.saveSettings(draft(midway.pr), "newtok"), false);
    midway.st.fault(null);
    assert.equal(await midway.links(), 1, "stopped midway");
    assert.deepEqual(await midway.auto(), halted, "forget failing midway, Save");

    const moved = "https://old.example"; // the address was edited outside the settings
    const midwayActivate = await setup(moved);
    answer(midwayActivate.p, "other");
    midwayActivate.st.fault({ op: "forgetLine", from: 2, error: "store" });
    await midwayActivate.p.activate("a");
    midwayActivate.st.fault(null);
    assert.deepEqual(await midwayActivate.auto(), halted, "forget failing midway, Activate pair");

    const cancelled = await setup(moved);
    cancelled.p.ask = async () => false; // Another server, then the plan is not confirmed
    await cancelled.p.activate("a");
    assert.deepEqual(await cancelled.auto(), halted, "cancelled confirmation");

    const failed = await setup(moved);
    answer(failed.p, "other");
    failed.remote.fault({ op: "write", from: 2, error: "server" });
    await failed.p.activate("a");
    failed.remote.fault(null);
    assert.equal(await failed.links(), 1, "the apply stopped midway");
    assert.deepEqual(await failed.auto(), halted, "activation apply failing midway");

    await failed.p.activate("a");
    assert.deepEqual(await failed.auto(), [undefined, 2, 2], "a finished Activate pair");
    assert.equal(await failed.links(), 2);
  });

  test("moveServer keeps the auth halt (bj6.284)", async () => {
    const w = await world();
    answer(w.p, "same");
    w.p.haltAuth();
    await w.p.moveServer([w.pr], NEW);
    assert.equal(await w.st.server(w.pr), NEW, "positive control: the question was answered");
    assert.equal(w.p.pairState("a").authHalt, true);
  });

  test("a BUSY lock releases no lease (bj6.288)", async () => {
    const w = await world();
    answer(w.p, "other");
    // Another window of this device holds the pair's lock and, under the shared owner ID, the pair's lease.
    w.st.pokeLease(w.pr, { instance: "A:server", until: Date.now() + 60_000 });
    const saved = Object.getOwnPropertyDescriptor(g, "navigator");
    own("navigator", { locks: { request: async (/** @type {string} */ _n, /** @type {any} */ _o, /** @type {(l: unknown) => unknown} */ cb) => cb(null) } });
    try {
      assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
    } finally {
      if (saved) Object.defineProperty(g, "navigator", saved);
    }
    assert.match(toasts.at(-1).message, /Another window runs this pair/);
    assert.equal((await w.st.lease(w.pr))?.instance, "A:server");
  });

  test("a lease lost before the forget is not told as a partial forget (bj6.288)", async () => {
    const w = await world();
    answer(w.p, "other");
    const real = w.p.leasedWrite.bind(w.p);
    w.p.leasedWrite = (/** @type {Pair} */ pr, /** @type {() => Promise<void>} */ fn) => (w.st.pokeLease(pr, { instance: "B", until: Date.now() + 60_000 }), real(pr, fn));
    assert.equal(await w.p.saveSettings(draft(w.pr), "newtok"), false);
    assert.equal(await w.links(), 1);
    assert.match(toasts.at(-1).message, /Another window or device runs this pair/);
    assert.doesNotMatch(toasts.at(-1).message, /in part/);
    // positive control: a forget that started and failed is told as partial
    const x = await world();
    answer(x.p, "other");
    x.st.forgetLinks = async () => { throw new Error("store boom"); };
    await x.p.saveSettings(draft(x.pr), "newtok");
    assert.match(toasts.at(-1).message, /store boom.*in part/);
  });

  test("the plugin asks exactly when run() halts 'server', also for links with no stored address (bj6.243, bj6.254, bj6.275)", async () => {
    for (const stored of [null, OLD, NEW]) {
      for (const url of [OLD, NEW]) {
        const w = await world({ stored });
        const config = { ...w.p.cfg, baseUrl: url };
        const r = await sync(w.pr, { store: w.st, remote: fakeRemote(), cache: newCache(), instance: "i", now: Date.now, config, authBaseUrl: url, cancelled: () => false }, { mode: "dry", kind: "full", allowInitialMatch: true, confirmBreaker: false });
        const halts = stored === null || /** @type {any} */ (engine).serverMoved(stored, url); // the world has a link (bj6.275)
        assert.equal(r.halted === "server", halts, `${stored} / ${url}: run`);
        assert.equal(await w.p.linkedElsewhere(w.pr, url, url), halts, `${stored} / ${url}: plugin`);
        const old = url === OLD ? NEW : OLD;
        assert.equal(await w.p.linkedElsewhere(w.pr, url, old), halts, `${stored} / ${old} to ${url}: plugin`);
      }
    }
  });
});

describe("audit reports only a typed error (bj6.244)", () => {
  /** @param {unknown} err */
  async function run(err) {
    const p = make([pair("a")]);
    const fail = new Proxy({}, { get: () => async () => { throw err; } });
    /** @type {{ report?: any, thrown?: unknown }} */ const out = {};
    p.runCommand = async (/** @type {any} */ _p, /** @type {any} */ body) => {
      try {
        out.report = await body({ store: fail, remote: fail, config: p.cfg });
      } catch (e) {
        out.thrown = e;
      }
      return null;
    };
    await p.audit(pair("a"));
    return out;
  }

  test("an error whose class is not a string is thrown on", async () => {
    const err = { class: 7 };
    assert.equal((await run(err)).thrown, err);
  });

  test("positive control: a typed error is reported", async () => {
    const err = { class: "store", message: "boom" };
    assert.deepEqual((await run(err)).report.errors, [err]);
  });
});

describe("a 401 of an old token does not halt the new token (bj6.285)", () => {
  const FRESH = "fresh-value";
  /** The token changes while the request is open: the 401 answers the old one. */
  const rotate = () => (/** @type {string} */ url) => {
    if (url.endsWith("/info")) return new Response(JSON.stringify({ version: "0.24.0" }), { status: 200 });
    store.set(AUTH_KEY, JSON.stringify({ baseUrl: "https://vikunja.example", token: FRESH }));
    return new Response("{}", { status: 401 });
  };

  test("a run: no halt, and the run starts again with the new token", async () => {
    answer = rotate();
    const p = make([pair("a")]);
    /** @type {string[]} */ const again = [];
    p.autoRun = (/** @type {Pair} */ _p, /** @type {string} */ kind) => void again.push(kind);
    await p.exec(pair("a"), "full", probe(), false);
    assert.equal(requests.length, 1, "positive control: the old token was sent");
    assert.equal(p.pairState("a").authHalt, false);
    assert.deepEqual(again, ["full"]);
  });

  for (const [name, call] of /** @type {Array<[string, (p: any) => Promise<unknown>]>} */ ([
    ["Test connection", (p) => p.testConnection()],
    ["the load check", (p) => p.checkVersion()],
    ["the project list", (p) => p.loadProjects()],
  ])) {
    test(`${name}: no halt`, async (/** @type {any} */ t) => {
      answer = rotate();
      const p = make([pair("a")]);
      await paced(t, () => call(p));
      assert.ok(authed().length > 0, "positive control: the old token was sent");
      assert.equal(p.pairState("a").authHalt, false);
    });
  }
});

describe("onUnload ends the old instance's prompts and buttons (bj6.286)", () => {
  test("a prompt answered after onUnload writes nothing and sends nothing", async () => {
    const p = make([{ ...pair("a"), active: false }]);
    /** @type {unknown[]} */ const created = [];
    let destroyed = 0;
    p.ui.addToaster = (/** @type {any} */ t) => (toasts.push(t), { destroy: () => destroyed++ });
    p.ui.getActivePanel = () => null;
    p.store = { roles: async () => ({ target: [] }), ensureRecords: async (/** @type {unknown} */ _p, /** @type {unknown} */ o) => void created.push(o) };
    const running = p.activate("a");
    await tick();
    assert.equal(toasts.length, 1, "positive control: the prompt is open");
    p.onUnload();
    toasts[0].onPrimary();
    await running;
    assert.deepEqual([created, requests, toasts.length, destroyed], [[], [], 1, 1]);
  });

  test("a command after onUnload does nothing", async () => {
    const p = make([pair("a")]);
    let ran = 0;
    p.onUnload();
    await p.guard(async () => ran++);
    assert.equal(ran, 0);
  });
});

describe("an applying command clears the pending run, a dry one keeps it (bj6.299)", () => {
  test("a Sync now leaves no pending run behind; a Dry run keeps it", async () => {
    const a = { ...pair("a"), active: false };
    const p = make([a]);
    p.exec = async () => null;
    p.store = { roles: async () => ({ target: ["t1"] }) };
    const s = p.pairState("a");
    for (const [name, cmd] of /** @type {Array<[string, () => Promise<unknown>]>} */ ([["Dry run", () => p.dryRun(a)], ["Audit", () => p.audit(a)], ["Activate's dry run", () => p.activate("a")]])) {
      s.pending = "full";
      await cmd();
      assert.equal(s.pending, "full", name);
    }
    await p.syncNow(a);
    assert.equal(s.pending, null);
  });
});

describe("a failing device storage (bj6.300)", () => {
  const full = () => {
    throw new Error("QuotaExceededError");
  };
  /** @param {Record<string, unknown>} broken @param {() => unknown} fn */
  async function withStorage(broken, fn) {
    const saved = g.localStorage;
    own("localStorage", { ...saved, ...broken });
    try {
      await fn();
    } finally {
      own("localStorage", saved);
    }
  }

  test("a full storage does not abort onLoad", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    own("window", { addEventListener() {}, removeEventListener() {} });
    own("DateTime", {});
    const p = /** @type {any} */ (new Plugin());
    p.getConfiguration = () => ({ custom: {} });
    p.data = {};
    let commands = 0;
    p.ui = { addStatusBarItem: () => ({ remove() {} }), registerCustomPanelType() {}, addCommandPaletteCommand: () => (commands++, { remove() {} }) };
    await withStorage({ setItem: full }, () => p.onLoad());
    p.onUnload();
    assert.ok(p.instance);
    assert.ok(commands > 0);
  });

  test("an unreadable lastFull makes the run due", () => withStorage({ getItem: full }, () => {
    assert.equal(make([pair("a")]).dispatch(pair("a"), { type: "tick" }).run, "full");
  }));

  test("a lastFull that cannot be stored keeps the pending run", async () => {
    const p = make([pair("a")]);
    /** @type {string[]} */ const again = [];
    p.autoRun = (/** @type {Pair} */ _p, /** @type {string} */ kind) => void again.push(kind);
    p.pairState("a").pending = "incremental";
    await withStorage({ setItem: full }, () => p.exec(pair("a"), "full", async () => ({ kind: "full", mode: "apply", errors: [] }), false));
    assert.deepEqual(again, ["incremental"]);
  });
});

describe("the saved address is the normal form (bj6.301)", () => {
  test("case, default port, query and fragment are dropped", async () => {
    const p = make([pair("a")]);
    /** @type {any[]} */ const saved = [];
    p.saveConfig = async (/** @type {any} */ c) => (saved.push(c), true);
    p.ask = async () => true;
    p.store = { server: async () => null, list: async () => [], roles: async () => ({ target: [] }), read };
    assert.equal(await p.saveSettings({ ...p.cfg, baseUrl: " HTTPS://Other.Example:443/v/?x=1#f " }, "newtok"), true);
    assert.equal(saved[0].baseUrl, "https://other.example/v");
    assert.equal(JSON.parse(/** @type {string} */ (store.get(AUTH_KEY))).baseUrl, "https://other.example/v");
  });
});

describe("another spelling of the address is no move (bj6.336)", () => {
  const OLD = "HTTPS://Vikunja.Example:443/";

  for (const [name, stored] of [["a stored old spelling", OLD], ["no stored address", null]]) {
    test(`a Save over ${name} asks nothing and needs no token`, async () => {
      store.set(AUTH_KEY, JSON.stringify({ baseUrl: OLD, token: TOKEN }));
      const p = make([pair("a")]);
      p.cfg.baseUrl = OLD;
      /** @type {unknown[]} */ const asked = [];
      p.ask = async (/** @type {unknown[]} */ ...a) => (asked.push(a), null);
      p.saveConfig = async () => true;
      p.store = { server: async () => stored, list: async () => [], roles: async () => ({ target: ["t1"] }), read };
      assert.equal(await p.saveSettings({ ...p.cfg }, ""), true);
      assert.deepEqual([asked, toasts], [[], []]);
    });
  }

  test("a token bound to an old spelling is used for the normal form", () => {
    store.set(AUTH_KEY, JSON.stringify({ baseUrl: OLD, token: TOKEN }));
    assert.equal(make([pair("a")]).makeRemote().error, undefined);
  });
});

describe("settings panel and command UX (bj6.302, bj6.330)", () => {
  const COLS = [{ getGuid: () => "c-a", getName: () => "A", getConfiguration: () => ({}) }, { getGuid: () => "c-b", getName: () => "B", getConfiguration: () => ({}) }];
  /** @param {any} p */
  async function render(p) {
    answer = () => new Response("{}", { status: 404 });
    const root = settingsRoot();
    /** @type {string[]} */ const titles = [];
    p.data = { getAllCollections: async () => COLS };
    await p.renderSettings({ getElement: () => root, setTitle: (/** @type {string} */ t) => void titles.push(t) });
    return { root, titles, button: (/** @type {string} */ label) => nodes(root).find((n) => n.tag === "button" && n.textContent === label) };
  }

  test("the panel has a title", async () => {
    assert.deepEqual((await render(make([pair("a")]))).titles, ["Vikunja Sync"]);
  });

  for (const [label, member] of [["Save", "saveSettings"], ["Activate", "runCommand"]]) {
    test(`a second ${label} while one is open is ignored`, async () => {
      const p = make([{ ...pair("a"), active: false }]);
      p.store = { roles: async () => ({ target: ["t1"] }) };
      /** @type {() => void} */ let release = () => {};
      const gate = new Promise((r) => (release = () => r(undefined)));
      let calls = 0;
      p[member] = async () => (calls++, await gate, false);
      const { button } = await render(p);
      const b = button(label);
      // The platform fires no click on a disabled button.
      const click = () => void (b.disabled || b.onclick());
      click();
      click();
      await flush();
      assert.equal(calls, 1);
      release();
      await flush();
      assert.equal(b.disabled, false);
      click();
      await flush();
      assert.equal(calls, 2);
    });
  }

  for (const [label, member] of [["Save", "saveSettings"], ["Activate", "runCommand"]]) {
    test(`bj6.332: a redrawn ${label} starts nothing while the first one runs`, async () => {
      const p = make([{ ...pair("a"), active: false }]);
      p.store = { roles: async () => ({ target: ["t1"] }) };
      /** @type {() => void} */ let release = () => {};
      const gate = new Promise((r) => (release = () => r(undefined)));
      let calls = 0;
      p[member] = async () => (calls++, await gate, false);
      const first = (await render(p)).button(label);
      const other = (await render(p)).button(label); // a second panel, drawn before the run
      first.onclick();
      other.onclick();
      const { button } = await render(p); // the panel is rendered again
      button("Add pair").onclick(); // and its pair rows are redrawn
      const redrawn = button(label);
      assert.equal(redrawn.disabled, true);
      const click = () => void (redrawn.disabled || redrawn.onclick());
      click();
      await flush();
      assert.equal(calls, 1);
      release();
      await flush();
      assert.equal(redrawn.disabled, false);
      click();
      await flush();
      assert.equal(calls, 2);
    });
  }

  test("bj6.333: the command starts nothing while an Activate runs, and the other way round", async () => {
    const p = make([{ ...pair("a"), active: false }]);
    p.store = { roles: async () => ({ target: ["t1"] }) };
    p.pairsFor = async () => p.cfg.pairs;
    /** @type {() => void} */ let release = () => {};
    let gate = new Promise((r) => (release = () => r(undefined)));
    let calls = 0;
    p.runCommand = async () => (calls++, await gate, null);
    const { button } = await render(p);
    for (const [first, second] of [[() => button("Activate").onclick(), () => p.activate()], [() => p.activate(), () => button("Activate").onclick()]]) {
      calls = 0;
      gate = new Promise((r) => (release = () => r(undefined)));
      first();
      await flush();
      second();
      await flush();
      assert.equal(calls, 1);
      release();
      await flush();
    }
  });

  test("bj6.333: a second pair's Activate waits too", async () => {
    const p = make([{ ...pair("a"), active: false }, { ...pair("b"), active: false }]);
    p.store = { roles: async () => ({ target: ["t1"] }) };
    /** @type {() => void} */ let release = () => {};
    const gate = new Promise((r) => (release = () => r(undefined)));
    let calls = 0;
    p.runCommand = async () => (calls++, await gate, null);
    void p.activate("a");
    await flush();
    void p.activate("b");
    await flush();
    assert.equal(calls, 1);
    release();
    await flush();
  });

  test("bj6.337: an answered prompt leaves no cleanup entry", async () => {
    const p = make([pair("a")]);
    const answered = p.ask("t", "m", "Yes");
    toasts.at(-1).onPrimary();
    assert.equal(await answered, true);
    assert.deepEqual(p.cleanup, []);
  });

  test("Add pair picks an unpaired collection", async () => {
    const { root, button } = await render(make([pair("a")]));
    button("Add pair").onclick();
    button("Add pair").onclick();
    const chosen = nodes(root).filter((n) => n.tag === "select" && n.ariaLabel === "Collection").map((n) => n.children.find((/** @type {any} */ o) => o.selected).textContent);
    assert.deepEqual(chosen, ["A", "B", "Choose a collection"]);
  });

  test("the breaker prompt says how many it leaves out", async () => {
    const p = make([pair("a")]);
    const breaker = Array.from({ length: 30 }, (_, i) => ({ op: "delete", side: "thymer", ref: `g${i}`, title: `task ${i}` }));
    p.runCommand = async () => ({ kind: "full", mode: "apply", errors: [], halted: "breaker", plan: [], breaker });
    /** @type {string[]} */ const asked = [];
    p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => (asked.push(m), false);
    await p.syncNow(pair("a"));
    assert.match(asked[0] ?? "", /^30 deletions[^]*task 19\nand 10 more$/);
  });

  /** @param {any} p @param {string | null} open */
  const recordPanel = (p, open) => {
    p.ui.getActivePanel = () => ({ getActiveCollection: () => (open ? { getGuid: () => open } : null), getActiveRecord: () => ({ guid: "r-b" }) });
    p.data = { getAllCollections: async () => [["c-a", "r-a"], ["c-b", "r-b"]].map(([c, r]) => ({ getGuid: () => c, getAllRecords: async () => [{ guid: r }] })) };
  };
  for (const [name, open, want] of /** @type {Array<[string, string | null, string]>} */ ([
    ["a command in a record panel acts on that record's pair", null, "b"],
    ["an active collection wins over the open record", "c-a", "a"],
  ])) {
    test(name, async () => {
      const p = make([pair("a"), pair("b", 8)]);
      recordPanel(p, open);
      /** @type {string[]} */ const ran = [];
      await p.eachPair(async (/** @type {Pair} */ x) => void ran.push(x.id));
      assert.deepEqual(ran, [want]);
    });
  }
});

describe("an open settings panel after a reload (bj6.340)", () => {
  const own_ = "WS-PLUGIN-settings";
  /** @param {string | null} subId */
  const panel = (subId) => {
    const root = settingsRoot();
    return { root, getElement: () => root, setTitle() {}, getNavigation: () => (subId === null ? null : { type: "custom", subId }) };
  };

  test("only this plugin's panels that this instance has not drawn are drawn again", async () => {
    const p = make([pair("a")]);
    p.getGuid = () => "PLUGIN";
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll", getConfiguration: () => ({}) }] };
    const mine = panel(own_);
    const panels = [mine, panel("WS-OTHER-settings"), panel(null)];
    p.ui.getPanels = () => panels;
    let draws = 0;
    const render = p.renderSettings.bind(p);
    p.renderSettings = async (/** @type {any} */ x) => (draws++, render(x));
    p.redrawSettings();
    await flush();
    assert.deepEqual([draws, mine.root.children.length > 0, panels[1].root.children.length], [1, true, 0]);
    p.redrawSettings();
    await flush();
    assert.equal(draws, 1, "drawn once per instance");
  });

  test("the load run draws it", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    own("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, createElement: g.document.createElement });
    const p = /** @type {any} */ (new Plugin());
    p.getConfiguration = () => ({ custom: {} });
    p.data = {};
    p.ui = { addStatusBarItem: () => ({ setLabel() {}, setTooltip() {}, remove() {} }), registerCustomPanelType() {}, addCommandPaletteCommand: () => ({ remove() {} }) };
    let drawn = 0;
    p.redrawSettings = () => void drawn++;
    p.onLoad();
    t.mock.timers.tick(3_000);
    await flush();
    p.onUnload();
    assert.equal(drawn, 1);
  });
});

describe("the status after Audit (bj6.341)", () => {
  test("says Audit, not Dry run", async () => {
    const p = make([pair("a")]);
    const st = fakeStore();
    await st.ensureRecords(pair("a"), { activate: true });
    /** @type {any} */ let report;
    p.runCommand = async (/** @type {any} */ _p, /** @type {any} */ body) => (report = await body({ store: st, remote: fakeRemote(), config: p.cfg }));
    await p.audit(pair("a"));
    await p.exec(pair("a"), "full", async () => report, true);
    assert.match(p.lastText, /^Audit \d\d:\d\d/);
  });
});

describe("interval defaults (thymer-todo-a4x)", () => {
  test("a4x: the defaults equal plugin.json custom", () => {
    assert.deepEqual(DEFAULTS, JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).custom);
    const p = /** @type {any} */ (new Plugin());
    assert.deepEqual(p.cfg, DEFAULTS);
  });
});

describe("the project picker and a rejected token (thymer-todo-vep)", () => {
  test("vep: the project picker sends nothing while the token is rejected", async () => {
    const p = make([pair("a")]);
    p.haltAuth();
    assert.deepEqual(await p.loadProjects(), []);
    assert.equal(requests.length, 0);
  });

  test("vep: with no pair a rejected token is sent once, and again after a token event", async () => {
    const p = make([]);
    await p.loadProjects();
    await p.loadProjects();
    assert.equal(requests.length, 1);
    p.all({ type: "token" });
    await p.loadProjects();
    assert.equal(requests.length, 2);
  });
});
