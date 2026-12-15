// @ts-check
// Thymer app plugin entry (design file 1): UI, timers and device storage only. Every run
// decision comes from schedule.decide, every sync decision from engine.sync. The SDK-dependent
// code cannot run in unit tests; a call that Milestone 0 did not verify carries the comment
// "unverified SDK call".

import { FORGETTING, FORGOTTEN, LEASE_RENEW_MS, PLUGIN_ID, audit, byAge, configProblem, isTyped, linksUnplaced, newCache, redact, releaseLease, renewLease, same, sameAddress, serverMoved, sync, takeLease } from "./src/engine.js";
import { decide } from "./src/schedule.js";
import { createTaskStore, isDataCollection, recordCollection, shown } from "./src/thymer.js";
import { createRemote, normalizeBaseUrl } from "./src/vikunja.js";

/**
 * @typedef {import("./src/engine.js").Pair} Pair
 * @typedef {import("./src/engine.js").Config} Config
 * @typedef {import("./src/engine.js").Deps} Deps
 * @typedef {import("./src/engine.js").Cache} Cache
 * @typedef {import("./src/engine.js").Report} Report
 * @typedef {import("./src/engine.js").PlannedWrite} PlannedWrite
 * @typedef {import("./src/thymer.js").ThymerStore} ThymerStore
 * @typedef {import("./src/vikunja.js").VikunjaRemote} VikunjaRemote
 * @typedef {import("./src/schedule.js").RunKind} RunKind
 * @typedef {import("./src/schedule.js").FinishedReport} FinishedReport
 * @typedef {import("./src/schedule.js").ScheduleEvent} ScheduleEvent
 * @typedef {FinishedReport & Partial<Pick<Report, "counts" | "plan" | "breaker" | "reason" | "cycles" | "warnings">> & { audit?: true }} RunReport
 * @typedef {{ baseUrl: string, token: string }} Auth
 * @typedef {{ running: RunKind | null, pending: RunKind | null, authHalt: boolean, woke: number | null }} PairState
 */

const AUTH_KEY = `${PLUGIN_ID}.auth`;
const INSTANCE_KEY = `${PLUGIN_ID}.instance`;
const PANEL_ID = "settings";
const UI_TIMEOUT_MS = 15_000; // Q13: a UI call that never answers must not stall the plugin
const ASK_MS = 120_000;
const LOAD_DELAY_MS = 3_000; // diagnostics/plugin.js started its autorun 3 s after onLoad
const MIGRATE_RETRY_MS = 120_000; // the engine's lease length: a lease left behind has run out by then
const BUSY = "Another window runs this pair";
const LEASED = "Another window or device runs this pair";
const NO_TOKEN = "Set the server address and token in the settings first.";
const ADDRESS_DIFFERS = "The shared server address differs from the one your token is bound to. Enter the token again and save to confirm it on this device.";
const HALTS = /** @type {Record<string, string>} */ ({
  lease: "lease held by another device",
  breaker: "deletion breaker: run Sync now to confirm",
  inactive: "pair is inactive: run Activate pair",
  "target-missing": "target record missing: run Activate pair",
  "plan-changed": "the plan changed",
  incomplete: "activation not finished",
  server: "the server of the linked tasks is not confirmed: run Activate pair to decide",
  cancelled: "stopped: the plugin was unloaded",
});

/** The configuration where plugin.json states none; a test keeps the two equal. @type {Config} */
export const DEFAULTS = { baseUrl: "", intervalMinutes: 5, fullMinutes: 60, pairs: [] };

/** @param {string} id */
const lastFullKey = (id) => `${PLUGIN_ID}.lastFull.${id}`;
/** @param {unknown} e @returns {string} */
const describe = (e) => (e && typeof e === "object" && "message" in e ? String(e.message) : String(e));

/**
 * @template T
 * @param {Promise<T> | T} p @param {string} what @returns {Promise<T>}
 */
function withTimeout(p, what) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: no answer in ${UI_TIMEOUT_MS / 1000} s`)), UI_TIMEOUT_MS);
    Promise.resolve(p).then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/** @returns {Auth | null} The token and the address it is bound to; device storage only. */
function readAuth() {
  try {
    const a = JSON.parse(localStorage.getItem(AUTH_KEY) ?? "null");
    return a && typeof a.baseUrl === "string" && typeof a.token === "string" && a.token ? { baseUrl: a.baseUrl, token: a.token } : null;
  } catch {
    return null;
  }
}

/** The one place a message loses the token before it reaches the status bar or a toaster. @param {string} text */
function redactText(text) {
  return redact(text, readAuth()?.token);
}

/** @returns {string} One random ID per device, made once. */
function instanceId() {
  try {
    let id = localStorage.getItem(INSTANCE_KEY);
    if (!id) {
      id = globalThis.crypto.randomUUID(); // crypto.randomUUID in the plugin sandbox
      localStorage.setItem(INSTANCE_KEY, id);
    }
    return id;
  } catch {
    return globalThis.crypto.randomUUID(); // storage refused: the ID lasts one load (bj6.300)
  }
}

/** @param {string} id @returns {number | null} */
function readLastFull(id) {
  try {
    const n = Number(localStorage.getItem(lastFullKey(id)));
    return n > 0 ? n : null;
  } catch {
    return null; // unreadable storage: every due run is a full run (bj6.300)
  }
}

/** @param {PluginConfiguration | null | undefined} conf @returns {Config} */
function readConfig(conf) {
  const c = conf?.custom ?? {};
  return {
    baseUrl: typeof c.baseUrl === "string" ? c.baseUrl : DEFAULTS.baseUrl,
    intervalMinutes: c.intervalMinutes ?? DEFAULTS.intervalMinutes,
    fullMinutes: c.fullMinutes ?? DEFAULTS.fullMinutes,
    pairs: Array.isArray(c.pairs) ? c.pairs : DEFAULTS.pairs,
  };
}

/** @param {PlannedWrite[]} plan */
function planText(plan) {
  /** @type {Map<string, number>} */ const n = new Map();
  for (const w of plan) {
    const k = `${w.op} in ${w.side === "thymer" ? "Thymer" : "Vikunja"}`;
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  return plan.length ? [...n].map(([k, v]) => `${v} ${k}`).join(", ") : "nothing to write";
}

/** The writes of a plan by name, at most 20 lines and then the number of the rest. @param {PlannedWrite[]} plan */
function planLines(plan) {
  const lines = plan.slice(0, 20).map((w) => `${w.op}${w.why ? ` (${w.why})` : ""} in ${w.side === "thymer" ? "Thymer" : "Vikunja"}: ${w.title}`);
  if (plan.length > 20) lines.push(`and ${plan.length - 20} more`);
  return lines.join("\n");
}

/** @param {RunReport} r @returns {string} */
function describeReport(r) {
  const e = r.errors[0];
  if (e) return `Sync failed (${e.class}): ${e.message}`;
  if (r.halted === "config") return `Configuration problem: ${r.reason ?? "invalid"}`;
  if (r.halted) return `${HALTS[r.halted] ?? `halted: ${r.halted}`}${r.reason ? ` (${r.reason})` : ""}`;
  const counts = Object.entries(r.counts ?? {}).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(", ");
  const warn = r.cycles ? ` (warning: ${r.cycles} in parent cycles synced without the parent link)` : "";
  return `${r.audit ? "Audit" : r.mode === "dry" ? "Dry run" : "Synced"} ${new Date().toTimeString().slice(0, 5)}${counts ? `: ${counts}` : ""}${warn}`;
}

/**
 * @typedef {{ type?: string, value?: string, textContent?: string, placeholder?: string, style?: string, ariaLabel?: string,
 *   autocomplete?: string, hidden?: boolean, selected?: boolean, onclick?: () => void }} Props
 */

/** @param {string} tag @param {Props} [props] @param {...(Node | string)} kids */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...kids);
  return el;
}

export class Plugin extends AppPlugin {
  /** @type {Config} */ cfg = readConfig(null);
  instance = "";
  store = /** @type {ThymerStore} */ (/** @type {unknown} */ (null));
  /** @type {Map<string, PairState>} */ pairs = new Map();
  /** @type {Map<string, Cache>} */ caches = new Map();
  /** Runs of all pairs go one after another. @type {Promise<unknown>} */ chain = Promise.resolve();
  /** @type {Array<() => void>} */ cleanup = [];
  /** @type {PluginStatusBarItem | null} */ bar = null;
  /** Set by onUnload: runs queued on the chain must not start in the old instance. */ unloaded = false;
  /** Set when the first connection check ends: automatic runs wait for it, so a rejected token is sent once (bj6.212). */ checked = false;
  /** The token the server rejected last; the project picker does not send it again, also with no pair to halt (thymer-todo-vep). @type {string | undefined} */ rejected;
  /** One request pace for every remote of this instance (bj6.213). @type {{ at?: number, noComposite?: string }} */ pace = {};
  /** The lease confirmation wait of the server question; undefined: the engine's timer. @type {((ms: number) => Promise<void>) | undefined} */ sleep;
  /** The settings actions that run, each with every button drawn for it: a redraw draws them disabled (bj6.332). @type {Map<string, HTMLButtonElement[]>} */ busy = new Map();
  lastText = "not synced yet";
  /** Each failed pair's status text, by pair ID, until it syncs (thymer-todo-b2s). @type {Map<string, string>} */ failed = new Map();
  warning = "";

  onLoad() {
    this.cfg = readConfig(this.getConfiguration());
    this.instance = instanceId();
    // the bare global DateTime in the plugin scope (the SDK docs use it bare)
    this.store = createTaskStore({ data: this.data, DateTime });
    this.bar = this.ui.addStatusBarItem({ label: "Vikunja", icon: "refresh", tooltip: "Vikunja Sync", onClick: () => this.guard(() => this.openSettings()) }); // Q13: verified
    this.ui.registerCustomPanelType(PANEL_ID, (panel) => void this.guard(() => this.renderSettings(panel))); // Q13: registration verified
    /** @type {Array<[string, string, () => Promise<void>]>} */
    const commands = [
      ["Vikunja Sync: Sync now", "refresh", () => this.eachPair((p) => this.syncNow(p))],
      ["Vikunja Sync: Dry run", "eye", () => this.eachPair((p) => this.dryRun(p))],
      ["Vikunja Sync: Activate pair", "player-play", () => this.activate()],
      ["Vikunja Sync: Audit", "list-check", () => this.eachPair((p) => this.audit(p))],
      ["Vikunja Sync: Test connection", "plug", () => this.testConnection()],
      ["Vikunja Sync: Open conflict log", "alert-triangle", () => this.openSettings()],
      ["Vikunja Sync: Restore deleted task", "restore", () => this.openSettings()],
      ["Vikunja Sync: Settings", "settings", () => this.openSettings()],
    ];
    for (const [label, icon, fn] of commands) {
      const cmd = this.ui.addCommandPaletteCommand({ label, icon, onSelected: () => void this.guard(fn) }); // Q13: the command call is verified
      this.cleanup.push(() => cmd.remove());
    }
    // DOM focus and visibilitychange in the plugin sandbox: one of the two fired live (CUJ2, bj6.7); which one is not recorded
    const onVisibility = () => this.all({ type: document.visibilityState === "visible" ? "visible" : "hidden" });
    const onFocus = () => this.all({ type: "focus" });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    this.cleanup.push(() => document.removeEventListener("visibilitychange", onVisibility), () => window.removeEventListener("focus", onFocus));
    const tick = setInterval(() => this.all({ type: "tick" }), Math.max(1, Number(this.cfg.intervalMinutes) || DEFAULTS.intervalMinutes) * 60_000);
    // The check first: a rejected token halts the pairs before the load run would send it again.
    const load = setTimeout(() => void this.guard(() => this.checkVersion()).then(() => {
      this.checked = true;
      this.redrawSettings(); // after the check, so a rejected token is not sent again by the project list
      void this.migrate(); // queued first, so the load runs start from the moved data
      this.all({ type: "load" });
    }), LOAD_DELAY_MS);
    this.cleanup.push(() => clearInterval(tick), () => clearTimeout(load));
  }

  onUnload() {
    this.unloaded = true;
    for (const fn of this.cleanup.splice(0)) fn();
    this.bar?.remove();
    this.bar = null;
  }

  // ---- scheduling: every event goes through schedule.decide ------------------

  /** @param {string} id @returns {PairState} */
  pairState(id) {
    let s = this.pairs.get(id);
    if (!s) this.pairs.set(id, (s = { running: null, pending: null, authHalt: false, woke: null }));
    return s;
  }

  /** @param {ScheduleEvent} ev */
  all(ev) {
    if (ev.type === "token") this.rejected = undefined;
    for (const pair of this.cfg.pairs) {
      const d = this.dispatch(pair, ev);
      if (d.run && this.checked) this.autoRun(pair, d.run); // before the check, the load event after it runs a full
    }
  }

  /** An automatic run: apply mode, no initial matching, no breaker confirmation. @param {Pair} pair @param {RunKind} kind */
  autoRun(pair, kind) {
    return this.exec(pair, kind, (deps) => sync(pair, deps, { mode: "apply", kind, allowInitialMatch: false, confirmBreaker: false }), false);
  }

  /** @param {Pair} pair @param {ScheduleEvent} ev */
  dispatch(pair, ev) {
    const s = this.pairState(pair.id);
    const d = decide({ visible: document.visibilityState === "visible", now: Date.now(), lastFull: readLastFull(pair.id), fullMinutes: this.cfg.fullMinutes, running: s.running, pending: s.pending, authHalt: s.authHalt, active: pair.active, woke: s.woke }, ev);
    s.pending = d.pending;
    if (d.woke !== undefined) s.woke = d.woke;
    if (d.halt !== undefined) s.authHalt = d.halt === "auth";
    if (d.persist?.lastFull !== undefined) {
      try {
        localStorage.setItem(lastFullKey(pair.id), String(d.persist.lastFull));
      } catch {
        // full storage: the next due run is a full run again, and the pending run still starts (bj6.300)
      }
    }
    if (d.halt === "auth") this.haltAuth();
    return d;
  }

  /** One token serves every pair: halt them all, so runs already queued on the chain also stop. */
  haltAuth() {
    this.rejected = readAuth()?.token;
    for (const q of this.cfg.pairs) this.pairState(q.id).authHalt = true;
    this.setStatus("Token rejected: syncing stops until the token changes");
  }

  // ---- one run -------------------------------------------------------------------

  /**
   * One run of one pair: lock, a new remote, the engine call, then the finished event.
   * @template {RunReport} R
   * @param {Pair} pair @param {RunKind} kind @param {(deps: Deps) => Promise<R>} body @param {boolean} loud
   * @returns {Promise<R | null>}
   */
  exec(pair, kind, body, loud) {
    const s = this.pairState(pair.id);
    s.running = kind;
    const job = this.chain.then(async () => {
      /** @type {R | null} */ let report = null;
      /** @type {string | undefined} The token this run sent. */ let sent;
      try {
        // A queued automatic run of a halted pair sends nothing (a command is refused earlier, in runCommand).
        report = (s.authHalt && !loud) || this.unloaded ? null : await this.locked(pair, loud, async () => {
          const made = this.makeRemote();
          if ("error" in made) {
            await this.setStatus(made.error, { pair, bad: true });
            if (loud) this.show(made.error);
            return null;
          }
          sent = made.auth.token;
          return body({ store: this.store, remote: made.remote, cache: this.cacheOf(pair.id), instance: this.instance, now: Date.now, sleep: this.sleep, config: this.cfg, authBaseUrl: made.auth.baseUrl, cancelled: () => this.unloaded });
        });
      } catch (e) {
        await this.setStatus(describe(e), { pair, bad: true });
        if (loud) this.show(describe(e));
      } finally {
        s.running = null;
      }
      if (report) {
        await this.setStatus(describeReport(report), { pair, bad: report.errors.length > 0 || (report.halted !== undefined && report.halted !== "inactive") });
        for (const w of report.warnings ?? []) this.show(w); // the engine tells each once per load
        // A 401 of a token that is replaced by now halts nothing; the run starts again with the new one (bj6.285).
        const stale = sent !== readAuth()?.token && report.errors.some((e) => e.class === "auth");
        const d = this.dispatch(pair, stale ? { type: "token" } : { type: "finished", report });
        if (d.run) this.autoRun(pair, d.run);
      }
      return report;
    });
    this.chain = job.catch(() => null);
    return job;
  }

  /** A command run: decide first (a busy or halted pair refuses), then one engine call. A `dry` one keeps the pending run (bj6.299). @template {RunReport} R @param {Pair} pair @param {(deps: Deps) => Promise<R>} body */
  async runCommand(pair, body, dry = false) {
    const d = this.dispatch(pair, { type: "command", dry });
    if (!d.run) {
      this.show(this.pairState(pair.id).authHalt ? "Syncing is stopped: the token was rejected. Change the token first." : "A run is going for this pair. Try again when it ends.");
      return null;
    }
    const report = await this.exec(pair, d.run, body, true);
    // A breaker halt and a clean dry run have their own prompt or plan text (dryRun, syncNow, activate); a second toast would repeat them.
    const own = report && (report.halted === "breaker" || (report.mode === "dry" && !report.halted && !report.errors.length));
    if (report && !own && (report.counts || report.errors.length)) this.show(describeReport(report));
    return report;
  }

  /** One lock per pair (Q15: navigator.locks ran); without Web Locks the run goes ahead (runs of one window are already chained). A held lock sets the status; a command (`loud`) also shows a toast. @template T @param {Pair} pair @param {boolean} loud @param {() => Promise<T | null>} fn @returns {Promise<T | null>} */
  async locked(pair, loud, fn) {
    /** @param {string} text */
    const busy = (text) => {
      this.setStatus(text);
      if (loud) this.show(text);
      return null;
    };
    if (globalThis.navigator?.locks) {
      // the `ifAvailable` option: the second lock holder test ran live (bj6.7)
      const r = await navigator.locks.request(`${PLUGIN_ID}:${pair.id}`, { ifAvailable: true }, async (lock) => (lock ? fn() : "held"));
      return r === "held" ? busy(BUSY) : r;
    }
    return fn();
  }

  /** @returns {{ remote: VikunjaRemote, auth: Auth } | { error: string }} A new remote per run; an unsafe address is shown, not sent to. */
  makeRemote() {
    const auth = readAuth();
    if (!auth) return { error: NO_TOKEN };
    if (!sameAddress(auth.baseUrl, this.cfg.baseUrl)) return { error: ADDRESS_DIFFERS };
    try {
      return { remote: createRemote({ baseUrl: auth.baseUrl, token: auth.token, fetch: (input, init) => globalThis.fetch(input, init), origin: globalThis.location?.origin ?? "", pace: this.pace }), auth };
    } catch (e) {
      const fix = e && typeof e === "object" && "fix" in e ? ` ${String(e.fix)}` : "";
      return { error: `${describe(e)}${fix}` };
    }
  }

  /** @param {string} id */
  cacheOf(id) {
    let c = this.caches.get(id);
    if (!c) this.caches.set(id, (c = newCache()));
    return c;
  }

  // ---- commands ------------------------------------------------------------------

  /** The pair of the open collection or record, else every pair. @returns {Promise<Pair[]>} */
  async pairsFor() {
    const panel = this.ui.getActivePanel();
    // unverified SDK call: getActivePanel().getActiveCollection().getGuid()
    const guid = panel?.getActiveCollection()?.getGuid() ?? (await recordCollection(this.data, this.cfg.pairs.map((p) => p.collectionGuid), panel?.getActiveRecord()?.guid));
    const own = this.cfg.pairs.filter((p) => p.collectionGuid === guid);
    if (!this.cfg.pairs.length) this.show("Add a pair in the settings first.");
    return own.length ? own : this.cfg.pairs;
  }

  /** @param {(p: Pair) => Promise<void>} fn */
  async eachPair(fn) {
    for (const p of await this.pairsFor()) await fn(p);
  }

  /** @param {Pair} pair @param {PlannedWrite[]} [confirmedPlan] The plan the user saw; the engine halts with plan-changed if the run plans anything else. */
  async syncNow(pair, confirmedPlan) {
    const r = await this.runCommand(pair, (deps) => sync(pair, deps, { mode: "apply", kind: "full", allowInitialMatch: false, confirmBreaker: false, confirmedPlan }));
    if (r?.halted === "breaker" && !confirmedPlan) {
      if (await this.ask("Deletion breaker", `${(r.breaker ?? []).length} deletions or parks stopped this run:\n${planLines(r.breaker ?? [])}`, "Confirm")) await this.syncNow(pair, r.plan ?? []);
    }
  }

  /** @param {Pair} pair */
  async dryRun(pair) {
    const r = await this.runCommand(pair, (deps) => sync(pair, deps, { mode: "dry", kind: "full", allowInitialMatch: false, confirmBreaker: false }), true);
    if (r?.plan && !r.halted && !r.errors.length) this.show(`Plan: ${planText(r.plan)}`);
  }

  /** @param {Pair} pair */
  async audit(pair) {
    await this.runCommand(pair, async (deps) => {
      try {
        const a = await audit(pair, deps);
        this.show(`Audit of project ${pair.projectId}: ${a.linkedPairs} linked, ${a.localCount} in Thymer, ${a.remoteCount} in Vikunja, ${a.doubleClaims.length} double claims, ${a.unlinked.length} unlinked, parked ${a.parked.local}/${a.parked.remote}${a.roleConflicts.length ? `, role conflicts: ${a.roleConflicts.length}` : ""}`);
        return /** @type {RunReport} */ ({ kind: "full", mode: "dry", audit: true, errors: [] });
      } catch (e) {
        if (!isTyped(e)) throw e;
        return /** @type {RunReport} */ ({ kind: "full", mode: "dry", errors: [e] });
      }
    }, true);
  }

  /** @param {string} [pairId] The pair of the settings button; the command takes the first pair of the open collection that is inactive or has lost its target record (bj6.94). */
  async activate(pairId, /** @type {HTMLButtonElement[]} */ ...buttons) {
    /** @type {Pair | undefined} */ let pair;
    /** @type {{ target: string[] } | undefined} */ let roles;
    try {
      // Pairs run in order and the scan stops at the first candidate, so no healthy pair after it is scanned.
      for (const p of pairId ? this.cfg.pairs.filter((x) => x.id === pairId) : await this.pairsFor()) {
        if (!p.active) {
          pair = p;
          break;
        }
        roles = await this.store.roles(p);
        if (!roles.target.length || (await this.linkedElsewhere(p, this.cfg.baseUrl, this.cfg.baseUrl))) {
          pair = p;
          break;
        }
      }
      if (pair && !pair.active) roles = await this.store.roles(pair);
    } catch (e) {
      this.setStatus(describe(e));
      return this.show(describe(e));
    }
    if (!pair || !roles) return this.cfg.pairs.length ? this.show("Every pair is already active.") : undefined; // pairsFor already said "Add a pair"
    const [p, r] = [pair, roles];
    await this.alone("activate", () => this.activatePair(p, r), ...buttons);
  }

  /** One run per `key` at a time, for buttons and commands alike; the key's buttons are disabled meanwhile (bj6.302, bj6.333).
   * @param {string} key @param {() => Promise<unknown>} fn @param {HTMLButtonElement[]} drawn */
  async alone(key, fn, ...drawn) {
    if (this.busy.has(key)) return;
    this.busy.set(key, drawn);
    for (const b of drawn) b.disabled = true;
    try {
      await fn();
    } finally {
      this.busy.delete(key);
      for (const b of drawn) b.disabled = false;
    }
  }

  /** The activation of the pair activate() took. @param {Pair} pair @param {{ target: string[] }} roles */
  async activatePair(pair, roles) {
    if (!roles.target.length) {
      if (!(await this.ask("Activate pair", "Create the sync records? Each new task from Vikunja gets its own note.", "Create"))) return;
      await this.store.ensureRecords(pair, { activate: true });
    }
    const dry = () => this.runCommand(pair, (deps) => sync(pair, deps, { mode: "dry", kind: "full", allowInitialMatch: true, confirmBreaker: false }), true);
    let r = await dry();
    if (r?.halted === "server") {
      // The configured address is not the one the links belong to (edited outside the settings), or a forget was
      // interrupted: the user decides or the forget is finished (bj6.196), then the activation goes on (bj6.267).
      if (!(await this.moveServer([pair], this.cfg.baseUrl))) return;
      r = await dry();
    }
    const needsConfirm = (/** @type {Report | null} */ x) => !!x && !x.errors.length && (x.halted === "plan-changed" || (x.mode === "dry" && !x.halted));
    while (r && needsConfirm(r)) {
      const plan = r.plan ?? [];
      if (!(await this.ask("Activate pair", `${planText(plan)}. Nothing is written before you confirm.\n${planLines(plan)}`, "Confirm"))) return;
      r = await this.runCommand(pair, (deps) => sync(pair, deps, { mode: "apply", kind: "full", allowInitialMatch: true, confirmBreaker: false, confirmedPlan: plan }));
    }
    if (!r || r.errors.length || r.halted || pair.active) return; // a save reloads the plugin; an active pair has nothing to save
    await this.saveConfig({ ...this.cfg, pairs: this.cfg.pairs.map((p) => (p.id === pair.id ? { ...p, active: true } : p)) });
  }

  async testConnection() {
    const made = this.makeRemote();
    if ("error" in made) return this.show(made.error);
    const c = await made.remote.check();
    this.noteCheck(c, made.auth.token);
    this.show(c.result === "ok" ? `Connection ok (Vikunja ${c.version ?? "unknown"}). ${c.warning ?? ""}` : `${c.result === "network" ? "Network or CORS problem" : c.result}. Origin: ${c.origin}. ${c.fix ?? ""}`);
  }

  /** The version warning at plugin load. */
  async checkVersion() {
    const made = this.makeRemote();
    if ("error" in made) return;
    this.noteCheck(await made.remote.check(), made.auth.token);
  }

  /** The status after a connection check; a rejected token halts every pair, unless it is replaced by now (bj6.285). @param {{ result: string, warning?: string }} c @param {string} token The one the check sent. */
  noteCheck(c, token) {
    this.warning = c.warning ?? "";
    if (c.result === "auth" && token === readAuth()?.token) this.haltAuth();
    else this.drawStatus();
  }

  // ---- settings ----------------------------------------------------------------------

  async openSettings() {
    const panel = (await withTimeout(this.ui.createPanel(), "createPanel")) ?? this.ui.getActivePanel(); // Q13: createPanel verified
    if (!panel) return this.show("Thymer made no panel.");
    panel.navigateToCustomType(PANEL_ID);
  }

  /** Settings panels this instance drew. @type {WeakSet<Element>} */ drawn = new WeakSet();

  /** Thymer keeps an open settings panel over a plugin reload but does not call the panel callback again, so it stays blank or holds the old instance's dead buttons (bj6.340). */
  redrawSettings() {
    const own = `-${this.getGuid()}-${PANEL_ID}`;
    for (const panel of this.ui.getPanels()) {
      const root = panel.getElement();
      if (root && !this.drawn.has(root) && panel.getNavigation()?.subId?.endsWith(own)) void this.guard(() => this.renderSettings(panel));
    }
  }

  /** @param {PluginPanel} panel */
  async renderSettings(panel) {
    const root = panel.getElement();
    if (!root) return;
    this.drawn.add(root);
    panel.setTitle("Vikunja Sync");
    const cols = (await withTimeout(this.data.getAllCollections(), "getAllCollections")).filter((c) => !isDataCollection(c));
    /** @type {Config} */
    const draft = JSON.parse(JSON.stringify(this.cfg));
    const auth = readAuth();
    const field = (/** @type {string} */ label, /** @type {HTMLElement} */ input) => h("label", { style: "display:block;margin:8px 0" }, `${label} `, input);
    const input = (/** @type {Props} */ props, /** @type {(v: string) => void} */ on) => {
      const el = /** @type {HTMLInputElement} */ (h("input", props));
      el.oninput = () => on(el.value);
      return el;
    };
    const select = (/** @type {Array<[string, string]>} */ options, /** @type {string} */ value, /** @type {(v: string) => void} */ on, /** @type {string} */ label) => {
      const el = /** @type {HTMLSelectElement} */ (h("select", { ariaLabel: label }, ...options.map(([v, t]) => h("option", { value: v, textContent: t, selected: v === value }))));
      el.onchange = () => on(el.value);
      return el;
    };
    const token = /** @type {HTMLInputElement} */ (h("input", { type: "password", autocomplete: "off", placeholder: auth ? "stored on this device; type to replace" : "API token" }));
    const differs = auth && !sameAddress(auth.baseUrl, this.cfg.baseUrl) ? h("p", { textContent: ADDRESS_DIFFERS }) : null; // Clear token hides it
    /** @type {Array<{ id: number, title: string }>} */ let projects = []; // drawn first with the number input; the names redraw when the server answers
    // An empty token field means "unchanged"; this button is the only way to delete the stored token.
    const clear = h("button", { textContent: "Clear token", hidden: !auth, onclick: () => void this.guard(async () => {
      localStorage.removeItem(AUTH_KEY);
      clear.hidden = true;
      if (differs) differs.hidden = true;
      token.placeholder = "API token";
      this.setStatus(NO_TOKEN);
    }) });
    /** A button of the action `key`, drawn disabled while it runs (alone() holds that state). */
    const once = (/** @type {string} */ key, /** @type {string} */ label, /** @type {(button: HTMLButtonElement) => Promise<unknown>} */ fn) => {
      const button = /** @type {HTMLButtonElement} */ (h("button", { textContent: label, onclick: () => void this.guard(() => fn(button)) }));
      const running = this.busy.get(key);
      if (running) {
        button.disabled = true;
        running.push(button);
      }
      return button;
    };
    const rows = h("div");
    const draw = () => {
      rows.replaceChildren(...draft.pairs.map((p) => h("div", { style: "margin:6px 0;padding:6px;border:1px solid #8884" },
        select([...(cols.some((c) => c.getGuid() === p.collectionGuid) ? [] : [/** @type {[string, string]} */ ([p.collectionGuid, p.collectionGuid ? "Missing collection" : "Choose a collection"])]), ...cols.map((c) => /** @type {[string, string]} */ ([c.getGuid(), c.getName()]))], p.collectionGuid, (v) => (p.collectionGuid = v), "Collection"),
        // The stored value stays the numeric ID; the names only help to pick it.
        projects.length
          ? select([...(projects.some((x) => x.id === p.projectId) ? [] : [/** @type {[string, string]} */ ([String(p.projectId), p.projectId ? `Project ${p.projectId}` : "Choose a project"])]), ...projects.map((x) => /** @type {[string, string]} */ ([String(x.id), x.title]))], String(p.projectId), (v) => (p.projectId = Number(v)), "Vikunja project")
          : input({ type: "number", value: String(p.projectId), placeholder: "Vikunja project ID", ariaLabel: "Vikunja project" }, (v) => (p.projectId = Number(v))),
        select([["flag", "flag deletions"], ["delete", "delete"]], p.deleteMode, (v) => (p.deleteMode = /** @type {Pair["deleteMode"]} */ (v)), "Delete mode"),
        select([["none", "no preferred side"], ["thymer", "prefer Thymer"], ["vikunja", "prefer Vikunja"]], p.prefer, (v) => (p.prefer = /** @type {Pair["prefer"]} */ (v)), "Preferred side"),
        h("span", { textContent: p.active ? " active " : " inactive " }),
        // An active pair gets the button too: its target record may be gone (bj6.94). No scan on open; a healthy pair answers with a toast.
        once("activate", p.active ? "Re-activate" : "Activate", async (button) => {
          const saved = this.cfg.pairs.find((x) => x.id === p.id);
          if (!saved || !same(saved, p)) return this.show("Save the settings first, then activate the pair.");
          await this.activate(p.id, button);
        }),
        h("button", { textContent: "Remove", onclick: () => { draft.pairs = draft.pairs.filter((x) => x !== p); draw(); } }),
      )));
    };
    draw();
    const logs = h("div");
    const drawLogs = async () => {
      logs.replaceChildren(...(await Promise.all(this.cfg.pairs.map((p) => this.logSection(p, cols.find((c) => c.getGuid() === p.collectionGuid)?.getName() ?? p.collectionGuid, once, drawLogs)))));
    };
    root.replaceChildren(
      h("h3", { textContent: "Vikunja Sync" }),
      ...(differs ? [differs] : []),
      field("Server address", input({ type: "text", value: draft.baseUrl, placeholder: "https://vikunja.example" }, (v) => (draft.baseUrl = v))),
      field("API token", token),
      clear,
      field("Incremental run every (minutes, 1-60)", input({ type: "number", value: String(draft.intervalMinutes) }, (v) => (draft.intervalMinutes = Number(v)))),
      field("Full run every (minutes, 15-1440)", input({ type: "number", value: String(draft.fullMinutes) }, (v) => (draft.fullMinutes = Number(v)))),
      rows,
      h("button", { textContent: "Add pair", onclick: () => { draft.pairs.push({ id: globalThis.crypto.randomUUID(), collectionGuid: cols.find((c) => !draft.pairs.some((p) => p.collectionGuid === c.getGuid()))?.getGuid() ?? "", projectId: 0, deleteMode: "flag", prefer: "none", active: false }); draw(); } }),
      once("save", "Save", (button) => this.alone("save", async () => { if (await this.saveSettings(draft, token.value)) token.value = ""; }, button)),
      h("button", { textContent: "Test connection", onclick: () => void this.guard(() => this.testConnection()) }),
      logs,
    );
    await drawLogs();
    projects = await this.loadProjects();
    if (!this.unloaded && root.isConnected) draw(); // the draft survives; only the focus is lost
  }

  /**
   * The open conflicts, deleted tasks and history of a saved pair. A button stores the pick and syncs, which applies it.
   * @param {Pair} pair @param {string} name
   * @param {(key: string, label: string, fn: (button: HTMLButtonElement) => Promise<unknown>) => HTMLButtonElement} once
   * @param {() => Promise<void>} redraw
   */
  async logSection(pair, name, once, redraw) {
    const box = h("div", { style: "margin:12px 0" }, h("h4", { textContent: name }));
    try {
      const conflicts = (await this.store.readLog(pair, "conflict")).filter((r) => r.picked !== "local" && r.picked !== "remote" && !r.incomplete);
      const deleted = byAge((await this.store.readLog(pair, "tombstone")).filter((r) => r.picked !== true)).reverse(); // newest first
      const history = byAge(await this.store.readLog(pair, "history")).reverse(); // newest first
      // the rows' own lines, not every line of the pair (thymer-todo-qotu)
      const titles = await this.store.titles([...conflicts, ...history].map((r) => r.entry.guid));
      /** @param {import("./src/engine.js").LogRow} r Both values of one field of one task. */
      const both = (r) => `${titles.get(r.entry.guid) ?? r.entry.guid}, ${r.entry.field}: Thymer ${shown(r.entry.local)}, Vikunja ${shown(r.entry.remote)}`;
      const pick = (/** @type {string} */ label, /** @type {"conflict" | "tombstone"} */ kind, /** @type {string} */ id, /** @type {"local" | "remote" | undefined} */ side) =>
        once(`pick:${id}`, label, (button) => this.alone(`pick:${id}`, async () => {
          try {
            await this.store.pick(pair, kind, id, side);
            await this.syncNow(pair);
          } finally {
            await redraw();
          }
        }, button));
      const section = (/** @type {string} */ title, /** @type {Node[]} */ rows) => box.append(h("h5", { textContent: title }), ...(rows.length ? rows : [h("p", { textContent: "None" })]));
      section("Conflicts", conflicts.map((r) => h("div", {},
        h("span", { textContent: `${both(r)} ` }),
        pick("Keep Thymer", "conflict", r.id, "local"), pick("Keep Vikunja", "conflict", r.id, "remote"))));
      section("Deleted tasks", deleted.map((r) => h("div", {},
        h("span", { textContent: `${r.entry.survivor.title}, deleted in ${r.entry.side === "thymer" ? "Thymer" : "Vikunja"} (${r.entry.reason}) ` }),
        pick("Restore", "tombstone", r.id, undefined))));
      section("History", history.map((r) => h("div", {}, h("span", { textContent: both(r) }))));
    } catch (e) {
      box.append(h("p", { textContent: redactText(describe(e)) }));
    }
    return box;
  }

  /** Project names for the pair picker: one request per opened panel. Without a usable server the list is empty and the panel asks for the number. @returns {Promise<Array<{ id: number, title: string }>>} */
  async loadProjects() {
    if (this.unloaded) return [];
    const made = this.makeRemote();
    if ("error" in made || made.auth.token === this.rejected) return [];
    try {
      return await made.remote.projects();
    } catch (e) {
      if (isTyped(e) && e.class === "auth" && made.auth.token === readAuth()?.token) this.haltAuth(); // the token serves every pair (bj6.211, bj6.285)
      return [];
    }
  }

  /** @param {Config} draft @param {string} typedToken @returns {Promise<boolean>} false when nothing was saved */
  async saveSettings(draft, typedToken) {
    const next = { ...draft };
    const token = typedToken.trim();
    const auth = readAuth();
    try {
      next.baseUrl = normalizeBaseUrl(draft.baseUrl.trim()); // refuses an unsafe address; one form, so another spelling is no move (bj6.301)
    } catch (e) {
      this.show(`${describe(e)} ${e && typeof e === "object" && "fix" in e ? String(e.fix) : ""}`);
      return false;
    }
    const problem = configProblem(next, next.baseUrl);
    if (problem) {
      this.show(`Not saved: ${problem}.`);
      return false;
    }
    const rebind = !auth || !sameAddress(auth.baseUrl, next.baseUrl);
    if (rebind && !token) {
      this.show("Enter the token for this server address.");
      return false;
    }
    if (rebind && auth && !(await this.ask("Server address", `Send the token to ${next.baseUrl}?`, "Confirm"))) return false;
    if (next.baseUrl !== this.cfg.baseUrl) {
      /** @type {Pair[]} */ const linked = [];
      for (const p of this.cfg.pairs) if (next.pairs.some((q) => q.id === p.id) && (await this.linkedElsewhere(p, next.baseUrl, this.cfg.baseUrl))) linked.push(p);
      if (linked.length && !(await this.moveServer(linked, next.baseUrl))) return false;
    }
    // The token goes to device storage only, never into the shared configuration.
    const before = localStorage.getItem(AUTH_KEY);
    if (token) localStorage.setItem(AUTH_KEY, JSON.stringify({ baseUrl: next.baseUrl, token }));
    if (!same(next, this.cfg)) {
      if (await this.saveConfig(next)) return true;
      if (before === null) localStorage.removeItem(AUTH_KEY);
      else localStorage.setItem(AUTH_KEY, before); // the token stays bound to the address still saved (bj6.210)
      return false;
    }
    if (token) this.all({ type: "token" });
    return true;
  }

  /**
   * Whether the pair's links may belong to another server than `url` (bj6.196). With no address stored, a target record
   * and either links (run()'s rule, bj6.275) or an address change from `old` count.
   * @param {Pair} pair @param {string} url @param {string} old
   */
  async linkedElsewhere(pair, url, old) {
    const stored = await this.store.server(pair);
    if (stored !== null) return serverMoved(stored, url);
    const { roles, lines } = await this.store.read(pair); // one scan for both (thymer-todo-kx9u)
    return (!sameAddress(old, url) || linksUnplaced(stored, lines)) && roles.target.length > 0;
  }

  /**
   * The server question (bj6.196). Same server: the links stay and `url` is stored as theirs. Another server: the links
   * are forgotten (no task is deleted) and the stored FORGOTTEN halts every run but Activate pair's (bj6.267); nothing is
   * saved and no active flag changes. A failed store call is told and keeps the saved address.
   * A pair already FORGOTTEN has nothing to decide. A forget that was interrupted is finished without the question:
   * "same" would keep half of the links (bj6.246); only the other pairs are asked about (bj6.249).
   * Another device may write while the question is open: the server read under the lease decides each pair (bj6.272).
   * The writes hold the pair lease a run holds, under the question's own owner ID, so no run of another device or of this
   * one overlaps them or releases it (bj6.266, bj6.269): every lease is taken first, so a lease held elsewhere changes nothing.
   * @param {Pair[]} pairs @param {string} url
   * @returns {Promise<Set<string> | null>} the IDs of the pairs whose links are forgotten now; null: no answer or a failed store call
   */
  async moveServer(pairs, url) {
    /** @type {Pair[]} */ const todo = [];
    /** @type {Set<string>} */ const forgot = new Set();
    let asked = false;
    for (const p of pairs) {
      const stored = await this.store.server(p);
      if (stored === FORGOTTEN) continue;
      todo.push(p);
      asked ||= stored !== FORGETTING;
    }
    const yes = asked ? await this.ask("Server address", `Are the linked tasks on the Vikunja server at this address? Address: ${url}. Same server: the links stay. Another server: the links are forgotten and no task is deleted; syncing stops until Activate pair matches tasks by title and due date.`, "Same server", "Another server") : true;
    if (yes === null) return null;
    /** @type {Pair[]} */ const held = [];
    /** @type {Map<string, string | null>} */ const read = new Map();
    try {
      try {
        for (const p of todo) {
          await this.serial(p, async () => {
            held.push(p); // only under the lock: a busy lock took no lease to release (bj6.288)
            const mine = await takeLease(p, this.leaseDeps());
            if (mine) return void read.set(p.id, mine.server);
            held.pop(); // refused, or another instance's write came last: none to release (bj6.270)
            throw new Error(LEASED);
          });
        }
      } catch (e) {
        this.show(`The server address is not changed: ${describe(e)}`);
        return null;
      }
      try {
        for (const p of todo) {
          this.caches.delete(p.id);
          this.pairState(p.id).pending = null; // the auth halt stays: only a new token ends it (bj6.284)
          const stored = read.get(p.id);
          if (stored === FORGOTTEN) continue;
          const forget = !yes || stored === FORGETTING;
          await this.leasedWrite(p, () => {
            if (!forget) return this.store.setServer(p, url);
            forgot.add(p.id); // only now: a refused lease forgot nothing (bj6.288)
            return this.store.forgetLinks(p);
          });
        }
      } catch (e) {
        this.show(`The server address is not changed: ${describe(e)}${forgot.size ? ". If links were forgotten in part, syncing stays stopped until Activate pair." : ""}`);
        return null;
      }
      if (forgot.size) this.show("The links are forgotten; no task was deleted. Syncing stops until Activate pair matches tasks by title and due date.");
      return forgot;
    } finally {
      for (const p of held) await releaseLease(p, this.leaseDeps());
    }
  }

  /** At load: the store moves what an older build stored, for each active pair under its lock and lease. A pair another window or device holds is told and tried again (thymer-todo-ypd). */
  migrate(pairs = this.cfg.pairs.filter((p) => p.active)) {
    return Promise.all(pairs.map((p) => this.serial(p, async () => {
      // no state record, no lease to take: Activate pair makes one
      if (this.unloaded || !(await this.store.roles(p)).target.length) return;
      const deps = this.leaseDeps();
      // The store holds before its first write only, so a load with nothing to move takes no lease.
      /** @type {number | null} */ let renewed = null;
      let asked = false;
      try {
        await this.store.migrate(p, async () => {
          if (renewed !== null && deps.now() - renewed < LEASE_RENEW_MS) return;
          const step = renewed === null ? takeLease : renewLease;
          asked = true; // takeLease may throw after its write; the release clears only this instance's lease
          if (!(await step(p, deps))) throw new Error(LEASED);
          renewed = deps.now();
        });
      } finally {
        if (asked) await releaseLease(p, deps);
      }
    }).catch((e) => {
      const text = describe(e);
      this.setStatus(text);
      if (text !== BUSY && text !== LEASED) return this.show(text);
      if (this.unloaded) return;
      this.show(`The update of the pair's stored data has not run: ${text}. It is tried again in 2 minutes.`);
      const stop = () => clearTimeout(retry);
      const retry = setTimeout(() => {
        this.cleanup = this.cleanup.filter((f) => f !== stop); // a fired timer needs no unload (thymer-todo-yur4)
        void this.migrate([p]);
      }, MIGRATE_RETRY_MS);
      this.cleanup.push(stop);
    })));
  }

  /** The engine's lease rules for plugin.js's own writes (bj6.266), under their own owner ID (bj6.269). */
  leaseDeps() {
    return { store: this.store, instance: `${this.instance}:server`, now: Date.now, sleep: this.sleep };
  }

  /** A server-question write under the pair's lock, after a renewal of the lease `moveServer` took. @param {Pair} pair @param {() => Promise<void>} fn */
  leasedWrite(pair, fn) {
    return this.serial(pair, async () => {
      const deps = this.leaseDeps();
      const mine = await renewLease(pair, deps);
      // `mine` is the lease read before the renewal wrote: the second test catches one that ran out during that write,
      // when another device may have held it since (bj6.274).
      if (!mine || mine.until <= deps.now()) throw new Error(LEASED);
      await fn();
    });
  }

  /**
   * Store writes outside a run (the server question): after the runs queued on the chain and under the pair's lock, so
   * no run of this window or another one writes links between them (bj6.247). A held lock rejects.
   * @param {Pair} pair @param {() => Promise<void>} fn @returns {Promise<void>}
   */
  serial(pair, fn) {
    const job = this.chain.then(() => this.locked(pair, false, async () => (await fn(), true))).then((done) => {
      if (!done) throw new Error(BUSY);
    });
    this.chain = job.catch(() => null);
    return job;
  }

  /** Saving the configuration reloads the plugin (Q13), so nothing may rely on this instance afterwards. @param {Config} next @returns {Promise<boolean>} false: Thymer refused (told) */
  async saveConfig(next) {
    const me = /** @type {PluginGlobalPluginAPI} */ (this.data.getPluginByGuid(this.getGuid())); // Q13: verified
    if ((await withTimeout(me.saveConfiguration({ ...me.getConfiguration(), custom: next }), "saveConfiguration")) !== false) {
      for (const id of [...this.failed.keys()]) if (!next.pairs.some((p) => p.id === id && p.active)) this.failed.delete(id); // a removed or switched-off pair fails no more
      this.drawStatus();
      return true;
    }
    this.show("Thymer did not save the configuration.");
    return false;
  }

  // ---- messages ----------------------------------------------------------------------

  /** The bar shows the first failed pair, by its collection name, until that pair syncs; else the latest text (thymer-todo-b2s).
   * @param {string} text @param {{ pair: Pair, bad: boolean }} [of] the pair the text is about */
  async setStatus(text, of) {
    const clean = redactText(text);
    this.lastText = clean;
    if (of?.bad) this.failed.set(of.pair.id, `${await this.pairName(of.pair)}: ${clean}`);
    else if (of) this.failed.delete(of.pair.id);
    this.drawStatus();
  }

  /** A pair's collection name, as the settings show it; its GUID when Thymer does not answer. @param {Pair} pair */
  async pairName(pair) {
    try {
      const cols = await withTimeout(this.data.getAllCollections(), "getAllCollections");
      return cols.find((c) => c.getGuid() === pair.collectionGuid)?.getName() ?? pair.collectionGuid;
    } catch {
      return pair.collectionGuid;
    }
  }

  drawStatus() {
    const shown = this.cfg.pairs.map((p) => this.failed.get(p.id)).find((t) => t !== undefined) ?? this.lastText;
    const label = this.warning ? `${shown} (${this.warning})` : shown;
    this.bar?.setLabel(`Vikunja: ${label}`);
    this.bar?.setTooltip(label);
  }

  /** The token never reaches a message. @param {string} text */
  show(text) {
    this.ui.addToaster({ title: "Vikunja Sync", message: redactText(text), dismissible: true, autoDestroyTime: 10_000 });
  }

  /** @param {string} title @param {string} message @param {string} primaryLabel @param {string} [cancelLabel] @returns {Promise<boolean | null>} null: no answer in 120 s */
  ask(title, message, primaryLabel, cancelLabel = "Cancel") {
    if (this.unloaded) return Promise.resolve(null);
    return new Promise((resolve) => {
      /** @type {PluginToaster | undefined} */ let toaster;
      let ended = false;
      const unload = () => end(null);
      const end = (/** @type {boolean | null} */ v) => {
        if (ended) return;
        ended = true;
        clearTimeout(giveUp);
        this.cleanup = this.cleanup.filter((f) => f !== unload);
        toaster?.destroy();
        resolve(v);
      };
      const giveUp = setTimeout(() => end(null), ASK_MS);
      this.cleanup.push(unload); // an unload answers the open prompt: its buttons write nothing (bj6.286)
      // addToaster with primary and cancel buttons (Q13: the SDK has no prompt dialog)
      toaster = this.ui.addToaster({ title, message: redactText(message), dismissible: false, primaryLabel, cancelLabel, onPrimary: () => end(true), onCancel: () => end(false) });
    });
  }

  /** @param {() => Promise<unknown>} fn */
  async guard(fn) {
    if (this.unloaded) return; // a button or command of the old instance (bj6.286)
    try {
      await fn();
    } catch (e) {
      this.show(describe(e));
    }
  }
}
