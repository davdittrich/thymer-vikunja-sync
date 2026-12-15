// @ts-check
// Tests of `decide` (design file 23): the run-scheduling rules, with no SDK and no timers.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decide } from "../src/schedule.js";

/**
 * @typedef {import("../src/schedule.js").ScheduleState} ScheduleState
 * @typedef {import("../src/schedule.js").FinishedReport} FinishedReport
 */

const MIN = 60_000;
const NOW = 1_800_000_000_000;

/** A visible, active pair whose last full run was 10 minutes ago. @param {Partial<ScheduleState>} [o] @returns {ScheduleState} */
const st = (o = {}) => ({ visible: true, now: NOW, lastFull: NOW - 10 * MIN, fullMinutes: 60, running: null, pending: null, authHalt: false, active: true, woke: null, ...o });
/** A due state: the last full run was an hour ago. @param {Partial<ScheduleState>} [o] */
const due = (o = {}) => st({ lastFull: NOW - 60 * MIN, ...o });
/** A real report carries a watermark; `decide` must ignore it (bj6.30). */
const withWatermark = { watermark: "2026-12-12T10:00:00Z" };
/** @param {Partial<FinishedReport>} [o] @returns {{ type: "finished", report: FinishedReport }} */
const done = (o = {}) => ({ type: "finished", report: { kind: "full", mode: "apply", errors: [], ...withWatermark, ...o } });
const authErr = /** @type {const} */ ({ class: "auth", status: 401, message: "401" });
const netErr = /** @type {const} */ ({ class: "network", message: "down" });

describe("Schedule: hidden", () => {
  it("a hidden tick does nothing", () => {
    assert.deepEqual(decide(st({ visible: false }), { type: "tick" }), { pending: null });
  });
  it("hidden focus and hidden due tick start nothing and keep the pending run", () => {
    assert.deepEqual(decide(due({ visible: false, pending: "incremental" }), { type: "tick" }), { pending: "incremental" });
    assert.deepEqual(decide(st({ visible: false }), { type: "focus" }), { pending: null });
  });
  it("a run that finishes while hidden does not start the pending run", () => {
    const d = decide(st({ visible: false, pending: "incremental" }), done({ kind: "incremental", mode: "apply" }));
    assert.equal(d.run, undefined);
    assert.equal(d.pending, "incremental");
  });
  it("a command runs even when the window state says hidden (the user acts)", () => {
    assert.equal(decide(st({ visible: false }), { type: "command" }).run, "full");
  });
});

describe("Schedule: triggers", () => {
  it("becoming visible runs an incremental run, or a full run when one is due", () => {
    assert.deepEqual(decide(st({ visible: false }), { type: "visible" }), { run: "incremental", pending: null, woke: NOW });
    assert.deepEqual(decide(due({ visible: false }), { type: "visible" }), { run: "full", pending: null, woke: NOW });
  });
  it("becoming hidden runs nothing", () => {
    assert.deepEqual(decide(st(), { type: "hidden" }), { pending: null });
  });
  it("focus runs an incremental run", () => {
    assert.deepEqual(decide(st(), { type: "focus" }), { run: "incremental", pending: null, woke: NOW });
  });
  it("load always starts a full run", () => {
    assert.equal(decide(st(), { type: "load" }).run, "full");
  });
  it("load while hidden keeps one pending full run for the first visible moment", () => {
    assert.deepEqual(decide(st({ visible: false }), { type: "load" }), { pending: "full" });
    assert.equal(decide(st({ visible: false, pending: "full", lastFull: NOW - MIN }), { type: "visible" }).run, "full");
  });
  it("commands default to a full run and take the kind they carry", () => {
    assert.equal(decide(st(), { type: "command" }).run, "full");
    assert.equal(decide(st(), { type: "command", kind: "incremental" }).run, "incremental");
  });
  it("bj6.299: a command that applies clears the pending run; a dry one keeps it", () => {
    /** @param {ScheduleState["pending"]} pending @param {{ kind?: "full" | "incremental", dry?: boolean }} [o] */
    const after = (pending, o) => decide(st({ pending }), { type: "command", ...o }).pending;
    assert.equal(after("full"), null);
    assert.equal(after("incremental"), null);
    assert.equal(after("incremental", { kind: "incremental" }), null);
    assert.equal(after("full", { kind: "incremental" }), "full", "an incremental run does not cover a full one");
    assert.equal(after("full", { dry: true }), "full");
    assert.equal(after("incremental", { dry: true }), "incremental");
  });
  it("a command while a run is going starts nothing and leaves the pending run alone", () => {
    assert.deepEqual(decide(st({ running: "incremental", pending: "incremental" }), { type: "command" }), { pending: "incremental" });
  });
});

describe("Schedule: one return to the window (thymer-todo-qv9)", () => {
  /** The state after `first`, with its run going. @param {ScheduleState} s @param {"visible" | "focus"} first */
  const after = (s, first) => {
    const d = decide(s, { type: first });
    return { ...s, running: d.run ?? null, pending: d.pending, woke: d.woke ?? null };
  };

  it("qv9: a focus right after visible starts no second run", () => {
    assert.deepEqual(decide(after(st(), "visible"), { type: "focus" }), { pending: null });
    assert.deepEqual(decide(after(due(), "visible"), { type: "focus" }), { pending: null });
  });
  it("qv9: a later focus and a due full run are not swallowed", () => {
    assert.equal(decide({ ...after(st(), "visible"), now: NOW + 60_000 }, { type: "focus" }).pending, "incremental"); // the gap is a minute (thymer-todo-2gt7)
    assert.equal(decide(after(due(), "focus"), { type: "visible" }).pending, "full");
  });
  it("qv9: a focus that did nothing while hidden does not swallow the visible event", () => {
    const hidden = st({ visible: false });
    assert.equal(decide(after(hidden, "focus"), { type: "visible" }).run, "incremental");
  });
});

describe("Schedule: a return to the window syncs at most once a minute (thymer-todo-2gt7)", () => {
  it("a focus or visible event 30 s after the last accepted one starts nothing; one 60 s after runs", () => {
    assert.deepEqual(decide(st({ woke: NOW - 30_000 }), { type: "focus" }), { pending: null });
    assert.deepEqual(decide(st({ visible: false, woke: NOW - 30_000 }), { type: "visible" }), { pending: null });
    assert.equal(decide(st({ woke: NOW - 60_000 }), { type: "focus" }).run, "incremental");
    assert.equal(decide(st({ visible: false, woke: NOW - 60_000 }), { type: "visible" }).run, "incremental");
  });
  it("a due full run, or a full run kept while hidden, still runs within the minute", () => {
    assert.equal(decide(due({ visible: false, woke: NOW - 30_000 }), { type: "visible" }).run, "full");
    assert.equal(decide(st({ visible: false, pending: "full", woke: NOW - 30_000 }), { type: "visible" }).run, "full");
  });
});

describe("Schedule: due full run", () => {
  it("a tick runs incremental while the last full run is younger than the interval", () => {
    assert.equal(decide(st({ lastFull: NOW - 59 * MIN }), { type: "tick" }).run, "incremental");
  });
  it("a tick runs full at the interval, after it, and when no full run is on record", () => {
    assert.equal(decide(st({ lastFull: NOW - 60 * MIN }), { type: "tick" }).run, "full");
    assert.equal(decide(st({ lastFull: NOW - 600 * MIN }), { type: "tick" }).run, "full");
    assert.equal(decide(st({ lastFull: null }), { type: "tick" }).run, "full");
  });
  it("bj6.299: a lastFull in the future is due", () => {
    assert.equal(decide(st({ lastFull: NOW + 24 * 60 * MIN }), { type: "tick" }).run, "full");
  });
  it("the interval is the one in the state", () => {
    assert.equal(decide(st({ fullMinutes: 15, lastFull: NOW - 15 * MIN }), { type: "tick" }).run, "full");
    assert.equal(decide(st({ fullMinutes: 120, lastFull: NOW - 100 * MIN }), { type: "tick" }).run, "incremental");
  });
});

describe("Schedule: coalescing", () => {
  it("a trigger during a run leaves one pending run", () => {
    assert.deepEqual(decide(st({ running: "incremental" }), { type: "tick" }), { pending: "incremental" });
  });
  it("more triggers leave still one pending run, never a queue", () => {
    const a = decide(st({ running: "incremental" }), { type: "tick" });
    const b = decide(st({ running: "incremental", pending: a.pending }), { type: "focus" });
    assert.deepEqual(b, { pending: "incremental", woke: NOW });
  });
  it("a due full run replaces a pending incremental run", () => {
    assert.deepEqual(decide(due({ running: "incremental", pending: "incremental" }), { type: "tick" }), { pending: "full" });
  });
  it("a pending full run stays full when an incremental trigger comes", () => {
    assert.deepEqual(decide(st({ running: "full", pending: "full" }), { type: "focus" }), { pending: "full", woke: NOW });
  });
  it("a finished run starts the pending run and clears it", () => {
    const d = decide(st({ pending: "incremental" }), done({ kind: "incremental", mode: "apply" }));
    assert.equal(d.run, "incremental");
    assert.equal(d.pending, null);
  });
  it("a finished full run lets the pending incremental run go as incremental (the full run just reset the clock)", () => {
    const d = decide(due({ pending: "incremental" }), done({ kind: "full" }));
    assert.equal(d.run, "incremental");
  });
  it("a finished failed full run leaves the pending incremental run due as full", () => {
    const d = decide(due({ pending: "incremental" }), done({ kind: "full", errors: [netErr] }));
    assert.equal(d.run, "full");
  });
  it("a finished run with nothing pending starts nothing", () => {
    assert.deepEqual(decide(st(), done({ kind: "incremental" })).run, undefined);
  });
});

describe("Schedule: persist", () => {
  it("an error-free full apply report saves lastFull, never the watermark (it stays in memory, bj6.30)", () => {
    assert.deepEqual(decide(st(), done()).persist, { lastFull: NOW });
  });
  it("an error-free incremental apply report saves nothing, whatever its watermark", () => {
    assert.equal(decide(st(), done({ kind: "incremental" })).persist, undefined);
  });
  it("a report with an error saves nothing", () => {
    assert.equal(decide(st(), done({ errors: [netErr] })).persist, undefined);
    assert.equal(decide(st(), done({ kind: "incremental", errors: [netErr] })).persist, undefined);
  });
  it("a halted report saves nothing", () => {
    for (const halted of /** @type {const} */ (["breaker", "lease", "config", "inactive", "target-missing", "plan-changed", "error"])) {
      assert.equal(decide(st(), done({ halted })).persist, undefined, halted);
    }
  });
  it("a dry run saves nothing: it read, it did not process", () => {
    assert.equal(decide(st(), done({ mode: "dry" })).persist, undefined);
  });
});

describe("Schedule: auth halt", () => {
  it("an auth error halts, drops the pending run and starts nothing", () => {
    assert.deepEqual(decide(st({ pending: "full" }), done({ errors: [authErr], halted: "error" })), { pending: null, halt: "auth" });
  });
  it("an auth error among other errors halts too", () => {
    assert.equal(decide(st(), done({ errors: [netErr, authErr], halted: "error" })).halt, "auth");
  });
  it("a non-auth error does not halt", () => {
    assert.equal(decide(st(), done({ errors: [netErr], halted: "error" })).halt, undefined);
  });
  it("no event starts a run while halted, commands included", () => {
    for (const type of /** @type {const} */ (["load", "focus", "visible", "tick", "command"])) {
      const d = decide(due({ authHalt: true }), { type });
      assert.equal(d.run, undefined, type);
      assert.equal(d.halt, undefined, type);
    }
  });
  it("a halted pair keeps no pending run from a tick", () => {
    assert.deepEqual(decide(st({ authHalt: true, running: "incremental" }), { type: "tick" }), { pending: null });
  });
  it("a token change ends the halt and starts a full run", () => {
    assert.deepEqual(decide(st({ authHalt: true }), { type: "token" }), { run: "full", pending: null, halt: null });
  });
  it("a token change while hidden ends the halt and keeps one pending full run", () => {
    assert.deepEqual(decide(st({ authHalt: true, visible: false }), { type: "token" }), { pending: "full", halt: null });
  });
  it("a token change without a halt runs a full run and clears no halt", () => {
    assert.deepEqual(decide(st(), { type: "token" }), { run: "full", pending: null });
  });
  it("the finished report of a halted pair still saves nothing", () => {
    assert.equal(decide(st({ authHalt: true }), done({ errors: [authErr] })).persist, undefined);
  });
});

describe("Schedule: inactive pairs", () => {
  it("automatic events start nothing", () => {
    for (const type of /** @type {const} */ (["load", "focus", "visible", "tick"])) {
      assert.equal(decide(due({ active: false }), { type }).run, undefined, type);
    }
  });
  it("an inactive pair keeps no pending run from an automatic event", () => {
    assert.deepEqual(decide(st({ active: false, running: "full" }), { type: "tick" }), { pending: null });
    assert.deepEqual(decide(st({ active: false, visible: false }), { type: "load" }), { pending: null });
  });
  it("a command runs", () => {
    assert.equal(decide(st({ active: false }), { type: "command" }).run, "full");
  });
  it("a token change starts nothing", () => {
    assert.equal(decide(st({ active: false }), { type: "token" }).run, undefined);
  });
});

describe("Schedule: purity", () => {
  it("does not change its input", () => {
    const state = Object.freeze(st({ pending: "incremental", running: "full" }));
    const event = Object.freeze({ type: "tick" });
    assert.doesNotThrow(() => decide(state, /** @type {any} */ (event)));
    const fin = Object.freeze(done({ errors: [authErr] }));
    assert.doesNotThrow(() => decide(state, /** @type {any} */ (fin)));
  });
});
