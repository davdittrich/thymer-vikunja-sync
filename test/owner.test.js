// @ts-check
// bj6.21: each shared rule has one owner, src/engine.js. A second copy in another
// module fails here, so a new Task field is added in one place.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as engine from "../src/engine.js";
import { task } from "./fakes.js";

const root = new URL("..", import.meta.url);
const OWNED = ["FIELDS", "same", "sameTask", "isLoopback", "timer", "isTyped", "PLUGIN_ID", "RESERVED_KINDS", "DATE_ONLY"];
/** Modules that must import the owned rules: every other src file, the fakes and the shared contract (bj6.176). */
const users = [.../** @type {string[]} */ (readdirSync(new URL("src/", root))).filter((f) => f.endsWith(".js") && f !== "engine.js").map((f) => `src/${f}`), "test/fakes.js", "test/contract.js", "plugin.js"];
/** Test files other than the fakes, which own the Task factory. */
const tests = /** @type {string[]} */ (readdirSync(new URL("test/", root))).filter((f) => f.endsWith(".js") && f !== "fakes.js").map((f) => `test/${f}`);
const text = (/** @type {string} */ f) => readFileSync(new URL(f, root), "utf8");

describe("bj6.21: one owner for shared rules", () => {
  it("engine.js exports every owned rule", () => {
    for (const n of OWNED) assert.ok(n in engine, `engine.js does not export ${n}`);
  });

  it("FIELDS covers every Task key", () => {
    assert.deepEqual([...engine.FIELDS].sort(), Object.keys(task({ priority: 0, assignees: "" })).sort());
  });

  it("no other module defines a rule again", () => {
    const def = new RegExp(`^\\s*(?:export\\s+)?(?:const|let|function)\\s+(?:${[...OWNED, "isRemoteError", "eq"].join("|")})\\b`, "m");
    const copy = /JSON\.stringify\((\w+)\) [!=]== JSON\.stringify\(/; // a renamed `same`
    for (const f of users) {
      assert.ok(!def.test(text(f)), `${f} defines an owned rule`);
      assert.ok(!copy.test(text(f)), `${f} holds a copy of same`);
    }
  });

  it("no module copies the plugin ID, the reserved kinds or the date-only pattern", () => {
    const copies = {
      "plugin ID": /davdittrich\.vikunja-sync/,
      "reserved kinds": /"deleted",\s*"moved",\s*"duplicate"|deleted\|moved\|duplicate/,
      "date-only pattern": /\\d\{4\}\)?-\(?\\d\\d\)?-\(?\\d\\d/,
    };
    const found = users.flatMap((f) => Object.entries(copies).filter(([, re]) => re.test(text(f))).map(([n]) => `${f}: ${n}`));
    assert.deepEqual(found, []);
  });

  it("PLUGIN_ID is the id of thymer-plugin.json", () => {
    assert.equal(engine.PLUGIN_ID, JSON.parse(text("thymer-plugin.json")).id);
  });

  it("no test file copies the Task factory of test/fakes.js (bj6.176)", () => {
    const body = new RegExp(['title: "t"', "done: false", "due: null"].join(", ")); // built in parts, so this file does not match itself
    for (const f of tests) assert.ok(!body.test(text(f)), `${f} copies the Task factory: import task from ./fakes.js`);
  });

  it("tw1: thymer-plugin.json and package.json carry one version", () => {
    const json = (/** @type {string} */ f) => JSON.parse(text(f));
    const lock = json("package-lock.json");
    const v = json("package.json").version;
    assert.deepEqual([json("thymer-plugin.json").version, lock.version, lock.packages[""].version], [v, v, v]);
  });
});
