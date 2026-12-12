// Tests the request-budget gate of diagnostics/plugin.js (ticket thymer-todo-hvy). Run: node scripts/test-diagnostics-budget.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
const src = fs.readFileSync(new URL("../diagnostics/plugin.js", import.meta.url), "utf8");
let fetchCalls = 0;
let lastInit;
const load = () => new Function("AppPlugin", "navigator", "location", "localStorage", "fetch",
  src + "\n;return { Plugin, BUDGET, plannedRequests, checkBudget, checkRequestCap, PROBES, QUESTIONS, aggregate, FIXTURES };")(
  class AppPlugin {}, { userAgent: "test" }, { origin: "test" }, { getItem: () => null, setItem() {} },
  async (_url, init) => { fetchCalls++; lastInit = init; return { ok: true, status: 200, headers: new Map(), clone() { return { json: async () => ({}) }; } }; });
const L = load();
const plugin = (custom) => { const p = new L.Plugin(); p.getConfiguration = () => ({ custom }); p.writeLine = async () => {}; return p; };

// 1. the approval gate
assert.throws(() => L.checkBudget(100, 99), /Refused/);
assert.throws(() => L.checkBudget(100, 0), /Refused/); // no approval set = refused
L.checkBudget(100, 100);
// 2. the per-command cap
assert.throws(() => L.checkRequestCap(4, 3), /Request cap 3 reached/);
L.checkRequestCap(3, 3);
L.checkRequestCap(999, 0); // no cap configured: only "start" and fixtures are gated, by checkBudget
// 3. the plan is the sum of the budgets of the Vikunja probes
const vk = L.QUESTIONS.filter((q) => L.PROBES[q] && L.PROBES[q].vikunja);
assert.equal(vk.length, 8);
assert.equal(L.plannedRequests(vk), vk.reduce((n, q) => n + L.BUDGET[q], 0));
assert.ok(vk.every((q) => L.BUDGET[q] > 0), "every Vikunja probe has a budget");
// 4. vk stops at the cap: exactly `cap` requests leave
{
  const p = plugin({ baseUrl: "https://example.org", token: "t", maxRequests: 3 });
  fetchCalls = 0;
  for (let i = 0; i < 3; i++) await p.vk("GET", "/x");
  await assert.rejects(() => p.vk("GET", "/x"), /Request cap 3 reached/);
  assert.equal(fetchCalls, 3);
}
// 5. "start" refuses before any request when the approval is too small
{
  const p = plugin({ baseUrl: "https://example.org", token: "t", maxRequests: 10 });
  fetchCalls = 0;
  await assert.rejects(() => p.start(), /Refused: this needs up to \d+ Vikunja requests/);
  assert.equal(fetchCalls, 0);
}
// 5b. vk never follows a redirect (the token must not leave the configured address) and has a timeout
{
  const p = plugin({ baseUrl: "https://example.org", token: "[REDACTED:API key param]", maxRequests: 10 });
  await p.vk("GET", "/x");
  assert.equal(lastInit.redirect, "error");
  assert.ok(lastInit.signal, "fetch gets an abort signal");
}
// 5c. cleanUp keeps exactly the objects that failed: 'vikunja-task 12' failing must not keep deleted 'vikunja-task 1'
{
  const p = plugin({ baseUrl: "https://example.org", token: "[REDACTED:API key param]", maxRequests: 10 });
  let saved;
  p.readStateFromRecord = async () => ({ phase: "x", step: 0, results: {}, notes: {}, objects: [{ kind: "vikunja-task", id: 1 }, { kind: "vikunja-task", id: 12 }] });
  p.saveState = async (st) => { saved = st; };
  p.vk = async (method, path) => ({ status: method === "GET" && path.endsWith("/12") ? 200 : method === "GET" ? 404 : 204, ok: true, json: null });
  await p.cleanUp();
  assert.deepEqual(saved.objects.map((o) => o.id), [12]);
}
// 5d. vk refuses a non-loopback http address before any request (bj6.93): the token must not leave in clear text.
// Uses the real vk with a mocked fetch. cleanUp must keep the object and not report "cleaned".
{
  const bad = plugin({ baseUrl: "http://not-loopback.example", token: "SECRET", maxRequests: 10 });
  fetchCalls = 0;
  await assert.rejects(() => bad.vk("GET", "/x"), /Address refused/);
  assert.equal(fetchCalls, 0);
  let saved;
  bad.readStateFromRecord = async () => ({ phase: "x", step: 0, results: {}, notes: {}, objects: [{ kind: "vikunja-task", id: 1 }] });
  bad.saveState = async (st) => { saved = st; };
  await bad.cleanUp();
  assert.equal(fetchCalls, 0);
  assert.deepEqual(saved.objects.map((o) => o.id), [1]);
  assert.notEqual(saved.phase, "cleaned");
  for (const baseUrl of ["http://127.0.0.1", "https://example.org"]) await plugin({ baseUrl, token: "SECRET", maxRequests: 10 }).vk("GET", "/x");
}
// 5e. a failed label lookup (401) keeps the tracked label; an empty 200 list drops it; a list with the id keeps it (bj6.97)
{
  const run = async (lookup) => {
    const p = plugin({ baseUrl: "https://example.org", token: "SECRET", maxRequests: 10 });
    let saved;
    p.readStateFromRecord = async () => ({ phase: "x", step: 0, results: {}, notes: {}, objects: [{ kind: "vikunja-label", id: 7 }] });
    p.saveState = async (st) => { saved = st; };
    p.vk = async (method, path) => (method === "DELETE" ? { status: 200, ok: true, json: null } : lookup);
    await p.cleanUp();
    return saved;
  };
  const denied = await run({ status: 401, ok: false, json: { message: "no" } });
  assert.deepEqual(denied.objects, [{ kind: "vikunja-label", id: 7 }]);
  assert.notEqual(denied.phase, "cleaned");
  const empty = await run({ status: 200, ok: true, json: [] });
  assert.deepEqual(empty.objects, []);
  assert.equal(empty.phase, "cleaned");
  const found = await run({ status: 200, ok: true, json: [{ id: 7 }] });
  assert.deepEqual(found.objects.map((o) => o.id), [7]);
  // bj6.104: unknown is not absent. Ten full pages (over 500 labels, id 7 unseen) and a 200 body that is no array keep the label.
  const capped = await run({ status: 200, ok: true, json: Array.from({ length: 50 }, (_, i) => ({ id: 1000 + i })) });
  assert.deepEqual(capped.objects, [{ kind: "vikunja-label", id: 7 }]);
  assert.notEqual(capped.phase, "cleaned");
  const odd = await run({ status: 200, ok: true, json: { message: "not a list" } });
  assert.deepEqual(odd.objects, [{ kind: "vikunja-label", id: 7 }]);
  assert.notEqual(odd.phase, "cleaned");
}
// 5f. the last aggregate step fails when its own observation is bad, not only when an earlier step failed (bj6.96)
// Q2.3 "untested when no pasted copy is found" stays non-blocking by design: only a 'fail' earlier step blocks.
{
  const ctx = (results, notes, line) => ({ state: () => ({ results, notes }), plugin: { data: { getLineItem: () => line } } });
  const q2 = L.PROBES.Q2.steps[L.PROBES.Q2.steps.length - 1].check;
  const q3 = L.PROBES.Q3.steps[1].check;
  const n2 = { line: "g", dev: "other-device", t1: Date.now(), via: "x" };
  assert.equal((await q2(ctx({}, { Q2: n2 }, { props: {} }))).outcome, "fail"); // meta missing
  assert.equal((await q2(ctx({}, { Q2: n2 }, { props: { "davdittrich.vikunja-sync.diag-test": "v2" } }))).outcome, "pass");
  assert.equal((await q2(ctx({ "Q2.1": "fail" }, { Q2: n2 }, { props: { "davdittrich.vikunja-sync.diag-test": "v2" } }))).outcome, "fail");
  assert.equal((await q2(ctx({ "Q2.1": "untested" }, { Q2: n2 }, { props: { "davdittrich.vikunja-sync.diag-test": "v2" } }))).outcome, "pass");
  const rec = { getLineItems: async () => [{ segments: [{ text: "Q3 answer: undone" }] }] };
  const q3ctx = (line) => Object.assign(ctx({}, { Q3: { b: "b" } }, line), { diagRecord: async () => rec });
  assert.equal((await q3(q3ctx(null))).outcome, "fail"); // line b gone
  assert.equal((await q3(q3ctx({ guid: "b" }))).outcome, "pass");
}
// 5g. fixtures() reads the record state first: it must not write a stale cached copy over another device's VS-STATE (bj6.131)
{
  const p = plugin({ baseUrl: "https://example.org", token: "t", maxRequests: 120 });
  const fresh = { phase: "running", step: 0, results: {}, objects: [], notes: { "done.Q2": true } };
  p._state = { phase: "running", step: 0, results: {}, objects: [], notes: {} };
  p.readStateFromRecord = async () => (p._state = fresh);
  let seen;
  const orig = L.FIXTURES.create;
  L.FIXTURES.create = async (ctx) => { seen = ctx.state(); };
  try { await p.fixtures(); } finally { L.FIXTURES.create = orig; }
  assert.equal(seen, fresh);
}
// 5h. a second command is refused while one runs: it must not reset the request counter of the running one (bj6.132)
{
  const p = plugin({ baseUrl: "https://example.org", token: "t", maxRequests: 10 });
  let release;
  let ran2 = false;
  const first = p.guard(() => new Promise((r) => { release = r; }));
  p._reqs = 5;
  await p.guard(async () => { ran2 = true; });
  assert.equal(ran2, false);
  assert.equal(p._reqs, 5);
  release();
  await first;
  await p.guard(async () => { ran2 = true; });
  assert.equal(ran2, true, "the flag clears when the command ends");
  await p.guard(async () => { throw new Error("boom"); });
  ran2 = false;
  await p.guard(async () => { ran2 = true; });
  assert.equal(ran2, true, "the flag clears when the command throws");
}
// 5i. start() keeps the tracked objects and the project/fixtures notes of an earlier run (bj6.133)
{
  const p = plugin({});
  p.collection = async () => ({});
  const prev = { phase: "running", step: 3, results: { Q1: "pass" }, objects: [{ kind: "vikunja-project", id: 9 }], notes: { "project.VS-Diag-S": 9, fixtures: { project: 9 }, "done.Q2": true } };
  p.readStateFromRecord = async () => (p._state = prev);
  let saved;
  p.saveState = async (st) => { saved = st; throw new Error("stop after the first save"); };
  await assert.rejects(() => p.start(), /stop after the first save/);
  assert.deepEqual(saved.objects, prev.objects);
  assert.equal(saved.notes["project.VS-Diag-S"], 9);
  assert.deepEqual(saved.notes.fixtures, { project: 9 });
  assert.equal(saved.phase, "running");
  assert.deepEqual(saved.results, {});
  assert.equal(saved.notes["done.Q2"], undefined);
}
// 5j. a complete clean up blanks custom.token (bj6.145); an incomplete one keeps it
{
  const run = async (vkStatus) => {
    const p = plugin({ baseUrl: "https://example.org", token: "t", maxRequests: 10 });
    const conf = { ver: 1, custom: { baseUrl: "https://example.org", token: "t", maxRequests: 10 } };
    let saved = null;
    p.data = { getPluginByGuid: async () => ({ getConfiguration: () => conf, saveConfiguration: async (c) => { saved = c; return true; } }) };
    p.getGuid = () => "g";
    p.readStateFromRecord = async () => ({ phase: "x", step: 0, results: {}, notes: {}, objects: [{ kind: "vikunja-task", id: 1 }] });
    p.saveState = async () => {};
    p.vk = async () => ({ status: vkStatus, ok: true, json: null });
    await p.cleanUp();
    return saved;
  };
  const done = await run(404);
  assert.equal(done.custom.token, "");
  assert.equal(done.custom.baseUrl, "https://example.org");
  assert.equal(await run(200), null);
}
// 6. the bulk call stays off unless approved: run the Q7 probe against a fake server and look at the requests (bj6.146)
{
  const run = async (allowBulk) => {
    const calls = [];
    let n = 0;
    const ctx = {
      inputs: { allowBulk },
      state: () => ({ notes: {}, objects: [], results: {} }),
      saveState: async () => {},
      trackQuiet() {},
      writeLine: async () => {},
      vk: async (method, path) => {
        calls.push(method + " " + path);
        return { status: 200, ok: true, json: method === "GET" ? [] : { id: ++n }, headers: new Map() };
      },
    };
    await L.PROBES.Q7.run(ctx);
    return calls;
  };
  const bulk = (calls) => calls.filter((c) => c === "POST /api/v1/tasks/bulk").length;
  assert.equal(bulk(await run(false)), 0);
  assert.equal(bulk(await run(true)), 1, "control: the probe reaches the bulk call when approved");
}
console.log("budget gate: all tests passed");
