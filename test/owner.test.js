// @ts-check
// bj6.21: each shared rule has one owner, src/engine.js. A second copy in another
// module fails here, so a new Task field is added in one place.

// @ts-ignore jsconfig.json sets no `types`, and /// <reference types="node" /> pulls the unrelated /home/dd/node_modules/punycode (outside the repo) into the check
import { describe, it } from "node:test";
// @ts-ignore same reason
import assert from "node:assert/strict";
// @ts-ignore same reason
import { readFileSync, readdirSync } from "node:fs";
import * as engine from "../src/engine.js";
import { task } from "./fakes.js";

const root = new URL("..", import.meta.url);
const OWNED = ["FIELDS", "same", "sameTask", "isLoopback", "timer", "isTyped"];
/** Modules that must import the owned rules: every other src file and the fakes. */
const users = [.../** @type {string[]} */ (readdirSync(new URL("src/", root))).filter((f) => f.endsWith(".js") && f !== "engine.js").map((f) => `src/${f}`), "test/fakes.js", "plugin.js"];
const text = (/** @type {string} */ f) => readFileSync(new URL(f, root), "utf8");

describe("bj6.21: one owner for shared rules", () => {
  it("engine.js exports every owned rule", () => {
    for (const n of OWNED) assert.ok(n in engine, `engine.js does not export ${n}`);
  });

  it("FIELDS covers every Task key", () => {
    assert.deepEqual([...engine.FIELDS].sort(), Object.keys(task()).sort());
  });

  it("no other module defines a rule again", () => {
    const def = new RegExp(`^\\s*(?:export\\s+)?(?:const|let|function)\\s+(?:${[...OWNED, "isRemoteError", "eq"].join("|")})\\b`, "m");
    const copy = /JSON\.stringify\((\w+)\) [!=]== JSON\.stringify\(/; // a renamed `same`
    for (const f of users) {
      assert.ok(!def.test(text(f)), `${f} defines an owned rule`);
      assert.ok(!copy.test(text(f)), `${f} holds a copy of same`);
    }
  });
});
