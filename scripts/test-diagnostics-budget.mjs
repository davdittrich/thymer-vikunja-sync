// Tests the request-budget gate of diagnostics/plugin.js (ticket thymer-todo-hvy). Run: node scripts/test-diagnostics-budget.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
const src = fs.readFileSync(new URL("../diagnostics/plugin.js", import.meta.url), "utf8");
let fetchCalls = 0;
let lastInit;
const store = new Map(); // localStorage: the device id must stay the same
const inits = [];
const waits = []; // every setTimeout delay the plugin asked for; all of them run at once (bj6.303)
let respond = null; // a test may answer a request itself
const load = () => new Function("AppPlugin", "navigator", "location", "localStorage", "fetch", "DateTime", "setTimeout",
  src + "\n;return { Plugin, BUDGET, plannedRequests, checkBudget, checkRequestCap, PROBES, QUESTIONS, aggregate, FIXTURES, deviceId };")(
  class AppPlugin {}, { userAgent: "test" }, { origin: "test" }, { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
  async (_url, init) => { fetchCalls++; lastInit = init; inits.push(init); return (respond && respond()) || { ok: true, status: 200, headers: new Map(), clone() { return { json: async () => ({}) }; } }; },
  { dateOnly: (y, m, d) => ({ value: () => ({ d: "" + y + String(m + 1).padStart(2, "0") + String(d).padStart(2, "0") }) }) },
  (fn, ms) => { waits.push(ms); return setTimeout(fn); });
const L = load();
const plugin = (custom) => { const p = new L.Plugin(); p.getConfiguration = () => ({ custom }); p.getWorkspaceGuid = () => "ws"; p.writeLine = async () => {}; return p; };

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
// A fake probe context. saveState snapshots the tracked ids; `unsaved` lists ids a later request would find unpersisted.
const fakeCtx = (answer) => {
  const st = { phase: "running", notes: {}, objects: [], results: {} };
  let persisted = new Set();
  const unsaved = [];
  const lines = [];
  const calls = [];
  let n = 0;
  const check = (kind) => unsaved.push(...st.objects.filter((o) => o.kind === kind && !persisted.has(o.id)).map((o) => o.id));
  const rec = {
    guid: "rec",
    getLineItems: async () => [],
    createLineItem: async (parent, _after, type, segments) => {
      check("thymer-record");
      const line = { guid: "line" + ++n, parent: parent && parent.guid, type, segments, setMetaProperty: async () => true };
      lines.push(line);
      return line;
    },
  };
  const ctx = {
    inputs: {},
    state: () => st,
    saveState: async () => { persisted = new Set(st.objects.map((o) => o.id)); },
    trackQuiet: (o) => st.objects.push(o),
    writeLine: async () => {},
    collection: async () => ({ createRecord: () => "rec" }),
    findRecord: async () => rec,
    vk: async (method, path, body) => {
      check("vikunja-label");
      calls.push({ method, path, body });
      const given = answer && answer(method, path, body);
      return given || { status: 200, ok: true, json: method === "GET" ? [] : { id: ++n }, headers: new Map() };
    },
  };
  return { ctx, st, unsaved, lines, calls };
};
// 7. every label and every test record is persisted as soon as it exists (bj6.217)
{
  const q7 = fakeCtx();
  await L.PROBES.Q7.run(q7.ctx);
  assert.equal(q7.st.objects.filter((o) => o.kind === "vikunja-label").length, 5);
  assert.deepEqual(q7.unsaved, []);
  const q10 = fakeCtx((method, path, body) => { if (body && body.title === "vs10-other") throw new Error("page closed"); });
  await assert.rejects(() => L.PROBES.Q10.run(q10.ctx), /page closed/);
  assert.deepEqual(q10.unsaved, []);
  const q3 = fakeCtx();
  await L.PROBES.Q3.run(q3.ctx);
  assert.equal(q3.lines.length, 3);
  assert.deepEqual(q3.unsaved, []);
}
// 8. fixtures: CUJ 1 of the design - 40 Thymer tasks, 35 Vikunja tasks, 30 match by title and due date, 45 links (bj6.230)
{
  const f = fakeCtx();
  await L.FIXTURES.create(f.ctx);
  const local = f.lines.filter((l) => l.type === "task").map((l) => {
    const when = l.segments.find((s) => s.type === "datetime");
    return { guid: l.guid, parent: l.parent, title: l.segments.filter((s) => s.type === "text").map((s) => s.text).join("").trim(), due: when ? when.text.d : null };
  });
  const puts = f.calls.filter((c) => c.method === "PUT" && /\/projects\/\d+\/tasks$/.test(c.path));
  const remote = puts.map((c) => ({ title: c.body.title, due: c.body.due_date ? c.body.due_date.slice(0, 10).replaceAll("-", "") : null }));
  assert.equal(local.length, 40);
  assert.equal(remote.length, 35);
  const key = (t) => JSON.stringify([t.title, t.due]);
  const theirs = new Set(remote.map(key));
  const matches = local.filter((t) => t.due && theirs.has(key(t))).length;
  assert.equal(matches, 30);
  assert.equal(matches + (local.length - matches) + (remote.length - matches), 45);
  assert.equal(new Set(local.map(key)).size, 40, "no ambiguous Thymer key");
  assert.equal(new Set(remote.map(key)).size, 35, "no ambiguous Vikunja key");
  // the three parent-child pairs are the same on both sides, so the first sync has no hierarchy to reconcile
  const mine = local.filter((t) => t.parent).map((t) => local.find((p) => p.guid === t.parent).title + ">" + t.title).sort();
  const ids = new Map(f.st.objects.filter((o) => o.kind === "vikunja-task").map((o, i) => [String(o.id), puts[i].body.title]));
  const rels = f.calls.filter((c) => c.path.endsWith("/relations")).map((c) => ids.get(c.path.split("/")[4]) + ">" + ids.get(String(c.body.other_task_id))).sort();
  assert.equal(mine.length, 3);
  assert.deepEqual(mine, rels);
  assert.deepEqual(f.unsaved, []);
}
// 9. clean up never deletes by cached id on another server or in another workspace (bj6.197)
{
  const run = async (stored, command) => {
    const p = plugin({ baseUrl: "https://b.example.org", token: "[REDACTED:API key param]", maxRequests: 500 });
    const st = { phase: "running", step: 0, results: {}, notes: {}, objects: [{ kind: "vikunja-task", id: 1 }], ...stored };
    p.readStateFromRecord = async () => (p._state = st);
    p.collection = async () => ({});
    let saved = null;
    p.saveState = async (s) => { saved = s; };
    p.vk = async () => ({ status: 404, ok: true, json: null });
    let deletes = 0;
    const orig = p.vk;
    p.vk = async (m, path) => { if (m === "DELETE") deletes++; return orig(m, path); };
    const create = L.FIXTURES.create;
    L.FIXTURES.create = async (ctx) => { await ctx.saveState(ctx.state()); };
    let error = "";
    try { await command(p); } catch (e) { error = e.message; } finally { L.FIXTURES.create = create; }
    return { error, saved, deletes };
  };
  for (const stored of [{ server: "https://a.example.org", workspace: "ws" }, { server: "https://b.example.org", workspace: "other" }]) {
    for (const command of [(p) => p.cleanUp(), (p) => p.fixtures(), (p) => p.start()]) {
      const r = await run(stored, command);
      assert.match(r.error, /Refused/);
      assert.equal(r.deletes, 0);
      assert.equal(r.saved, null);
    }
  }
  const same = await run({ server: "https://b.example.org", workspace: "ws" }, (p) => p.cleanUp());
  assert.equal(same.deletes, 1);
  assert.deepEqual(same.saved.objects, []);
  // the first command that runs on a state records where its objects live
  const fresh = await run({ objects: [] }, (p) => p.fixtures());
  assert.equal(fresh.error, "");
  assert.equal(p9state(fresh), "https://b.example.org ws");
  function p9state(r) { return r.saved.server + " " + r.saved.workspace; }
  // a Thymer-only start keeps the server of the Vikunja objects still tracked
  const only = plugin({});
  only.collection = async () => ({});
  only.readStateFromRecord = async () => (only._state = { phase: "running", step: 0, results: {}, notes: {}, server: "https://a.example.org", workspace: "ws", objects: [{ kind: "vikunja-task", id: 1 }] });
  let first;
  only.saveState = async (s) => { first = s; throw new Error("stop after the first save"); };
  await assert.rejects(() => only.start(), /stop after the first save/);
  assert.equal(first.server, "https://a.example.org");
}
// 10. a failed persistence call is an error, not silence (bj6.218)
{
  const state = { segments: [{ text: 'VS-STATE {}' }], setSegments: async () => false };
  const p = plugin({});
  p.diagRecord = async () => ({ getLineItems: async () => [state] });
  await assert.rejects(() => p.saveState({ objects: [] }), /setSegments/);
  p.diagRecord = async () => ({ getLineItems: async () => [], createLineItem: async () => null });
  await assert.rejects(() => p.saveState({ objects: [] }), /createLineItem/);
  const said = [];
  p.writeLine = async (t) => { said.push(t); };
  p.data = { getPluginByGuid: async () => ({ getConfiguration: () => ({ custom: { token: "[REDACTED:API key param]" } }), saveConfiguration: async () => false }) };
  p.getGuid = () => "g";
  await p.blankToken();
  assert.match(said.at(-1), /Could not blank custom\.token/);
}
// 11. Q7 parity compares the related tasks and their projects, not only the relation kinds (bj6.219)
{
  const run = async (parentOnGet) => {
    const tasks = Array.from({ length: 58 }, (_, i) => ({ id: i + 1, title: "vs7-" + i, updated: "u", related_tasks: i ? {} : { parenttask: [{ id: 1, project_id: 7 }] } }));
    const f = fakeCtx((method, path) => {
      if (method !== "GET") return null;
      const one = /^\/api\/v1\/tasks\/(\d+)$/.exec(path);
      if (one) {
        const t = tasks[Number(one[1]) - 1];
        const json = one[1] === "1" ? { ...t, related_tasks: { parenttask: [parentOnGet] } } : t;
        return { status: t ? 200 : 404, ok: !!t, json: json || null, headers: new Map() };
      }
      return { status: 200, ok: true, json: path.startsWith("/api/v1/tasks") && /[&?]page=1$/.test(path) ? tasks : [], headers: new Map() };
    });
    return (await L.PROBES.Q7.run(f.ctx)).observed;
  };
  assert.match(await run({ id: 1, project_id: 7 }), /parity differences: none/);
  assert.match(await run({ id: 99, project_id: 7 }), /parity differences: \{"related_tasks":1\}/);
  assert.match(await run({ id: 1, project_id: 8 }), /parity differences: \{"related_tasks":1\}/);
}
// 12. Q8 claims only what it observes: Vikunja keeps the HTML; the converter is not run (bj6.220)
{
  const f = fakeCtx((method) => (method === "GET" ? { status: 200, ok: true, json: { description: "<p>plain text</p>" }, headers: new Map() } : null));
  assert.match((await L.PROBES.Q8.run(f.ctx)).observed, /^Vikunja keeps this HTML/);
}
// 13. every Q1 request can time out, the control included (bj6.225)
{
  const p = plugin({ baseUrl: "https://example.org", token: "[REDACTED:API key param]", maxRequests: 10 });
  inits.length = 0;
  await L.PROBES.Q1.run({ vk: (m, path) => p.vk(m, path), state: () => ({ notes: {} }) });
  assert.equal(inits.length, 3);
  assert.ok(inits.every((i) => i && i.signal instanceof AbortSignal), "every fetch gets an abort signal");
}
// 14. an untested manual check keeps the step open (bj6.226)
{
  const run = async (answer) => {
    const p = plugin({});
    const notes = { "step.Q12": 1 };
    for (const q of L.QUESTIONS) if (q !== "Q12") notes["done." + q] = true;
    const st = { phase: "running", step: 0, results: {}, objects: [], notes };
    p.readStateFromRecord = async () => (p._state = st);
    p.saveState = async () => {};
    p.diagRecord = async () => ({ getLineItems: async () => (answer ? [{ segments: [{ text: answer }] }] : []) });
    const said = [];
    p.writeLine = async (t) => { said.push(t); };
    await p.next();
    return { st, said: said.join("\n") };
  };
  const open = await run(null);
  assert.equal(open.st.notes["step.Q12"], 1);
  assert.ok(!open.st.notes["done.Q12"]);
  assert.match(open.said, /Q12 step 1\/1: Open the task vs12/);
  assert.doesNotMatch(open.said, /manual steps finished/);
  const closed = await run("Q12 answer: 15");
  assert.equal(closed.st.notes["done.Q12"], true);
  assert.match(closed.said, /manual steps finished/);
}
// 15. a single device can skip Q2's second-device step; without the answer it stays open (bj6.255)
{
  const run = async (answer, results = {}) => {
    const p = plugin({});
    const notes = { "step.Q2": L.PROBES.Q2.steps.length, Q2: { dev: null } };
    for (const q of L.QUESTIONS) if (q !== "Q2") notes["done." + q] = true;
    const st = { phase: "running", step: 0, results, objects: [], notes };
    // the step-3 device is this one: take its id from the check itself
    const { deviceId } = L;
    notes.Q2.dev = deviceId();
    p.readStateFromRecord = async () => (p._state = st);
    p.saveState = async () => {};
    p.diagRecord = async () => ({ getLineItems: async () => [].concat(answer ?? []).map((text) => ({ segments: [{ text }] })) });
    const said = [];
    p.writeLine = async (t) => { said.push(t); };
    await p.next();
    return { st, said: said.join("\n") };
  };
  const open = await run(null);
  assert.ok(!open.st.notes["done.Q2"]);
  // bj6.271: an answer written before the step's last prompt is an earlier run's and does not count
  assert.ok(!(await run(["Q2 answer: skip", "Q2 step 4/4: prompt"])).st.notes["done.Q2"]);
  assert.equal((await run(["Q2 step 4/4: prompt", "Q2 answer: skip"])).st.notes["done.Q2"], true);
  assert.match(open.said, /Q2 answer: skip/);
  const skipped = await run("Q2 answer: skip");
  assert.equal(skipped.st.notes["done.Q2"], true);
  assert.equal(skipped.st.results.Q2, "untested");
  assert.equal((await run("Q2 answer: skip", { "Q2.1": "fail" })).st.results.Q2, "fail");
}
// 16. /api/v1/info needs no token and gets none (bj6.308 b)
{
  const p = plugin({ baseUrl: "https://example.org", token: "t", maxRequests: 10 });
  await p.vk("GET", "/api/v1/info");
  assert.equal(lastInit.headers.Authorization, undefined);
  await p.vk("GET", "/api/v1/projects");
  assert.equal(lastInit.headers.Authorization, "Bearer t", "control: every other path carries the token");
}
// 17. a failed automatic probe leaves no manual step that reads its missing notes (bj6.308 c)
{
  const p = plugin({});
  const said = [];
  p.writeLine = async (t) => { said.push(t); };
  p.collection = async () => ({}); // no createRecord: every probe throws
  p.data = { getPluginByGuid: async () => ({ getConfiguration: () => ({}), saveConfiguration: async () => true }) };
  p.getGuid = () => "g";
  p.readStateFromRecord = async () => p.loadState();
  p.saveState = async (st) => { p._state = st; };
  await p.start();
  for (const q of ["Q2", "Q3", "Q13", "Q15"]) assert.equal(p._state.notes["done." + q], true, q + " is closed");
  await p.next();
  assert.match(said.at(-1), /No manual steps left/);
}
// 18. any 127.x.x.x address is loopback, as in the sync plugin (bj6.308 d)
for (const baseUrl of ["http://127.0.0.2", "http://127.255.1.1"]) await plugin({ baseUrl, token: "t", maxRequests: 10 }).vk("GET", "/x");
for (const baseUrl of ["http://128.0.0.1", "http://127.0.0.1.example.org"]) await assert.rejects(() => plugin({ baseUrl, token: "t", maxRequests: 10 }).vk("GET", "/x"), /Address refused/);
// 19. Q13.cfg never passes without a saved configuration (bj6.308 e)
{
  const run = async (me) => {
    const p = plugin({});
    p.data = { getPluginByGuid: async () => me };
    p.getGuid = () => "g";
    const st = { phase: "running", step: 0, results: {}, objects: [], notes: {} };
    const said = [];
    let error = "";
    await L.PROBES.Q13.last({ plugin: p, state: () => st, saveState: async () => {}, writeLine: async (t) => { said.push(t); } }).catch((e) => { error = e.message; });
    return { error, said: said.join("\n"), flag: st.notes.q13cfg };
  };
  const conf = (save) => ({ getConfiguration: () => ({}), saveConfiguration: save });
  const gone = await run(null);
  assert.match(gone.error, /getPluginByGuid/);
  assert.equal(gone.flag, undefined, "no pending flag: the next onLoad must not report a pass");
  assert.match((await run(conf(async () => true))).said, /Q13\.cfg pass/);
  for (const save of [async () => false, async () => { throw new Error("denied"); }]) {
    const bad = await run(conf(save));
    assert.match(bad.said, /Q13\.cfg fail/);
    assert.equal(bad.flag, "done");
  }
}
// 20. Retry-After: seconds (0 included) or an HTTP date; 2 s without the header (bj6.308 f)
{
  const run = async (retryAfter) => {
    const p = plugin({ baseUrl: "https://example.org", token: "t", maxRequests: 10 });
    let said = "";
    p.writeLine = async (t) => { said += t; };
    let n = 0;
    respond = () => (n++ ? null : { ok: false, status: 429, headers: new Headers(retryAfter === null ? {} : { "retry-after": retryAfter }), clone() { return { json: async () => ({}) }; } });
    await p.vk("GET", "/x");
    respond = null;
    return Number(/waiting ([\d.]+) s/.exec(said)[1]);
  };
  assert.equal(await run("0"), 0);
  assert.equal(await run("7"), 7);
  assert.equal(await run(null), 2);
  assert.equal(await run("soon"), 2);
  const date = await run(new Date(Date.now() + 5000).toUTCString()); // an HTTP date has whole seconds
  assert.ok(date > 3.5 && date <= 5, "about 5 s, got " + date);
}
// 21. onUnload removes the commands and the Q13 status bar item and stops the delayed runs (bj6.308 a)
{
  const p = plugin({ autorun: "start#1" });
  store.set("davdittrich.vikunja-sync.diag", JSON.stringify({ notes: { q13cfg: "pending" } }));
  let added = 0;
  const removed = [];
  p.ui = { addCommandPaletteCommand: ({ label }) => { added++; return { remove: () => removed.push(label) }; } };
  let guarded = 0;
  p.guard = async () => { guarded++; };
  p.onLoad();
  p._q13item = { remove: () => removed.push("q13item") };
  p.onUnload();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(added, 4);
  assert.equal(removed.length, 5);
  assert.equal(guarded, 0);
  store.delete("davdittrich.vikunja-sync.diag");
}
console.log("budget gate: all tests passed");
