// @ts-check
// plugin.js in node: AppPlugin, document and localStorage are stubbed so the module loads
// and its scheduling, status and Activate logic run against a counting fetch stub.

// @ts-ignore jsconfig.json sets no `types`, and /// <reference types="node" /> pulls the unrelated /home/dd/node_modules/punycode (outside the repo) into the check
import assert from "node:assert/strict";
// @ts-ignore same reason
import { beforeEach, describe, mock, test } from "node:test";
import { newCache, sync } from "../src/engine.js";
import { fakeRemote, fakeStore, task } from "./fakes.js";

const g = /** @type {any} */ (globalThis);
/** @type {Map<string, string>} */ let store = new Map();
const own = (/** @type {string} */ k, /** @type {unknown} */ value) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
own("AppPlugin", class {});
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

const { Plugin } = await import("../plugin.js");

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
  return p;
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

describe("Activate names the new target record (bj6.25)", () => {
  /** @param {any} p @param {string[]} asked @param {unknown[]} created */
  function wire(p, asked, created) {
    p.store = { roles: async () => ({ target: [] }), ensureRecords: async (/** @type {unknown} */ _pair, /** @type {unknown} */ o) => void created.push(o) };
    p.ui.getActivePanel = () => null;
    p.ui.getPanels = () => [];
    p.ask = async (/** @type {string} */ _t, /** @type {string} */ m) => (asked.push(m), true);
    p.runCommand = async () => null; // the dry run after the records is not under test
  }

  test("the project title names the record; one request", async () => {
    answer = () => new Response(JSON.stringify([{ id: 7, title: "Home Lab" }]), { status: 200, headers: { "x-pagination-total-pages": "1" } });
    const p = make([{ ...pair("a"), active: false }]);
    /** @type {string[]} */ const asked = [];
    /** @type {any[]} */ const created = [];
    wire(p, asked, created);
    await p.activate("a");
    assert.deepEqual(created, [{ createTarget: "Vikunja: Home Lab" }]);
    assert.equal(requests.length, 1);
  });

  test("an unreadable project list falls back to the ID", async () => {
    const p = make([{ ...pair("a"), active: false }]);
    /** @type {any[]} */ const created = [];
    wire(p, [], created);
    await p.activate("a");
    assert.deepEqual(created, [{ createTarget: "Vikunja: project 7" }]);
  });

  test("adopting the open record sends no request", async () => {
    const p = make([{ ...pair("a"), active: false }]);
    /** @type {any[]} */ const created = [];
    wire(p, [], created);
    p.openFreeRecord = async () => ({ guid: "g1", name: "Open" });
    await p.activate("a");
    assert.deepEqual(created, [{ adoptTarget: "g1" }]);
    assert.equal(requests.length, 0);
  });

  // bj6.94: an active pair whose target record was deleted must be recoverable
  for (const arg of ["a", undefined]) {
    test(`an active pair without a target is activated again (${arg ? "pairId" : "no argument"})`, async () => {
      const p = make([pair("a")]);
      /** @type {any[]} */ const created = [];
      wire(p, [], created);
      await p.activate(arg);
      assert.deepEqual(created, [{ createTarget: "Vikunja: project 7" }]);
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

describe("openLog (bj6.106)", () => {
  /** @param {any} roles */
  const open = async (roles) => {
    const p = make([pair("a")]);
    p.ui.getActivePanel = () => null;
    p.store = { roles: async () => roles };
    await p.openLog("conflicts");
    return toasts[0].message;
  };

  test("a target without log records points to Sync now", async () => {
    const msg = await open({ target: ["r"], conflicts: [], tombstones: [] });
    assert.match(msg, /Sync now/);
    assert.doesNotMatch(msg, /Activate pair/);
  });

  test("a missing target still points to Activate pair", async () => {
    const msg = await open({ target: [], conflicts: [], tombstones: [] });
    assert.match(msg, /Activate pair/);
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
    assert.doesNotMatch(p.lastText, /[Ww]arning/);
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
    await store.ensureRecords(pr, { createTarget: "Vikunja: P" });
    const target = /** @type {string} */ ((await store.roles(pr)).target[0]);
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
    remote.newRun();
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
    p.runCommand = async (/** @type {any} */ _pair, /** @type {any} */ body) => (seen.runs++, w.remote.newRun(), body(w.deps));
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

  test("without any callback ask() resolves false only at 120 s", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const p = make([]);
    /** @type {boolean | undefined} */ let answer;
    p.ask("t", "m", "ok").then((/** @type {boolean} */ v) => (answer = v));
    t.mock.timers.tick(119_999);
    await Promise.resolve();
    assert.equal(answer, undefined);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(answer, false);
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
  for (const [mode, setup, MSG] of /** @type {Array<[string, (p: any) => void, RegExp]>} */ ([
    ["Web Lock held elsewhere", () => useNavigator({ locks: { request: async (/** @type {string} */ _n, /** @type {any} */ _o, /** @type {(l: unknown) => unknown} */ cb) => cb(null) } }), /Another window runs this pair/],
  ])) {
    for (const name of ["Sync now", "Dry run", "Audit", "Activate"]) {
      test(`${name}, ${mode}: one toast and the status`, async () => {
        const p = make([pair("a")]);
        setup(p);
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
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll" }] };
    /** @type {() => void} */ let release = () => {};
    const gate = new Promise((r) => (release = () => r(undefined)));
    own("fetch", async () => (await gate, new Response(JSON.stringify([{ id: 7, title: "Home Lab" }]), { status: 200, headers: { "x-pagination-total-pages": "1" } })));
    const render = p.renderSettings({ getElement: () => root });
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
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll" }] };
    /** @type {any[]} */ const saved = [];
    p.saveSettings = async (/** @type {any} */ d) => void saved.push(d);
    await p.renderSettings({ getElement: () => root });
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
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll" }] };
    const seen = { scans: 0 };
    /** @type {any[]} */ const created = [];
    p.store = { roles: async () => (seen.scans++, { target: ["t1"] }), ensureRecords: async (/** @type {unknown} */ _p, /** @type {unknown} */ o) => void created.push(o) };
    await p.renderSettings({ getElement: () => root });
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
    const p = make([pair("a")]);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll" }] };
    await p.renderSettings({ getElement: () => root });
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

describe("a rejected token stops at the first request (bj6.134)", () => {
  test("plugin load sends exactly one authenticated request and halts every pair", async (/** @type {any} */ t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    own("window", { addEventListener() {}, removeEventListener() {} });
    own("DateTime", {});
    answer = tokenAnswers(401);
    const pr = { ...pair("a"), collectionGuid: "C1" };
    const p = /** @type {any} */ (new Plugin());
    p.getConfiguration = () => ({ custom: { baseUrl: "https://vikunja.example", pairs: [pr, pair("b", 8)] } });
    p.data = {};
    p.ui = {
      addToaster: () => ({ destroy() {} }),
      addStatusBarItem: () => ({ setLabel() {}, setTooltip() {}, remove() {} }),
      registerCustomPanelType() {},
      addCommandPaletteCommand: () => ({ remove() {} }),
    };
    p.onLoad();
    p.store = fakeStore();
    await p.store.ensureRecords(pr, { createTarget: "Vikunja: P" });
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

  test("Test connection with a rejected token halts every pair; the next tick sends nothing", async () => {
    answer = tokenAnswers(401);
    const p = make([pair("a"), pair("b")]);
    await p.testConnection();
    assert.equal(p.pairState("a").authHalt, true);
    assert.equal(p.pairState("b").authHalt, true);
    assert.match(p.lastText, /Token rejected/);
    requests.length = 0;
    p.all({ type: "tick" });
    await flush();
    assert.deepEqual(requests, []);
  });

  test("positive control: an accepted token sets no halt", async () => {
    answer = tokenAnswers(200);
    const p = make([pair("a")]);
    await p.testConnection();
    assert.equal(p.pairState("a").authHalt, false);
  });
});

describe("the pair controls are named for screen readers (bj6.138)", () => {
  /** @param {(url: string) => Response} projects */
  async function labels(projects) {
    answer = projects;
    const p = make([pair("a")]);
    const root = settingsRoot();
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll" }] };
    await p.renderSettings({ getElement: () => root });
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
    p.data = { getAllCollections: async () => [{ getGuid: () => "c-a", getName: () => "Coll" }] };
    await p.renderSettings({ getElement: () => root });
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
