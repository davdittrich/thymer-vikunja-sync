// @ts-check
// Run scheduling (design file 22). Pure: no SDK, no timers, no clock.

/**
 * @typedef {"full" | "incremental"} RunKind
 * @typedef {{ visible: boolean, now: number, lastFull: number | null, fullMinutes: number,
 *   running: RunKind | null, pending: RunKind | null, authHalt: boolean, active: boolean, woke: number | null }} ScheduleState
 *   One pair's state. `now` is epoch ms; the caller reads the clock. `woke`: when a focus or visible event last asked
 *   for a run.
 * @typedef {Pick<import("./engine.js").Report, "kind" | "mode" | "errors" | "halted">} FinishedReport
 * @typedef {{ type: "load" | "focus" | "visible" | "hidden" | "tick" | "token" }
 *   | { type: "command", kind?: RunKind, dry?: boolean }
 *   | { type: "finished", report: FinishedReport }} ScheduleEvent
 * @typedef {{ run?: RunKind, pending: RunKind | null,
 *   persist?: { lastFull: number }, halt?: "auth" | null, woke?: number }} Decision
 *   `run`: start this run now. `pending`: the pending run afterwards. `persist`: values to
 *   save. `halt`: "auth" starts the auth halt, null ends it. `woke`: the state's new `woke`.
 */

/** A return to the window (focus or visible) starts an incremental run at most this often: one return fires both
 * events, and frequent window switches would each start one (the user's decision, thymer-todo-2gt7). */
const WAKE_GAP_MS = 60_000;

/**
 * @param {ScheduleState} state
 * @param {ScheduleEvent} event
 * @returns {Decision}
 */
export function decide(state, event) {
  const finished = event.type === "finished" ? event.report : null;
  const command = event.type === "command";
  const visible = event.type === "visible" ? true : event.type === "hidden" ? false : state.visible;
  /** @type {Decision["persist"]} */ let persist;
  let authHalt = state.authHalt;
  /** @type {Decision["halt"]} */ let halt;
  let pending = state.pending;
  let lastFull = state.lastFull;

  if (event.type === "token" && authHalt) {
    authHalt = false;
    halt = null;
  }
  if (finished) {
    if (finished.errors.some((e) => e.class === "auth")) {
      authHalt = true;
      halt = "auth";
      pending = null;
    }
    // Only an apply run without errors and without a halt has processed what it read.
    if (!finished.errors.length && !finished.halted && finished.mode === "apply") {
      if (finished.kind === "full") persist = { lastFull: (lastFull = state.now) };
    }
  }

  // A lastFull ahead of now means the clock went back: due.
  const isDue = lastFull === null || lastFull > state.now || state.now - lastFull >= state.fullMinutes * 60_000;
  const auto = isDue ? "full" : "incremental";
  /** @type {RunKind | null} */
  const asked = command ? (event.kind ?? "full")
    : event.type === "load" || event.type === "token" ? "full"
    : event.type === "focus" ? "incremental"
    : event.type === "visible" || event.type === "tick" ? auto
    : finished && pending ? (pending === "full" || isDue ? "full" : "incremental")
    : null;
  const wake = event.type === "focus" || event.type === "visible";
  // A wake within the gap adds nothing, unless it asks for the due full run (focus came first) or a full run waits.
  const echo = wake && state.woke !== null && state.now >= state.woke && state.now - state.woke < WAKE_GAP_MS;
  const want = echo && asked === "incremental" && !pending ? null : asked;
  /** @type {number | undefined} */ let woke;

  /** @param {RunKind | null} a @param {RunKind | null} b @returns {RunKind | null} */
  const merge = (a, b) => (a === "full" || b === "full" ? "full" : (a ?? b));
  /** @param {RunKind} [run] @returns {Decision} */
  const out = (run) => ({
    ...(run ? { run } : {}),
    pending,
    ...(persist ? { persist } : {}),
    ...(halt !== undefined ? { halt } : {}),
    ...(woke !== undefined ? { woke } : {}),
  });

  if (want === null || authHalt) return out();
  if (command) {
    // A command that finds a run going is refused: the plugin tells the user.
    if (state.running && !finished) return out();
    // An applying run covers the pending one, unless that one is full and this one is not.
    if (!event.dry && (want === "full" || pending !== "full")) pending = null;
    return out(want);
  }
  if (!state.active || !visible) {
    // A load or a new token while hidden keeps one full run for the first visible moment.
    if (state.active && (event.type === "load" || event.type === "token")) pending = merge(pending, "full");
    return out();
  }
  if (wake) woke = state.now;
  if (state.running && !finished) {
    pending = merge(pending, want);
    return out();
  }
  const run = merge(want, pending);
  pending = null;
  return out(run ?? undefined);
}
