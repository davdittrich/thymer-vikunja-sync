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
own("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {} });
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
