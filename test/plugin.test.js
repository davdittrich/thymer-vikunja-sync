// @ts-check
// plugin.js in node: AppPlugin, document and localStorage are stubbed so the module loads
// and its scheduling, status and Activate logic run against a counting fetch stub.

// @ts-ignore jsconfig.json sets no `types`, and /// <reference types="node" /> pulls the unrelated /home/dd/node_modules/punycode (outside the repo) into the check
import assert from "node:assert/strict";
// @ts-ignore same reason
import { beforeEach, describe, test } from "node:test";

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
    answer = () => new Response(JSON.stringify([{ id: 7, title: "Home Lab" }]), { status: 200 });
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
