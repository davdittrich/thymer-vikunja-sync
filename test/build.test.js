// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

describe("release bundle", () => {
  it("uqh: dist/plugin.js matches a fresh build", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const r = spawnSync(process.execPath, ["dev.js", "--check"], { cwd: root, encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr || "dev.js --check did not end");
  });
});
