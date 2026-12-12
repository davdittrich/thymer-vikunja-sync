// Tests the request-budget gate of diagnostics/plugin.js (ticket thymer-todo-hvy). Run: node scripts/test-diagnostics-budget.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
const src = fs.readFileSync(new URL("../diagnostics/plugin.js", import.meta.url), "utf8");
let fetchCalls = 0;
const load = () => new Function("AppPlugin", "navigator", "location", "localStorage", "fetch",
  src + "\n;return { Plugin, BUDGET, plannedRequests, checkBudget, checkRequestCap, PROBES, QUESTIONS };")(
  class AppPlugin {}, { userAgent: "test" }, { origin: "test" }, { getItem: () => null, setItem() {} },
  async () => { fetchCalls++; return { ok: true, status: 200, headers: new Map(), clone() { return { json: async () => ({}) }; } }; });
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
// 6. the bulk call stays off unless approved
assert.match(src, /BULK_APPROVED = ctx\.inputs\.allowBulk === true/);
console.log("budget gate: all tests passed");
