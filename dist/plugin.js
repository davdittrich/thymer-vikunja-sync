"use strict";
var plugins = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // plugin.js
  var plugin_exports = {};
  __export(plugin_exports, {
    DEFAULTS: () => DEFAULTS,
    Plugin: () => Plugin
  });

  // src/engine.js
  var BREAKER = /* @__PURE__ */ __name((links) => Math.max(3, Math.ceil(0.1 * links)), "BREAKER");
  var TOMBSTONE_KEEP = 500;
  var HISTORY_KEEP = 500;
  var forbiddenText = /* @__PURE__ */ __name((pair) => `Vikunja refused a write: the token's user may only read project ${pair.projectId}. Those tasks are not synced to Vikunja.`, "forbiddenText");
  var refusal = /* @__PURE__ */ __name((e) => isTyped(e) && (e.class === "forbidden" || e.class === "invalid") ? (
    /** @type {RemoteError} */
    e
  ) : null, "refusal");
  var skipRefused = /* @__PURE__ */ __name((pair, deps, rep, e, title, task) => {
    rep.counts.skipped++;
    if (task) deps.cache.forbidden.set(task.id, task.updated);
    const text = e.class === "forbidden" ? forbiddenText(pair) : `Vikunja rejected a write for "${title}" (${e.message}). Tasks it rejects are not synced to Vikunja until they change.`;
    if (deps.cache.told.has(text)) return;
    deps.cache.told.add(text);
    (rep.warnings ??= []).push(text);
  }, "skipRefused");
  var refusedBefore = /* @__PURE__ */ __name((cache, t) => cache.forbidden.get(t.id) === t.updated, "refusedBefore");
  var TRIM_CHUNK = 50;
  var LEASE_MS = 12e4;
  var LEASE_RENEW_MS = 3e4;
  var LEASE_CONFIRM_MS = 2e3;
  var LEASE_FUTURE_CAP_MS = 24e4;
  var ORPHAN_GRACE_MS = 10 * 6e4;
  var MIGRATE_SETTLE_MS = 24 * 36e5;
  var TIMEOUT_MS = 2e4;
  var RETRY_MAX_MS = [1e3, 4e3, 16e3];
  var RETRY_AFTER_CAP_MS = 6e4;
  var TRANSFER_TIMEOUT_MS = 6e4;
  var MAX_FILE_BYTES = 20 * 1024 * 1024;
  var META_VERSION = 2;
  var TESTED_VERSION = "v2.8.0";
  var PLUGIN_ID = "davdittrich.vikunja-sync";
  var RESERVED_KINDS = (
    /** @type {const} */
    ["deleted", "moved", "duplicate", "unmatched"]
  );
  var DATE_ONLY = /^(\d{4})-(\d\d)-(\d\d)$/;
  var FIELDS = (
    /** @type {const} */
    ["title", "done", "due", "start", "labels", "description", "parent", "priority", "assignees"]
  );
  var OPTIONAL = (
    /** @type {const} */
    ["priority", "assignees"]
  );
  var comparable = /* @__PURE__ */ __name((cur, expect) => ({ ...cur, ...Object.fromEntries(OPTIONAL.filter((f) => expect[f] === void 0).map((f) => [f, void 0])) }), "comparable");
  var same = /* @__PURE__ */ __name((a, b) => JSON.stringify(a) === JSON.stringify(b), "same");
  var has = /* @__PURE__ */ __name((o) => Object.keys(o).length > 0, "has");
  var put = /* @__PURE__ */ __name((o, k, v) => {
    o[k] = v;
  }, "put");
  var addressForm = /* @__PURE__ */ __name((url) => {
    const u = new URL(url);
    return (u.origin + u.pathname).replace(/\/+$/, "");
  }, "addressForm");
  var sameAddress = /* @__PURE__ */ __name((a, b) => a === b || URL.canParse(a) && URL.canParse(b) && addressForm(a) === addressForm(b), "sameAddress");
  var serverMoved = /* @__PURE__ */ __name((stored, url) => stored !== null && !sameAddress(stored, url), "serverMoved");
  var FORGETTING = "(links being forgotten)";
  var FORGOTTEN = "(links forgotten)";
  var serverHalts = /* @__PURE__ */ __name((stored, url, initial) => serverMoved(stored, url) && !(initial && stored === FORGOTTEN), "serverHalts");
  var linksUnplaced = /* @__PURE__ */ __name((stored, lines) => stored === null && lines.some((l) => l.meta?.vikunjaId !== void 0), "linksUnplaced");
  var isTyped = /* @__PURE__ */ __name((e) => typeof e === "object" && e !== null && typeof /** @type {any} */
  e.class === "string", "isTyped");
  var timer = /* @__PURE__ */ __name((ms) => new Promise((r) => setTimeout(r, ms)), "timer");
  var keyOf = /* @__PURE__ */ __name((t) => JSON.stringify([t.title, t.due]), "keyOf");
  function groupBy(xs, f) {
    const m = /* @__PURE__ */ new Map();
    for (const x of xs) {
      const k = f(x);
      const a = m.get(k);
      if (a) a.push(x);
      else m.set(k, [x]);
    }
    return m;
  }
  __name(groupBy, "groupBy");
  function cmpCodePoint(a, b) {
    const x = Array.from(a, (c) => c.codePointAt(0) ?? 0);
    const y = Array.from(b, (c) => c.codePointAt(0) ?? 0);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (
      /** @type {number} */
      x[i] - /** @type {number} */
      y[i]
    );
    return x.length - y.length;
  }
  __name(cmpCodePoint, "cmpCodePoint");
  function normDate(d) {
    if (d === null || d === void 0 || d === "") return null;
    const s = String(d).trim();
    if (DATE_ONLY.test(s)) return s;
    if (s.startsWith("0001-01-01")) return null;
    const t = Date.parse(s);
    if (Number.isNaN(t)) return null;
    const iso = new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
    return iso.endsWith("T12:00:00Z") ? iso.slice(0, 10) : iso;
  }
  __name(normDate, "normDate");
  var HASHTAG = /^[\p{L}\p{M}\p{N}\/-]+$/u;
  var LINE_BREAK = /[\x85\p{Zl}\p{Zp}]/gu;
  var BLANK = /(?! )[\t\f\v\p{Zs}]/gu;
  var DROPPED = new RegExp(`(?![\\t\\n])[\\p{Cc}${String.fromCodePoint(6158, 8203, 8204, 8205, 65279, 65532)}]`, "gu");
  var storable = /* @__PURE__ */ __name((s) => String(s).replace(/\r\n?/g, "\n").replace(LINE_BREAK, "\n").replace(BLANK, " ").replace(DROPPED, ""), "storable");
  function normalize(raw) {
    return {
      title: storable(raw.title ?? "").replace(/\s+/g, " ").trim(),
      done: Boolean(raw.done),
      due: normDate(raw.due),
      start: normDate(raw.start),
      labels: [...new Set((raw.labels ?? []).map((s) => storable(s).trim().toLowerCase()).filter((s) => HASHTAG.test(s)))].sort(cmpCodePoint),
      description: storable(raw.description ?? "").split("\n").map((s) => s.trimEnd()).join("\n").trim(),
      // no adapter stores a trailing blank (bj6.109)
      parent: raw.parent ?? null,
      ...inRange(raw.priority, 0, 5) ? { priority: raw.priority } : {},
      ...typeof raw.assignees === "string" ? { assignees: storable(raw.assignees).replace(/\s+/g, " ").trim() } : {}
    };
  }
  __name(normalize, "normalize");
  function newCache() {
    return (
      /** @type {Cache} */
      { knownLinks: /* @__PURE__ */ new Map(), knownRecords: /* @__PURE__ */ new Map(), watermark: null, onePage: false, parkedRemote: /* @__PURE__ */ new Map(), told: /* @__PURE__ */ new Set(), seen: /* @__PURE__ */ new Set(), oversize: /* @__PURE__ */ new Set(), missing: /* @__PURE__ */ new Map(), digests: /* @__PURE__ */ new Map(), forbidden: /* @__PURE__ */ new Map(), lastRemote: /* @__PURE__ */ new Map() }
    );
  }
  __name(newCache, "newCache");
  var zeroCounts = /* @__PURE__ */ __name(() => (
    /** @type {Counts} */
    { created: 0, updated: 0, linked: 0, adopted: 0, parked: 0, deleted: 0, restored: 0, repaired: 0, conflicts: 0, skipped: 0, stale: 0, attached: 0, detached: 0 }
  ), "zeroCounts");
  var isLoopback = /* @__PURE__ */ __name((host) => host === "localhost" || /^127(\.\d{1,3}){3}$/.test(host) || host === "[::1]", "isLoopback");
  var isSafeUrl = /* @__PURE__ */ __name((u) => u.protocol === "https:" || u.protocol === "http:" && isLoopback(u.hostname), "isSafeUrl");
  var redact = /* @__PURE__ */ __name((text, token) => token ? String(text).split(token).join("***") : String(text), "redact");
  var inRange = /* @__PURE__ */ __name((n, lo, hi) => typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi, "inRange");
  function validate(pair, deps) {
    if (!deps.config.pairs.includes(pair)) return "pair is not in the configuration";
    return configProblem(deps.config, deps.authBaseUrl);
  }
  __name(validate, "validate");
  function configProblem(c, authBaseUrl) {
    if (!inRange(c.intervalMinutes, 1, 60)) return "intervalMinutes out of range";
    if (!inRange(c.fullMinutes, 15, 1440)) return "fullMinutes out of range";
    const cols = /* @__PURE__ */ new Set();
    const projects = /* @__PURE__ */ new Set();
    const ids = /* @__PURE__ */ new Set();
    for (const p of c.pairs) {
      if (typeof p.collectionGuid !== "string" || !p.collectionGuid) return "collectionGuid missing";
      if (!inRange(p.projectId, 1, Number.MAX_SAFE_INTEGER)) return "projectId out of range";
      if (!["flag", "delete"].includes(p.deleteMode)) return "deleteMode invalid";
      if (!["none", "thymer", "vikunja"].includes(p.prefer)) return "prefer invalid";
      if (cols.has(p.collectionGuid) || projects.has(p.projectId) || ids.has(p.id)) return "repeated pair, collection or project";
      cols.add(p.collectionGuid);
      projects.add(p.projectId);
      ids.add(p.id);
    }
    if (!sameAddress(c.baseUrl, authBaseUrl)) return "server address differs from the one the token is bound to";
    let u;
    try {
      u = new URL(c.baseUrl);
    } catch {
      return "server address is not a URL";
    }
    if (!isSafeUrl(u)) return "server address must be https, or http to loopback";
    return null;
  }
  __name(configProblem, "configProblem");
  function cycles(parentOf2) {
    const bad = /* @__PURE__ */ new Set();
    const done = /* @__PURE__ */ new Set();
    for (const start of parentOf2.keys()) {
      const path = [];
      const idx = /* @__PURE__ */ new Map();
      let n = start;
      while (n !== null && n !== void 0 && !done.has(n) && parentOf2.has(n)) {
        const at = idx.get(n);
        if (at !== void 0) {
          for (const x of path.slice(at)) bad.add(x);
          break;
        }
        idx.set(n, path.length);
        path.push(n);
        n = parentOf2.get(n);
      }
      for (const x of path) done.add(x);
    }
    return bad;
  }
  __name(cycles, "cycles");
  function byAge(rows) {
    return [...rows].sort((a, b) => (a.entry.at ?? 0) - (b.entry.at ?? 0));
  }
  __name(byAge, "byAge");
  function depth(key, up, memo, guard = 0) {
    const known = memo.get(key);
    if (known !== void 0) return known;
    const parent = up(key);
    const d = parent !== void 0 && parent !== key && guard < 1e3 ? 1 + depth(parent, up, memo, guard + 1) : 0;
    memo.set(key, d);
    return d;
  }
  __name(depth, "depth");
  function mergeFields(Lv, Rv, B) {
    const toLocal = {};
    const toRemote2 = {};
    const nb = {};
    const conflicts = [];
    for (const f of FIELDS) {
      const lv = Lv[f];
      const rv = Rv[f];
      if (f === "assignees" && rv !== void 0) {
        put(nb, f, rv);
        if (!same(lv, rv)) put(toLocal, f, rv);
      } else if (same(lv, rv)) {
        if (lv !== void 0) put(nb, f, lv);
      } else if (rv === void 0) {
        if (B?.[f] !== void 0) put(nb, f, B[f]);
      } else if (lv === void 0 || B && same(lv, B[f])) {
        put(toLocal, f, rv);
        put(nb, f, rv);
      } else if (B && same(rv, B[f])) {
        put(toRemote2, f, lv);
        put(nb, f, lv);
      } else {
        conflicts.push(f);
        put(nb, f, B ? B[f] : void 0);
      }
    }
    return { toLocal, toRemote: toRemote2, nb: (
      /** @type {Task} */
      nb
    ), conflicts };
  }
  __name(mergeFields, "mergeFields");
  var knownOf = /* @__PURE__ */ __name((l, vid) => new Set(l?.known && l.known.vid === vid ? l.known.ids : []), "knownOf");
  function newFiles(l, vid) {
    const ids = knownOf(l, vid);
    return (l.files ?? []).some((f) => f.name !== null && f.size <= MAX_FILE_BYTES && !(f.id !== null && ids.has(f.id)));
  }
  __name(newFiles, "newFiles");
  async function filePlan(files, known, attachments, mode, match, sure) {
    const there = new Set(attachments.map((a) => a.id));
    const stamped = files.filter((f) => f.id !== null && (known.has(f.id) || there.has(f.id)));
    const held = new Set(stamped.map((f) => (
      /** @type {number} */
      f.id
    )));
    const keep = new Set(held);
    const claim = [];
    const upload = [];
    const add = [];
    const detach = [];
    const big = [];
    const waits = /* @__PURE__ */ new Set();
    for (const f of files) {
      if (stamped.includes(f) || f.name === null) continue;
      if (f.size > MAX_FILE_BYTES) {
        big.push(f.name);
        if (f.was !== void 0) waits.add(f.was);
        continue;
      }
      let a;
      for (const x of attachments.filter((x2) => !held.has(x2.id) && x2.name === f.name && x2.size === f.size)) {
        if (await match(f, x)) {
          a = x;
          break;
        }
      }
      if (a) {
        claim.push({ file: f, id: a.id });
        held.add(a.id);
      } else upload.push(f);
    }
    for (const a of attachments) {
      if (held.has(a.id)) continue;
      if (known.has(a.id) || waits.has(a.id)) {
        keep.add(a.id);
        if (mode === "delete" && sure.has(a.id) && !waits.has(a.id)) detach.push(a);
      } else if (a.size > MAX_FILE_BYTES) big.push(a.name);
      else add.push(a);
    }
    const drop = mode === "delete" ? stamped.filter((f) => !there.has(
      /** @type {number} */
      f.id
    )) : [];
    return { claim, upload, add, detach, drop, big, keep };
  }
  __name(filePlan, "filePlan");
  var CREATED = (
    /** @type {Task} */
    { labels: (
      /** @type {string[]} */
      []
    ), parent: null }
  );
  var SKIPPED = /* @__PURE__ */ Symbol("skipped");
  var digest = /* @__PURE__ */ __name(async (a) => new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", a)).join(), "digest");
  async function join(pair, deps, kind, local, remoteTasks, isComplete, openGuids = /* @__PURE__ */ new Set(), rebuild = false, settling = false) {
    const { store, remote, cache } = deps;
    const localByGuid = new Map(local.map((l) => [l.guid, l]));
    const remoteById = new Map(remoteTasks.map((r) => [r.id, r]));
    const parkedL = local.filter((l) => l.reserved.length);
    const liveL = local.filter((l) => !l.reserved.length);
    const parkedR = remoteTasks.filter((r) => r.reserved.length);
    const liveR = remoteTasks.filter((r) => !r.reserved.length);
    const j = {
      pairs: [],
      newLocal: [],
      newRemote: [],
      lostRemote: [],
      lostLocal: [],
      dupRemote: [],
      dupLocal: [],
      skipped: 0,
      doubleClaims: [],
      liveL,
      liveR,
      parkedL,
      parkedR,
      goneKnown: [],
      localByGuid,
      remoteById
    };
    const handledL = /* @__PURE__ */ new Set();
    const handledR = /* @__PURE__ */ new Set();
    const byMarker = groupBy(liveR.filter((r) => r.markerGuid), (r) => (
      /** @type {string} */
      r.markerGuid
    ));
    const redirect = /* @__PURE__ */ new Map();
    for (const [guid, rs] of [...byMarker]) {
      if (rs.length < 2) continue;
      j.doubleClaims.push(guid);
      if (kind !== "full") {
        for (const r of rs) handledR.add(r.id);
        handledL.add(guid);
        j.skipped++;
        continue;
      }
      rs.sort((a, b) => a.id - b.id);
      const [winner, ...losers] = (
        /** @type {[RemoteTask, ...RemoteTask[]]} */
        rs
      );
      for (const loser2 of losers) {
        j.dupRemote.push(loser2);
        handledR.add(loser2.id);
        redirect.set(loser2.id, winner.id);
      }
      byMarker.set(guid, [winner]);
    }
    const vidOf = /* @__PURE__ */ __name((l) => {
      const v = l.meta?.vikunjaId;
      return v === void 0 ? null : redirect.get(v) ?? v;
    }, "vidOf");
    const claims2 = groupBy(liveL.filter((l) => vidOf(l) !== null), (l) => (
      /** @type {number} */
      vidOf(l)
    ));
    const loser = /* @__PURE__ */ new Map();
    for (const [vid, ls] of claims2) {
      if (ls.length < 2) continue;
      j.doubleClaims.push(`v:${vid}`);
      if (kind !== "full") {
        for (const l of ls) handledL.add(l.guid);
        handledR.add(vid);
        j.skipped++;
        continue;
      }
      ls.sort((a, b) => a.guid < b.guid ? -1 : 1);
      const m = remoteById.get(vid)?.markerGuid ?? null;
      const owner = m ? localByGuid.get(m) : void 0;
      if (owner && ls.includes(owner)) {
        for (const l of ls) if (l !== owner) loser.set(l.guid, "copy");
      } else if (owner && !owner.reserved.length && vidOf(owner) === null) {
        for (const l of ls) loser.set(l.guid, "copy");
      } else {
        for (const l of ls.slice(1)) loser.set(l.guid, "dup");
      }
    }
    async function resolve(vid) {
      try {
        const r = await remote.get(vid);
        return r.projectId === pair.projectId ? { r } : { lost: "moved" };
      } catch (e) {
        if (isTyped(e) && e.class === "missing") return { lost: "gone" };
        throw e;
      }
    }
    __name(resolve, "resolve");
    for (const l of liveL) {
      if (handledL.has(l.guid)) continue;
      handledL.add(l.guid);
      const lk = loser.get(l.guid);
      if (lk === "copy") {
        j.newLocal.push({ l, copy: true });
        continue;
      }
      if (lk === "dup") {
        j.dupLocal.push(l);
        continue;
      }
      const vid = vidOf(l);
      if (vid === null) {
        const rs = byMarker.get(l.guid);
        if (rs && rs.length === 1 && !handledR.has(
          /** @type {RemoteTask} */
          rs[0].id
        )) {
          const r2 = (
            /** @type {RemoteTask} */
            rs[0]
          );
          handledR.add(r2.id);
          j.pairs.push({ l, r: r2, base: CREATED, needMarker: false, mode: "adopt-local" });
        } else if (rs) j.skipped++;
        else j.newLocal.push({ l, copy: false });
        continue;
      }
      let r = remoteById.get(vid);
      if (!r) {
        const pg = l.parentGuid === null ? null : localByGuid.get(l.parentGuid)?.meta?.vikunjaId;
        if (!isComplete && l.meta && !openGuids.has(l.guid) && !newFiles(l, vid) && (pg === void 0 ? sameTask(l.task, l.meta.base, false) : sameTask({ ...l.task, parent: pg }, l.meta.base))) {
          r = { id: vid, projectId: pair.projectId, updated: "", task: l.meta.base, markerGuid: l.guid, reserved: [] };
        } else {
          const seen = !isComplete && openGuids.has(l.guid) && !newFiles(l, vid) ? cache.lastRemote.get(vid) : void 0;
          if (seen?.projectId === pair.projectId) r = structuredClone(seen);
          else {
            const res = await resolve(vid);
            if ("lost" in res) {
              j.lostRemote.push({ l, kind: res.lost });
              continue;
            }
            r = res.r;
          }
        }
      }
      if (openGuids.has(l.guid)) cache.lastRemote.set(vid, structuredClone(r));
      if (r.reserved.length) {
        handledR.add(r.id);
        j.skipped++;
        continue;
      }
      const base = l.meta?.base ?? null;
      if (r.markerGuid === l.guid) {
        handledR.add(r.id);
        j.pairs.push({ l, r, base, needMarker: false, mode: "linked" });
      } else if (r.markerGuid === null) {
        handledR.add(r.id);
        j.pairs.push({ l, r, base, needMarker: true, mode: "adopt-remote" });
      } else {
        const other = localByGuid.get(r.markerGuid);
        if (other && !other.reserved.length) j.newLocal.push({ l, copy: true });
        else if (other) j.skipped++;
        else {
          handledR.add(r.id);
          j.pairs.push({ l, r, base, needMarker: true, mode: "adopt-remote" });
        }
      }
    }
    const orphans = [];
    for (const r of liveR) {
      if (handledR.has(r.id)) continue;
      if (r.markerGuid === null) {
        j.newRemote.push(r);
        continue;
      }
      const o = localByGuid.get(r.markerGuid);
      if (!o) orphans.push(r);
      else if (!o.meta && o.reserved.includes("unmatched")) {
        j.pairs.push({ l: o, r, base: null, needMarker: false, mode: "match", unparkL: true });
      } else j.skipped++;
    }
    if (!isComplete) {
      const orphanIds = new Set(orphans.map((o) => o.id));
      for (const [guid, vid] of cache.knownLinks) {
        if (localByGuid.has(guid) || remoteById.has(vid) || orphanIds.has(vid)) continue;
        let r;
        try {
          r = await remote.get(vid);
        } catch (e) {
          if (isTyped(e) && e.class === "missing") {
            j.goneKnown.push(guid);
            continue;
          }
          throw e;
        }
        if (r.projectId === pair.projectId && r.markerGuid === guid && !r.reserved.length) {
          orphans.push(r);
          orphanIds.add(r.id);
        } else j.goneKnown.push(guid);
      }
    }
    for (const r of orphans) {
      const guid = (
        /** @type {string} */
        r.markerGuid
      );
      if (!rebuild && !cache.knownLinks.has(guid) && deps.now() - Date.parse(r.updated) < ORPHAN_GRACE_MS) continue;
      const loc = await store.locate(pair, guid);
      const late = settling || pair.deleteMode === "delete" && !cache.knownLinks.has(guid);
      const since = loc === "gone" && late && !rebuild ? cache.missing.get(guid) ?? deps.now() : null;
      if (since !== null) cache.missing.set(guid, since);
      if (loc === "in-scope" || since !== null && deps.now() - since < ORPHAN_GRACE_MS) j.skipped++;
      else if (rebuild && loc === "gone") {
        j.newRemote.push(r);
        j.goneKnown.push(guid);
      } else j.lostLocal.push({ r, guid, kind: loc === "elsewhere" ? "moved" : "gone" });
    }
    return j;
  }
  __name(join, "join");
  function matchNew(j, cache, isComplete, allowInitialMatch) {
    const parkedRemote = new Map(isComplete ? [] : cache.parkedRemote);
    for (const r of j.parkedR) parkedRemote.set(r.id, r);
    for (const r of j.liveR) parkedRemote.delete(r.id);
    const unmatchedR = [...parkedRemote.values()].filter((r) => r.reserved.includes("unmatched"));
    const pairedL = new Set(j.pairs.map((p) => p.l.guid));
    const tagL = groupBy(j.parkedL.filter((l) => l.reserved.includes("unmatched") && !pairedL.has(l.guid)), (l) => keyOf(l.task));
    const parkLocal = j.dupLocal.map((l) => ({ l, kind: "duplicate" }));
    const parkRemote = [];
    let newLocal = j.newLocal;
    let newRemote = j.newRemote;
    const takenL = /* @__PURE__ */ new Set();
    const takenR = /* @__PURE__ */ new Set();
    const markedR = new Map(unmatchedR.flatMap((r) => r.markerGuid === null ? [] : [[r.markerGuid, r]]));
    for (const { l } of newLocal) {
      const r = markedR.get(l.guid);
      if (!r) continue;
      j.pairs.push({ l, r, base: null, needMarker: false, mode: "match", unparkR: true });
      takenL.add(l.guid);
      takenR.add(r.id);
    }
    const tagR = groupBy(unmatchedR.filter((r) => !takenR.has(r.id)), (r) => keyOf(r.task));
    for (const [k, xs] of groupBy(newLocal.filter((x) => !takenL.has(x.l.guid)), (x) => keyOf(x.l.task))) {
      const tagged = tagR.get(k);
      if (xs.length === 1 && tagged?.length === 1) {
        const [x, r] = [
          /** @type {{ l: LocalTask, copy: boolean }} */
          xs[0],
          /** @type {RemoteTask} */
          tagged[0]
        ];
        j.pairs.push({ l: x.l, r, base: null, needMarker: true, mode: "match", unparkR: true });
        takenL.add(x.l.guid);
        takenR.add(r.id);
      }
    }
    for (const [k, rs] of groupBy(newRemote, (r) => keyOf(r.task))) {
      const tagged = tagL.get(k);
      if (rs.length === 1 && tagged?.length === 1) {
        const [r, l] = [
          /** @type {RemoteTask} */
          rs[0],
          /** @type {LocalTask} */
          tagged[0]
        ];
        j.pairs.push({ l, r, base: null, needMarker: true, mode: "match", unparkL: true });
        takenL.add(l.guid);
        takenR.add(r.id);
      }
    }
    newLocal = newLocal.filter((x) => !takenL.has(x.l.guid));
    newRemote = newRemote.filter((r) => !takenR.has(r.id));
    if (allowInitialMatch) {
      const nl = groupBy(newLocal, (x) => keyOf(x.l.task));
      const nr = groupBy(newRemote, (r) => keyOf(r.task));
      const drop = /* @__PURE__ */ new Set();
      for (const [k, a] of nl) {
        const b = nr.get(k);
        if (!b) continue;
        if (a.length === 1 && b.length === 1) {
          j.pairs.push({ l: (
            /** @type {{ l: LocalTask }} */
            a[0].l
          ), r: (
            /** @type {RemoteTask} */
            b[0]
          ), base: null, needMarker: true, mode: "match" });
        } else {
          for (const x of a) parkLocal.push({ l: x.l, kind: "unmatched" });
          for (const r of b) parkRemote.push({ r, kind: "unmatched" });
        }
        for (const x of a) drop.add(x.l.guid);
        for (const r of b) drop.add(r.id);
      }
      newLocal = newLocal.filter((x) => !drop.has(x.l.guid));
      newRemote = newRemote.filter((r) => !drop.has(r.id));
    }
    for (const r of j.dupRemote) parkRemote.push({ r, kind: "duplicate" });
    return { parkedRemote, newLocal, newRemote, parkLocal, parkRemote };
  }
  __name(matchNew, "matchNew");
  var SHOWS_LINES = {
    list: /* @__PURE__ */ __name((lines) => lines.map((l) => l.guid), "list"),
    read: /* @__PURE__ */ __name((r) => r.lines.map((l) => l.guid), "read"),
    locate: /* @__PURE__ */ __name((loc, _pair, guid) => loc === "gone" ? [] : [guid], "locate"),
    files: /* @__PURE__ */ __name((f, _pair, guid) => f ? [guid] : [], "files")
  };
  function watched(deps) {
    const { store, cache } = deps;
    const s = store;
    const wraps = Object.entries(SHOWS_LINES).map(([k, shows]) => [
      k,
      async (...args) => {
        const out = await s[k](...args);
        for (
          const g of
          /** @type {(o: unknown, ...a: any[]) => string[]} */
          shows(out, ...args)
        ) cache.missing.delete(g);
        return out;
      }
    ]);
    return { ...deps, store: Object.assign(Object.create(store), Object.fromEntries(wraps)) };
  }
  __name(watched, "watched");
  async function audit(pair, unwatched) {
    const deps = watched(unwatched);
    const { store, remote } = deps;
    const { roles, lines: local } = await store.read(pair);
    const listing = await remote.list(pair.projectId, {});
    const j = await join(pair, deps, "full", local, listing.tasks, true);
    const linked = j.pairs.filter((p) => p.mode === "linked");
    const okL = new Set(linked.map((p) => p.l.guid));
    const okR = new Set(linked.map((p) => p.r.id));
    return {
      linkedPairs: linked.length,
      localCount: j.liveL.length,
      remoteCount: j.liveR.length,
      doubleClaims: j.doubleClaims,
      unlinked: [...j.liveL.filter((l) => !okL.has(l.guid)).map((l) => l.guid), ...j.liveR.filter((r) => !okR.has(r.id)).map((r) => `v:${r.id}`)],
      parked: { local: j.parkedL.length, remote: j.parkedR.length },
      roleConflicts: [...roles.target.slice(1), ...roles.conflicts.slice(1), ...roles.tombstones.slice(1)]
    };
  }
  __name(audit, "audit");
  async function sync(pair, deps, opts) {
    const rep = { kind: opts.kind, mode: opts.mode, counts: zeroCounts(), conflicts: [], errors: [], cycles: 0 };
    try {
      await run(pair, watched(deps), opts, rep);
    } catch (e) {
      if (!isTyped(e)) throw e;
      rep.errors.push(e);
      rep.halted = "error";
      delete rep.watermark;
    }
    return rep;
  }
  __name(sync, "sync");
  async function attachmentSteps({ pair, deps, rep, j, newLocal, newRemote, guidToId, idToGuid }) {
    const { store, remote, cache } = deps;
    const counts = rep.counts;
    const steps = [];
    let refused = false;
    const warn = /* @__PURE__ */ __name((key, text) => {
      if (cache.told.has(key)) return;
      cache.told.add(key);
      (rep.warnings ??= []).push(text);
    }, "warn");
    const tooBig = /* @__PURE__ */ __name((name) => warn(`big:${name}`, `Not synced, over ${MAX_FILE_BYTES / 1024 / 1024} MB: ${name}`), "tooBig");
    const transfer = /* @__PURE__ */ __name(async (call, task) => {
      if (refused || task && refusedBefore(cache, task)) return SKIPPED;
      try {
        return await call();
      } catch (e) {
        if (!isTyped(e)) throw e;
        if (e.class === "auth") {
          refused = true;
          warn("attachments", "Attachments are not synced: the server refused the token. It needs tasks_attachments: read one, create, delete. Tasks sync as before.");
        } else if (
          /** @type {RemoteError} */
          e.status === 413
        ) warn("413", "Attachments: the server or a proxy refused a file as too large.");
        else if (refusal(e)) skipRefused(
          pair,
          deps,
          rep,
          /** @type {RemoteError} */
          e,
          task?.task.title ?? "",
          task
        );
        else if (e.class !== "missing") throw e;
        return SKIPPED;
      }
    }, "transfer");
    const files = /* @__PURE__ */ __name(async (title, l, listed, attachments, at, task) => {
      const known = knownOf(l, listed);
      const sums = /* @__PURE__ */ new Map();
      const sum = /* @__PURE__ */ __name((k, read) => sums.get(k) ?? sums.set(k, cache.digests.has(k) ? Promise.resolve(
        /** @type {string} */
        cache.digests.get(k)
      ) : read().then(async (b) => {
        const d = b instanceof ArrayBuffer ? await digest(b) : null;
        if (d !== null) cache.digests.set(k, d);
        return d;
      })).get(k), "sum");
      const alike = /* @__PURE__ */ __name(async (vid, f, a) => {
        const mine2 = await sum(`t:${f.guid}:${f.blob}`, async () => (await store.readFile(f.guid))?.data);
        if (mine2 === null) return false;
        return mine2 === await sum(`v:${vid}:${a.id}`, async () => {
          const b = await transfer(() => remote.download(vid, a.id));
          return b instanceof ArrayBuffer ? b : null;
        });
      }, "alike");
      const match = /* @__PURE__ */ __name((f, a) => alike(
        /** @type {number} */
        listed,
        f,
        a
      ), "match");
      const key = /* @__PURE__ */ __name((vid, id) => `${vid}:${id}`, "key");
      const old = deps.now() - (l?.known?.at ?? 0) >= ORPHAN_GRACE_MS;
      const sure = new Set([...known].filter((id) => old || cache.seen.has(key(listed, id))));
      for (const f of l?.files ?? []) if (f.id !== null) cache.seen.add(key(listed, f.id));
      const over = /* @__PURE__ */ __name((k) => cache.oversize.has(k), "over");
      const mine = (l?.files ?? []).map((f) => over(`t:${f.blob}`) ? { ...f, size: Infinity } : f);
      const theirs = attachments.map((a) => over(`v:${listed}:${a.id}`) ? { ...a, size: Infinity } : a);
      const p = await filePlan(mine, known, theirs, pair.deleteMode, match, sure);
      p.big.forEach(tooBig);
      if (task && refusedBefore(cache, task) && (p.upload.length || p.detach.length)) {
        counts.skipped++;
        p.upload.length = 0;
        p.detach.length = 0;
      }
      const write = /* @__PURE__ */ __name((op, side, ref, name) => ({ op, side, ref, title: `${title}: ${name}` }), "write");
      const writes = [
        ...p.claim.map((c) => write("link", "thymer", c.file.guid, c.file.name)),
        ...p.upload.map((f) => write("create", "vikunja", f.guid, f.name)),
        ...p.add.map((a) => write("create", "thymer", a.id, a.name)),
        ...p.detach.map((a) => write("delete", "vikunja", a.id, a.name)),
        ...p.drop.map((f) => write("delete", "thymer", f.guid, f.name))
      ];
      const sorted = /* @__PURE__ */ __name((ids) => [...ids].sort((a, b) => a - b), "sorted");
      if (!writes.length) {
        if (same(sorted(known), sorted(p.keep))) return;
        writes.push({ op: "link", side: "thymer", ref: l?.guid ?? "", title });
      }
      steps.push({
        stage: 90,
        writes,
        async run(renew) {
          const { guid, vid } = at();
          if (guid === void 0 || vid === void 0) return;
          const read = await store.files(pair, guid);
          if (!read) {
            counts.stale++;
            return;
          }
          const lines = new Map(read.files.map((f) => [f.guid, f]));
          const ids = new Set(read.files.map((f) => f.id));
          const stored = knownOf(read, vid);
          const still = /* @__PURE__ */ __name((ok2) => {
            if (!ok2) counts.stale++;
            return ok2;
          }, "still");
          const asRead = /* @__PURE__ */ __name((f) => lines.get(f.guid)?.id === f.id && lines.get(f.guid)?.blob === f.blob, "asRead");
          const waits = new Set(p.upload.flatMap((f) => f.was === void 0 ? [] : [f.was]));
          let lost = null;
          const held = /* @__PURE__ */ __name(async () => {
            try {
              await renew();
              return true;
            } catch (e) {
              lost = e;
              return false;
            }
          }, "held");
          const next = /* @__PURE__ */ new Set([...[...stored].filter((id) => p.keep.has(id) || !known.has(id)), ...[...p.keep].filter((id) => !known.has(id))]);
          const saw = /* @__PURE__ */ __name((id) => {
            next.add(id);
            cache.seen.add(key(vid, id));
          }, "saw");
          const done = /* @__PURE__ */ __name((res) => {
            if (res === "stale") counts.stale++;
            return res === "done";
          }, "done");
          const stamp2 = /* @__PURE__ */ __name(async (f, id) => {
            await renew();
            return done(await store.stampFile(
              pair,
              f.guid,
              id,
              /** @type {string} */
              f.blob
            ));
          }, "stamp");
          for (const c of p.claim) if (still(asRead(c.file)) && await stamp2(c.file, c.id)) saw(c.id);
          const planned = new Set(attachments.map((a) => a.id));
          const came = p.upload.length ? await transfer(() => remote.get(vid)) : SKIPPED;
          const late = came === SKIPPED ? [] : (came.attachments ?? []).filter((a) => !planned.has(a.id));
          for (const f of p.upload) {
            if (!still(asRead(f))) continue;
            let claimed = null;
            for (const a of late) {
              if (ids.has(a.id) || a.name !== f.name || a.size !== f.size || !await alike(vid, f, a)) continue;
              claimed = a.id;
              break;
            }
            if (claimed !== null) {
              ids.add(claimed);
              if (f.was !== void 0) waits.delete(f.was);
              if (await stamp2(f, claimed)) saw(claimed);
              continue;
            }
            const data = refused ? null : await store.readFile(f.guid);
            if (!data) continue;
            if (data.data.byteLength > MAX_FILE_BYTES) {
              tooBig(data.name);
              cache.oversize.add(`t:${data.blob}`);
              continue;
            }
            const id = await transfer(() => remote.attach(vid, data, pair.projectId), task);
            if (id === "stale") counts.stale++;
            if (id === SKIPPED || id === "stale") continue;
            if (id === null) {
              warn(`refused:${f.guid}`, `Vikunja did not take the file: ${data.name}`);
              continue;
            }
            counts.attached++;
            if (f.was !== void 0) waits.delete(f.was);
            if (await stamp2({ ...f, blob: data.blob }, id)) saw(id);
          }
          for (const a of p.add) {
            if (!still(!ids.has(a.id))) continue;
            const data = await transfer(() => remote.download(vid, a.id, pair.projectId));
            if (data === "stale") counts.stale++;
            if (data === SKIPPED || data === "stale") continue;
            if (data === null) {
              tooBig(a.name);
              cache.oversize.add(`v:${vid}:${a.id}`);
              continue;
            }
            const res = await store.addFile(pair, guid, { id: a.id, name: a.name, mime: a.mime, data }, held);
            if (lost) throw lost;
            if (!done(res)) continue;
            saw(a.id);
            counts.attached++;
          }
          for (const a of p.detach) {
            if (waits.has(a.id) || !still(!ids.has(a.id))) continue;
            const res = await transfer(() => remote.detach(vid, a.id, pair.projectId), task);
            if (res === SKIPPED || !done(res)) continue;
            next.delete(a.id);
            counts.detached++;
          }
          const left = /* @__PURE__ */ new Set();
          for (const f of p.drop) {
            await renew();
            if (done(await store.removeFile(
              pair,
              f.guid,
              /** @type {number} */
              f.id,
              guid
            ))) counts.detached++;
            else left.add(f.id);
          }
          for (const f of p.drop) if (!left.has(f.id)) next.delete(
            /** @type {number} */
            f.id
          );
          if (same(sorted(stored), sorted(next))) return;
          await renew();
          await store.setKnown(guid, { vid, ids: sorted(next), at: deps.now() });
        }
      });
    }, "files");
    for (const { l, r } of j.pairs) if (r.attachments) await files(l.task.title, l, r.id, r.attachments, () => ({ guid: l.guid, vid: r.id }), r);
    for (const { l } of newLocal) if (l.files) await files(l.task.title, l, void 0, [], () => ({ guid: l.guid, vid: guidToId.get(l.guid) }));
    for (const r of newRemote) await files(r.task.title, void 0, r.id, r.attachments ?? [], () => ({ guid: idToGuid.get(r.id), vid: r.id }), r);
    return steps;
  }
  __name(attachmentSteps, "attachmentSteps");
  function writers({ pair, deps, rep, link }) {
    const { store, remote, cache } = deps;
    const counts = rep.counts;
    const unparked = /* @__PURE__ */ new Set();
    const unpark = /* @__PURE__ */ __name(async (t) => {
      if (refusedBefore(cache, t)) {
        counts.skipped++;
        return false;
      }
      try {
        await remote.park(t.id, null, pair.projectId);
      } catch (e) {
        const why = refusal(e);
        if (!why) throw e;
        skipRefused(pair, deps, rep, why, t.task.title, t);
        return false;
      }
      unparked.add(t.id);
      return true;
    }, "unpark");
    const createTask = /* @__PURE__ */ __name(async (guid, t) => {
      const { assignees, ...rest } = t;
      const sent = { ...rest, priority: rest.priority ?? 0 };
      const linkTo = /* @__PURE__ */ __name(async (id2, part) => {
        link(guid, id2);
        await store.setMeta(guid, { v: META_VERSION, vikunjaId: id2, base: { ...sent, assignees: "", ...part && { ...CREATED, ...part } } });
      }, "linkTo");
      let id;
      try {
        id = await remote.create(pair.projectId, sent, guid);
      } catch (e) {
        if (refusal(e)) cache.forbidden.set(guid, JSON.stringify(t));
        const made = isTyped(e) && e.class !== "missing" ? (
          /** @type {RemoteError} */
          e
        ) : null;
        if (made?.created !== void 0) await linkTo(made.created, made.written ?? {}).catch(() => {
        });
        throw e;
      }
      await linkTo(id);
    }, "createTask");
    const createLine2 = /* @__PURE__ */ __name(async (id, t, pg, recordGuid) => {
      const guid = await store.create(pair, t, { v: META_VERSION, vikunjaId: id, base: { ...t, done: false, description: "" } }, pg, recordGuid);
      link(guid, id);
      await store.setMeta(guid, { v: META_VERSION, vikunjaId: id, base: t });
      return guid;
    }, "createLine");
    const markLine = /* @__PURE__ */ __name(async (guid, id, expect) => {
      if (await remote.update(id, {}, expect, guid, pair.projectId) === "done") return true;
      counts.stale++;
      return false;
    }, "markLine");
    const createRefused = /* @__PURE__ */ __name((guid, t) => cache.forbidden.get(guid) === JSON.stringify(t), "createRefused");
    return { unparked, unpark, createTask, createRefused, createLine: createLine2, markLine };
  }
  __name(writers, "writers");
  function mergeSteps(c, { unpark }, { conflictRows, tombsOf, newRemote, newRemoteIds, badL, badR, isComplete }) {
    const { pair, deps, rep, j, guidToId, idToGuid, lpar, rpar } = c;
    const { store, remote, cache } = deps;
    const counts = rep.counts;
    const { remoteById } = j;
    const mergeOf = /* @__PURE__ */ __name((p) => {
      const { l, r } = p;
      const lpg = lpar(l);
      const lp = lpg === null ? null : guidToId.get(lpg);
      const rp0 = rpar(r);
      const rp = rp0 === null ? null : idToGuid.has(rp0) || newRemoteIds.has(rp0) ? rp0 : null;
      const Rv = { ...r.task, parent: rp };
      const Lv = { ...l.task, parent: lp === void 0 ? rp : lp };
      const bp = p.base?.parent ?? null;
      const B = p.base && bp !== null && !idToGuid.has(bp) && !newRemoteIds.has(bp) ? { ...p.base, parent: null } : p.base;
      return { Lv, Rv, m: mergeFields(Lv, Rv, B), unlinked: lp === void 0 };
    }, "mergeOf");
    const merged = new Map(j.pairs.map((p) => [p, mergeOf(p)]));
    const rowsOf = new Map([...groupBy(conflictRows, (row) => (
      /** @type {string} */
      row.entry.guid
    ))].map(([g, rs]) => [g, new Map(rs.map((row) => [
      /** @type {string} */
      row.entry.field,
      row
    ]))]));
    const logged = /* @__PURE__ */ __name((f, v) => f === "description" ? normalize({ description: (
      /** @type {string} */
      v
    ) }).description : v, "logged");
    const current = /* @__PURE__ */ __name((row, f, Lv, Rv) => same(logged(f, row.entry.local), Lv[f]) && same(logged(f, row.entry.remote), Rv[f]), "current");
    const rowsByField = groupBy(conflictRows, (row) => `${row.entry.guid}\0${row.entry.field}`);
    const richOf = /* @__PURE__ */ __name((guid, f) => (rowsByField.get(`${guid}\0${f}`) ?? []).some((row) => row.entry.rich === true), "richOf");
    const sideOf = /* @__PURE__ */ __name((guid, f, Lv, Rv) => {
      if (pair.prefer !== "none" && !richOf(guid, f)) return pair.prefer === "thymer" ? "local" : "remote";
      for (const row of rowsByField.get(`${guid}\0${f}`) ?? []) if (current(row, f, Lv, Rv) && (row.picked === "local" || row.picked === "remote")) return row.picked;
      return null;
    }, "sideOf");
    const localAfter = new Map(newRemote.map((r) => [r.id, rpar(r)]));
    const remoteAfter = new Map(localAfter);
    for (const [p, { Lv, Rv, m }] of merged) {
      const side = m.conflicts.includes("parent") ? sideOf(p.l.guid, "parent", Lv, Rv) : "merged";
      const won = side === "local" ? Lv.parent : side === "remote" ? Rv.parent : m.nb.parent ?? null;
      localAfter.set(p.r.id, side === null ? Lv.parent : won);
      remoteAfter.set(p.r.id, side === null ? Rv.parent : won);
    }
    const badM = /* @__PURE__ */ new Set([...cycles(localAfter), ...cycles(remoteAfter)]);
    const held = /* @__PURE__ */ new Set();
    for (const id of badM) {
      const guid = idToGuid.get(id);
      if (!badR.has(id) && !(guid !== void 0 && badL.has(guid))) rep.cycles++;
      badR.add(id);
      if (guid !== void 0) badL.add(guid);
    }
    if (badM.size) {
      for (const p of j.pairs) {
        if (!badM.has(p.r.id)) continue;
        if (merged.get(p)?.m.conflicts.includes("parent")) held.add(p);
        merged.set(p, mergeOf(p));
      }
    }
    const steps = [];
    const open = [];
    for (const p of j.pairs) {
      const { l, r } = p;
      const { Lv, Rv, m, unlinked } = (
        /** @type {ReturnType<typeof mergeOf>} */
        merged.get(p)
      );
      const { toLocal, toRemote: toRemote2, nb } = m;
      if (unlinked && p.base) put(nb, "parent", p.base.parent);
      let history = [];
      const fresh = [];
      const drop = [];
      const rows = rowsOf.get(l.guid) ?? /* @__PURE__ */ new Map();
      for (const [f, row] of rows) if (!m.conflicts.includes(
        /** @type {keyof Task} */
        f
      ) && !(f === "parent" && held.has(p))) drop.push(row);
      let force = false;
      const opened = open.length;
      for (const f of m.conflicts) {
        const rich = richOf(l.guid, f);
        const entry = (
          /** @type {ConflictEntry} */
          { guid: l.guid, vikunjaId: r.id, field: f, local: Lv[f], remote: Rv[f], ...rich ? { rich } : {} }
        );
        const row = rows.get(f);
        const side = sideOf(l.guid, f, Lv, Rv);
        if (side === "local" && rich) force = true;
        if (side) {
          const winner = side === "local" ? Lv[f] : Rv[f];
          put(side === "local" ? toRemote2 : toLocal, f, winner);
          put(nb, f, winner);
          if (pair.prefer !== "none") history.push(entry);
          if (row) drop.push(row);
        } else if (row && !row.incomplete && current(row, f, Lv, Rv)) open.push(entry);
        else {
          if (row) drop.push(row);
          fresh.push(entry);
          if (rep.mode === "dry") open.push(entry);
        }
      }
      const invalidKey = JSON.stringify([toRemote2, p.needMarker, r.updated]);
      const refused = (has(toRemote2) || p.needMarker || p.unparkR) && (refusedBefore(cache, r) || cache.forbidden.get(l.guid) === invalidKey);
      if (refused) {
        const fs = Object.keys(toRemote2);
        for (const f of fs) put(nb, f, p.base?.[
          /** @type {keyof Task} */
          f
        ]);
        for (const row of drop.filter((x) => fs.includes(x.entry.field) && m.conflicts.includes(x.entry.field))) drop.splice(drop.indexOf(row), 1);
        for (const f of fs) delete toRemote2[
          /** @type {keyof Task} */
          f
        ];
        history = history.filter((e) => !fs.includes(e.field));
        counts.skipped++;
        if (p.unparkR) {
          open.splice(opened);
          continue;
        }
      }
      const needMarker = p.needMarker && !refused;
      const toLocalParent = "parent" in toLocal;
      const needMeta = !l.meta || l.meta.vikunjaId !== r.id || !p.base || !same(nb, p.base);
      const writes = (
        /** @type {PlannedWrite[]} */
        []
      );
      const expect = { local: l.task, remote: r.task };
      const title = l.task.title;
      if (has(toRemote2)) writes.push({ op: "update", side: "vikunja", ref: r.id, changed: toRemote2, expect, title });
      if (has(toLocal)) writes.push({ op: "update", side: "thymer", ref: l.guid, changed: toLocal, expect, title });
      if (!writes.length && (needMarker || needMeta || p.unparkL || p.unparkR)) writes.push({ op: "link", side: needMarker ? "vikunja" : "thymer", ref: l.guid, title });
      for (const e of [...history, ...fresh]) writes.push({ op: "resolve", side: "thymer", ref: `${l.guid}:${e.field}`, title });
      for (const row of drop) writes.push({ op: "resolve", side: "thymer", ref: row.id, title });
      if (!writes.length) continue;
      steps.push({
        stage: 50,
        writes,
        async run(renew) {
          const hist = [];
          for (const e of history) hist.push(await store.log(pair, "history", { ...e, at: deps.now() }));
          let landed = {};
          let local = false;
          let readOnly = false;
          let rich = false;
          const settle = /* @__PURE__ */ __name(async (end) => {
            const over = /* @__PURE__ */ __name((f) => end === "throw" || (f in toRemote2 ? f in landed : local), "over");
            const unsent = hist.filter((_, i) => !over(
              /** @type {string} */
              history[i]?.field
            ));
            if (unsent.length) await store.dropLog(pair, "history", unsent);
            const base = (
              /** @type {Task} */
              { ...nb }
            );
            for (
              const f of
              /** @type {Array<keyof Task>} */
              Object.keys(toRemote2)
            ) put(base, f, f in landed ? landed[f] : p.base?.[f]);
            if (!local) for (
              const f of
              /** @type {Array<keyof Task>} */
              Object.keys(toLocal)
            ) put(base, f, p.base?.[f]);
            if (rich) put(base, "description", void 0);
            const link = end === "done" || p.mode !== "match" && end !== "gone" && (local || has(landed));
            if (link && (!l.meta || l.meta.vikunjaId !== r.id || !p.base || !same(base, p.base))) await store.setMeta(l.guid, { v: META_VERSION, vikunjaId: r.id, base });
            if (end !== "done") return;
            if (p.mode === "match") counts.linked++;
            else if (p.mode !== "linked") counts.adopted++;
            const gone = drop.filter((row) => !(readOnly && row.entry.field in toRemote2 && !(row.entry.field in landed) && m.conflicts.includes(row.entry.field)));
            if (gone.length) await store.dropLog(pair, "conflict", gone.map((row) => row.id));
            for (const e of fresh) {
              await store.log(pair, "conflict", e);
              open.push(e);
              counts.conflicts++;
            }
          }, "settle");
          if (has(toLocal)) {
            const parentArg = toLocalParent ? toLocal.parent == null ? null : idToGuid.get(toLocal.parent) ?? null : void 0;
            if (await store.update(l.guid, toLocal, l.task, parentArg, pair) === "stale") {
              counts.stale++;
              c.retry = true;
              return settle("short");
            }
            local = true;
            counts.updated++;
          }
          if (has(toRemote2) || needMarker) {
            let res;
            try {
              res = await remote.update(r.id, toRemote2, r.task, needMarker ? l.guid : void 0, pair.projectId, force);
            } catch (e) {
              if (!isTyped(e)) throw e;
              landed = /** @type {RemoteError} */
              e.written ?? {};
              if (e.class === "missing") {
                counts.skipped++;
                c.retry = true;
                return settle("gone");
              }
              const why = refusal(e);
              if (!why) {
                await renew().then(() => settle("throw")).catch(() => {
                });
                throw e;
              }
              readOnly = true;
              if (why.class === "invalid") cache.forbidden.set(l.guid, invalidKey);
              skipRefused(pair, deps, rep, why, title, why.class === "forbidden" ? r : void 0);
            }
            if (res === "stale") {
              counts.stale++;
              c.retry = true;
              return settle("short");
            }
            if (res) landed = { ...toRemote2 };
            if (res === "refused") {
              const e = (
                /** @type {ConflictEntry} */
                { guid: l.guid, vikunjaId: r.id, field: "description", local: Lv.description, remote: Rv.description, rich: true }
              );
              await store.log(pair, "conflict", e);
              open.push(e);
              counts.conflicts++;
              delete landed.description;
              rich = true;
            }
            if (has(toRemote2) && !readOnly) counts.updated++;
          }
          if (p.unparkL) await store.park(l.guid, null, pair);
          if (p.unparkR && (readOnly || !await unpark(r))) return settle("short");
          await settle("done");
        }
      });
    }
    if (isComplete) {
      const live = new Set(j.liveL.map((l) => l.guid));
      for (const row of conflictRows) {
        const e = (
          /** @type {ConflictEntry} */
          row.entry
        );
        if (live.has(e.guid) || remoteById.has(e.vikunjaId)) continue;
        const title = tombsOf.get(e.guid)?.[0]?.entry.survivor.title ?? e.guid;
        steps.push({
          stage: 80,
          writes: [{ op: "resolve", side: "thymer", ref: row.id, title }],
          async run() {
            await store.log(pair, "history", { ...e, at: deps.now() });
            await store.dropLog(pair, "conflict", [row.id]);
          }
        });
      }
    }
    counts.conflicts = open.length;
    rep.conflicts = open;
    return { steps, open };
  }
  __name(mergeSteps, "mergeSteps");
  async function restoreSteps(c, { unpark, createTask, createRefused, createLine: createLine2, markLine }, { tombRows, parkedRemote, waiting }) {
    const { pair, deps, rep, j, guidToId, idToGuid, lpar } = c;
    const { store, remote, cache } = deps;
    const counts = rep.counts;
    const { localByGuid, remoteById } = j;
    const steps = [];
    const loss = /* @__PURE__ */ __name((row) => `${row.entry.guid}:${/** @type {TombstoneEntry} */
    row.entry.vikunjaId}`, "loss");
    const ticked = [...new Map(tombRows.filter((row) => row.picked === true).map((row) => [loss(row), row])).values()];
    const tickedByVid = new Map(ticked.map((row) => [
      /** @type {TombstoneEntry} */
      row.entry.vikunjaId,
      row
    ]));
    const tickedByGuid = new Map(ticked.map((row) => [
      /** @type {TombstoneEntry} */
      row.entry.guid,
      row
    ]));
    const restoredAbove = /* @__PURE__ */ __name((row) => {
      const e = (
        /** @type {TombstoneEntry} */
        row.entry
      );
      const l = e.side === "vikunja" ? localByGuid.get(e.guid) : void 0;
      const pg = l ? lpar(l) : null;
      const up = l ? pg === null ? void 0 : tickedByGuid.get(pg) : e.vikunjaId === 0 || e.survivor.parent === null ? void 0 : tickedByVid.get(e.survivor.parent);
      return up;
    }, "restoredAbove");
    const restoring = new Map(j.liveL.flatMap((l) => l.restores === void 0 ? [] : [[l.restores, l]]));
    const restoredAs = /* @__PURE__ */ new Map();
    const restoredIn = /* @__PURE__ */ new Map();
    const taken = /* @__PURE__ */ new Set();
    for (const row of ticked) {
      const e = (
        /** @type {TombstoneEntry} */
        row.entry
      );
      const sv = e.vikunjaId === 0 ? { ...e.survivor, parent: null } : e.survivor;
      const nest = /* @__PURE__ */ __name((t) => {
        const pg = t.parent === null ? null : idToGuid.get(t.parent) ?? restoredAs.get(t.parent) ?? null;
        return { pg, t: { ...t, parent: pg === null ? null : guidToId.get(pg) ?? null } };
      }, "nest");
      const drop = /* @__PURE__ */ __name(() => store.dropLog(pair, "tombstone", tombRows.filter((x) => loss(x) === loss(row)).map((x) => x.id)), "drop");
      const recreate = /* @__PURE__ */ __name(async () => {
        const { pg, t } = nest(sv);
        const guid = await store.create(pair, t, { v: META_VERSION, restores: row.id, ...t.start === null ? {} : { start: t.start }, ...t.priority === void 0 ? {} : { priority: t.priority } }, pg, e.recordGuid);
        if (e.recordGuid !== null) restoredIn.set(guid, e.recordGuid);
        await drop();
        await createTask(guid, t);
        if (e.vikunjaId !== 0) restoredAs.set(e.vikunjaId, guid);
        counts.restored++;
      }, "recreate");
      let body = recreate;
      let side = (
        /** @type {"thymer" | "vikunja"} */
        "thymer"
      );
      let op = (
        /** @type {PlannedWrite["op"]} */
        "restore"
      );
      let stage = 30;
      const marked = restoring.get(row.id);
      if (marked) {
        op = "resolve";
        stage = 5;
        if (e.vikunjaId !== 0) restoredAs.set(e.vikunjaId, marked.guid);
        body = /* @__PURE__ */ __name(async () => {
          const fix = {};
          if (!marked.task.done && sv.done) fix.done = true;
          const d = marked.task.description;
          if (d !== sv.description && (d === "" || sv.description.startsWith(`${d}
`))) fix.description = sv.description;
          if (has(fix)) {
            if (await store.update(marked.guid, fix, marked.task, void 0, pair) === "stale") {
              counts.stale++;
              c.retry = true;
              waiting.add(marked.guid);
              return;
            }
            Object.assign(marked.task, fix);
          }
          await drop();
        }, "body");
      } else if (e.side === "thymer" && j.liveL.some((l) => l.meta?.vikunjaId === e.vikunjaId)) {
        const parked = parkedRemote.get(e.vikunjaId);
        if (parked?.reserved.length && refusedBefore(cache, parked)) {
          counts.skipped++;
          continue;
        }
        op = "resolve";
        body = /* @__PURE__ */ __name(async () => {
          if (parked?.reserved.length && !await unpark(parked)) return;
          await drop();
        }, "body");
      } else if (e.side === "thymer") {
        let cur = remoteById.get(e.vikunjaId) ?? null;
        if (!cur && e.vikunjaId !== 0) {
          try {
            cur = await remote.get(e.vikunjaId);
          } catch (err) {
            if (!(isTyped(err) && err.class === "missing")) throw err;
          }
          if (cur && cur.projectId !== pair.projectId) cur = null;
        }
        if (cur && cur.markerGuid !== null && cur.markerGuid !== e.guid && !cur.reserved.length) {
          op = "resolve";
          body = drop;
        } else if (cur) {
          const c2 = cur;
          taken.add(c2.id);
          body = /* @__PURE__ */ __name(async () => {
            const { pg, t } = nest(c2.task);
            const guid = await createLine2(c2.id, t, pg, e.recordGuid);
            if (e.recordGuid !== null) restoredIn.set(guid, e.recordGuid);
            const free = !c2.reserved.length || await unpark(c2);
            if (await markLine(guid, c2.id, c2.task)) counts.restored++;
            if (free) await drop();
          }, "body");
        }
      } else {
        side = "vikunja";
        const l = localByGuid.get(e.guid);
        if (l && e.vikunjaId !== 0) restoredAs.set(e.vikunjaId, l.guid);
        if (l && !l.meta && !l.reserved.length) continue;
        if (l?.meta) {
          op = "resolve";
          body = /* @__PURE__ */ __name(async () => {
            if (l.reserved.length) await store.park(l.guid, null, pair);
            await drop();
          }, "body");
        } else if (l) {
          const pg = lpar(l);
          const sent = /* @__PURE__ */ __name(() => ({ ...l.task, parent: pg === null ? null : guidToId.get(pg) ?? null }), "sent");
          if (createRefused(l.guid, sent())) {
            counts.skipped++;
            continue;
          }
          body = /* @__PURE__ */ __name(async () => {
            await store.park(l.guid, null, pair);
            await createTask(l.guid, sent());
            counts.restored++;
            await drop();
          }, "body");
        } else side = "thymer";
      }
      if (op === "resolve" && !marked) stage = 80;
      steps.push({ stage, depth: stage === 30 ? depth(row, restoredAbove, /* @__PURE__ */ new Map()) : 0, writes: [{ op, side, ref: e.guid, title: sv.title }], run: body });
    }
    return { steps, restoredIn, taken };
  }
  __name(restoreSteps, "restoreSteps");
  async function run(pair, deps, opts, rep) {
    const { store, remote, cache } = deps;
    const counts = rep.counts;
    const bad = validate(pair, deps);
    if (bad) {
      rep.halted = "config";
      rep.reason = bad;
      return;
    }
    if (!pair.active && !opts.allowInitialMatch) {
      rep.halted = "inactive";
      return;
    }
    const { roles, lines: local } = await store.read(pair);
    if (!roles.target.length) {
      rep.halted = "target-missing";
      return;
    }
    const server = roles.server;
    if (serverHalts(server, deps.config.baseUrl, opts.allowInitialMatch)) {
      serverHalt(rep, server);
      return;
    }
    const setup = /* @__PURE__ */ __name(async () => {
      if (!roles.conflicts.length || !roles.tombstones.length) await store.ensureRecords(pair);
      if (server === null) await store.setServer(pair, deps.config.baseUrl);
    }, "setup");
    if (local.some((l) => l.meta && l.meta.v > META_VERSION)) {
      rep.halted = "config";
      rep.reason = "meta version is newer than this plugin";
      return;
    }
    if (linksUnplaced(server, local)) {
      serverHalt(rep, server);
      return;
    }
    const since = opts.kind === "incremental" && !cache.onePage ? cache.watermark : null;
    let isComplete = since === null;
    let listing = await remote.list(pair.projectId, since === null ? {} : { since });
    if (!isComplete && listing.needsFull) {
      listing = await remote.list(pair.projectId, {});
      isComplete = true;
    }
    const remoteTasks = listing.tasks;
    const tombRows = await store.readLog(pair, "tombstone");
    const conflictRows = await store.readLog(pair, "conflict");
    const tombsOf = groupBy(tombRows, (row) => (
      /** @type {string} */
      row.entry.guid
    ));
    const j = await join(
      pair,
      deps,
      opts.kind,
      local,
      remoteTasks,
      isComplete,
      new Set(conflictRows.map((row) => row.entry.guid)),
      roles.rebuild === true,
      roles.older === true || roles.migrated !== void 0 && deps.now() - roles.migrated < MIGRATE_SETTLE_MS
    );
    counts.skipped += j.skipped;
    const { localByGuid, remoteById } = j;
    const { parkedRemote, newLocal, newRemote, parkLocal, parkRemote } = matchNew(j, cache, isComplete, opts.allowInitialMatch);
    const badL = cycles(new Map(local.map((l) => [l.guid, l.parentGuid])));
    const badR = cycles(new Map(remoteTasks.map((r) => [r.id, r.task.parent])));
    rep.cycles = badL.size + badR.size;
    const lpar = /* @__PURE__ */ __name((l) => badL.has(l.guid) ? null : l.parentGuid, "lpar");
    const rpar = /* @__PURE__ */ __name((r) => badR.has(r.id) ? null : r.task.parent, "rpar");
    const guidToId = /* @__PURE__ */ new Map();
    const idToGuid = /* @__PURE__ */ new Map();
    const link = /* @__PURE__ */ __name((guid, id) => {
      guidToId.set(guid, id);
      idToGuid.set(id, guid);
    }, "link");
    for (const p of j.pairs) link(p.l.guid, p.r.id);
    const c = { pair, deps, rep, j, guidToId, idToGuid, link, lpar, rpar, retry: false };
    const w = writers(c);
    const { unparked, createTask, createRefused, createLine: createLine2, markLine } = w;
    const newRemoteIds = new Set(newRemote.map((r) => r.id));
    const newLocalGuids = new Set(newLocal.map((x) => x.l.guid));
    let { steps, open } = mergeSteps(c, w, { conflictRows, tombsOf, newRemote, newRemoteIds, badL, badR, isComplete });
    const tombOnce = /* @__PURE__ */ __name(async (entry) => {
      const sameLoss = /* @__PURE__ */ __name((x) => x.guid === entry.guid && x.vikunjaId === entry.vikunjaId && x.side === entry.side && sameTask(x.survivor, entry.survivor, true), "sameLoss");
      return tombsOf.get(entry.guid)?.find((row) => row.picked !== true && sameLoss(row.entry))?.id ?? await store.log(pair, "tombstone", { ...entry, at: deps.now(), mode: pair.deleteMode });
    }, "tombOnce");
    const waiting = /* @__PURE__ */ new Set();
    const depthL = /* @__PURE__ */ new Map();
    const newLineAbove = /* @__PURE__ */ __name((guid) => {
      const l = localByGuid.get(guid);
      const pg = l ? lpar(l) : null;
      return pg && newLocalGuids.has(pg) ? pg : void 0;
    }, "newLineAbove");
    for (const { l, copy } of newLocal) {
      const pg = lpar(l);
      const sent = /* @__PURE__ */ __name(() => ({ ...l.task, parent: pg === null ? null : guidToId.get(pg) ?? null }), "sent");
      if (createRefused(l.guid, sent())) {
        counts.skipped++;
        continue;
      }
      steps.push({
        stage: 10,
        depth: depth(l.guid, newLineAbove, depthL),
        writes: [{ op: "create", side: "vikunja", ref: l.guid, title: l.task.title }],
        async run() {
          if (waiting.has(l.guid)) return;
          await createTask(l.guid, sent());
          counts.created++;
          if (copy) counts.repaired++;
        }
      });
    }
    const depthR = /* @__PURE__ */ new Map();
    const newTaskAbove = /* @__PURE__ */ __name((id) => {
      const r = remoteById.get(id);
      const pp = r ? rpar(r) : null;
      return pp !== null && newRemoteIds.has(pp) ? pp : void 0;
    }, "newTaskAbove");
    for (const r of newRemote) {
      steps.push({
        stage: 10,
        depth: depth(r.id, newTaskAbove, depthR),
        writes: [{ op: "create", side: "thymer", ref: r.id, title: r.task.title }],
        async run() {
          const pp = rpar(r);
          const pg = pp === null ? null : idToGuid.get(pp) ?? null;
          const t = { ...r.task, parent: pg === null ? null : pp };
          const guid = await createLine2(r.id, t, pg, null);
          if (await markLine(guid, r.id, r.task)) counts.created++;
        }
      });
    }
    const restores = await restoreSteps(c, w, { tombRows, parkedRemote, waiting });
    steps.push(...restores.steps);
    const { restoredIn, taken } = restores;
    const kept = /* @__PURE__ */ new Set();
    const lose = /* @__PURE__ */ __name((kind, write, lost, park, remove, look, task) => {
      const del = kind === "gone" && pair.deleteMode === "delete";
      const stale = /* @__PURE__ */ __name(() => {
        counts.stale++;
        kept.add(lost.guid);
      }, "stale");
      steps.push({
        stage: 70,
        writes: [{ ...write, op: del ? "delete" : "park" }],
        task,
        async run() {
          const now = await look?.();
          if (now === "in-scope") {
            stale();
            c.retry = true;
            return;
          }
          if (kind === "moved" || now === "elsewhere") {
            if (await park("moved") === "stale") stale();
            else counts.parked++;
            return;
          }
          const tomb = await tombOnce({ ...lost, reason: pair.deleteMode === "delete" ? "delete-mode" : "deleted" });
          let res;
          try {
            res = await (del ? remove() : park("deleted"));
          } catch (e) {
            if (refusal(e) && !/** @type {RemoteError} */
            e.written) await store.dropLog(pair, "tombstone", [tomb]);
            throw e;
          }
          if (res === "stale") {
            await store.dropLog(pair, "tombstone", [tomb]);
            stale();
            return;
          }
          if (del) counts.deleted++;
          else counts.parked++;
        }
      });
    }, "lose");
    for (const { l, kind } of j.lostRemote) {
      const pg = lpar(l);
      const parent = pg === null ? null : guidToId.get(pg) ?? l.meta?.base.parent ?? null;
      const lost = { guid: l.guid, vikunjaId: l.meta?.vikunjaId ?? 0, side: (
        /** @type {const} */
        "vikunja"
      ), recordGuid: l.recordGuid, survivor: { ...l.task, parent }, base: l.meta?.base ?? null };
      lose(kind, { side: "thymer", ref: l.guid, title: l.task.title }, lost, (k) => store.park(l.guid, k, pair), () => store.remove(l.guid, pair, l.task));
    }
    for (const { r, guid, kind } of j.lostLocal) {
      if (taken.has(r.id)) continue;
      const lost = { guid, vikunjaId: r.id, side: (
        /** @type {const} */
        "thymer"
      ), recordGuid: cache.knownRecords.get(guid) ?? null, survivor: r.task, base: null };
      lose(kind, { side: "vikunja", ref: r.id, title: r.task.title }, lost, (k) => remote.park(r.id, k, pair.projectId), () => remote.remove(r.id, pair.projectId, r.task), () => store.locate(pair, guid), r);
    }
    const parkOnly = /* @__PURE__ */ __name((side, ref, title, why, park, task) => {
      steps.push({
        stage: 70,
        writes: [{ op: "park", side, ref, title, why }],
        task,
        async run() {
          if (await park() === "stale") {
            counts.stale++;
            return;
          }
          counts.parked++;
          if (why === "duplicate") counts.repaired++;
        }
      });
    }, "parkOnly");
    for (const { l, kind } of parkLocal) parkOnly("thymer", l.guid, l.task.title, kind, () => store.park(l.guid, kind, pair));
    for (const { r, kind } of parkRemote) parkOnly("vikunja", r.id, r.task.title, kind, () => remote.park(r.id, kind, pair.projectId), r);
    steps.push(...await attachmentSteps({ pair, deps, rep, j, newLocal, newRemote, guidToId, idToGuid }));
    steps = steps.filter((s) => {
      const skip = s.task !== void 0 && refusedBefore(cache, s.task);
      if (skip) counts.skipped++;
      return !skip;
    });
    steps.sort((a, b) => a.stage - b.stage || (a.depth ?? 0) - (b.depth ?? 0));
    const plan = steps.flatMap((s) => s.writes);
    const links = Math.max(j.pairs.length + j.lostRemote.length + j.lostLocal.length, cache.knownLinks.size);
    const risky = plan.filter((w2) => w2.op === "park" || w2.op === "delete");
    const tripped = risky.length > BREAKER(links);
    if (tripped) rep.breaker = risky;
    if (opts.mode === "dry") {
      rep.plan = plan;
      return;
    }
    if (opts.confirmedPlan && !same(opts.confirmedPlan, plan)) {
      rep.halted = "plan-changed";
      rep.plan = plan;
      return;
    }
    rep.plan = plan;
    const clear = roles.rebuild === true && isComplete;
    const finish = server === FORGOTTEN || clear ? async () => {
      if (clear) await store.clearRebuild(pair);
      if (server === FORGOTTEN && !c.retry) await store.setServer(pair, deps.config.baseUrl);
    } : null;
    if (!await execute(pair, deps, opts, rep, steps, setup, finish)) return;
    if (opts.allowInitialMatch && c.retry) {
      rep.halted = "incomplete";
      rep.reason = "a task changed during the apply; run Activate pair again";
    }
    for (const l of local) {
      const id = guidToId.get(l.guid);
      if (id === void 0) cache.knownLinks.delete(l.guid);
      else {
        cache.knownLinks.set(l.guid, id);
        cache.knownRecords.set(l.guid, l.recordGuid);
      }
    }
    for (const [g, id] of guidToId) cache.knownLinks.set(g, id);
    for (const [g, rec] of restoredIn) cache.knownRecords.set(g, rec);
    for (const g of [...j.lostLocal.map((x) => x.guid), ...j.goneKnown]) if (!kept.has(g)) cache.knownLinks.delete(g);
    for (const g of cache.knownRecords.keys()) if (!cache.knownLinks.has(g)) cache.knownRecords.delete(g);
    for (const g of [...j.lostLocal.map((x) => x.guid), ...j.goneKnown]) cache.missing.delete(g);
    const linked = new Set(cache.knownLinks.values());
    for (const k of cache.seen) if (!linked.has(Number(k.split(":")[0]))) cache.seen.delete(k);
    const blobs = new Set(local.flatMap((l) => (l.files ?? []).map((f) => `t:${f.blob}`)));
    for (const k of cache.oversize) if (k.startsWith("v:") ? !linked.has(Number(k.split(":")[1])) : !blobs.has(k)) cache.oversize.delete(k);
    const lineBlobs = new Set(local.flatMap((l) => (l.files ?? []).map((f) => `t:${f.guid}:${f.blob}`)));
    for (const k of cache.digests.keys()) if (k.startsWith("v:") ? !linked.has(Number(k.split(":")[1])) : !lineBlobs.has(k)) cache.digests.delete(k);
    if (isComplete) cache.onePage = listing.onePage;
    const stillOpen = new Set(open.map((e) => e.vikunjaId));
    const wrote = new Set(steps.flatMap((s) => s.writes.filter((x) => x.side === "vikunja").map((x) => x.ref)));
    for (const id of cache.lastRemote.keys()) if (!stillOpen.has(id) || wrote.has(id)) cache.lastRemote.delete(id);
    cache.parkedRemote = new Map([...parkedRemote].filter(([id]) => !unparked.has(id)));
    if (listing.maxUpdated !== null && !c.retry) {
      cache.watermark = listing.maxUpdated;
      rep.watermark = listing.maxUpdated;
    }
  }
  __name(run, "run");
  async function takeLease(pair, deps) {
    const now = deps.now();
    const cur = await deps.store.lease(pair);
    if (cur && cur.instance !== deps.instance && cur.until > now && cur.until - now <= LEASE_FUTURE_CAP_MS) return null;
    await deps.store.setLease(pair, { instance: deps.instance, until: now + LEASE_MS });
    await (deps.sleep ?? timer)(LEASE_CONFIRM_MS);
    const mine = await deps.store.lease(pair);
    return mine?.instance === deps.instance ? mine : null;
  }
  __name(takeLease, "takeLease");
  async function renewLease(pair, deps) {
    const mine = await deps.store.lease(pair);
    if (mine?.instance !== deps.instance || mine.until <= deps.now()) return null;
    await deps.store.setLease(pair, { instance: deps.instance, until: deps.now() + LEASE_MS });
    return mine;
  }
  __name(renewLease, "renewLease");
  async function releaseLease(pair, deps) {
    try {
      if ((await deps.store.lease(pair))?.instance === deps.instance) await deps.store.setLease(pair, null);
    } catch {
    }
  }
  __name(releaseLease, "releaseLease");
  var LEASE_LOST = /* @__PURE__ */ Symbol("lease lost");
  var CANCELLED = /* @__PURE__ */ Symbol("cancelled");
  var SERVER_MOVED = /* @__PURE__ */ Symbol("server moved");
  var serverHalt = /* @__PURE__ */ __name((rep, server) => {
    rep.halted = "server";
    rep.reason = server === null ? "the address of the server the links belong to is unknown" : server === FORGOTTEN ? "the links are forgotten; Activate pair matches the tasks by title and due date" : `the links belong to ${server}`;
  }, "serverHalt");
  async function execute(pair, deps, opts, rep, steps, setup, finish) {
    const { store } = deps;
    const authorized = !!opts.confirmedPlan || opts.confirmBreaker;
    const writes = steps.length > 0 || finish !== null;
    if (writes && rep.breaker && !authorized) {
      rep.halted = "breaker";
      return false;
    }
    if (writes && deps.cancelled?.()) {
      rep.halted = "cancelled";
      return false;
    }
    let lastRenew = 0;
    let held = false;
    try {
      if (writes) {
        held = true;
        const mine = await takeLease(pair, deps);
        if (!mine) {
          held = false;
          rep.halted = "lease";
          return false;
        }
        if (serverHalts(mine.server, deps.config.baseUrl, opts.allowInitialMatch)) {
          serverHalt(rep, mine.server);
          return false;
        }
        lastRenew = deps.now();
      }
      let movedTo = null;
      const renew = /* @__PURE__ */ __name(async () => {
        if (deps.cancelled?.()) throw CANCELLED;
        if (deps.now() - lastRenew < LEASE_RENEW_MS) return;
        const mine = await renewLease(pair, deps);
        if (!mine) throw LEASE_LOST;
        if (serverHalts(mine.server, deps.config.baseUrl, opts.allowInitialMatch)) {
          movedTo = mine.server;
          throw SERVER_MOVED;
        }
        lastRenew = deps.now();
      }, "renew");
      if (held) deps.remote.onRequest(renew);
      try {
        if (held) {
          await renew();
          await setup();
        }
        for (const s of steps) {
          await renew();
          try {
            await s.run(renew);
          } catch (e) {
            const why = refusal(e);
            if (!why) throw e;
            skipRefused(pair, deps, rep, why, s.writes[0]?.title ?? "", s.task);
          }
        }
        if (opts.kind === "full" && held) {
          const trim = /* @__PURE__ */ __name(async (kind, rows) => {
            for (let i = 0; i < rows.length; i += TRIM_CHUNK) {
              await renew();
              await store.dropLog(pair, kind, rows.slice(i, i + TRIM_CHUNK).map((r) => r.id));
            }
          }, "trim");
          const tombs = await store.readLog(pair, "tombstone");
          if (tombs.length > TOMBSTONE_KEEP) await trim("tombstone", byAge(tombs.filter((row) => row.picked !== true)).slice(0, tombs.length - TOMBSTONE_KEEP));
          const hist = await store.readLog(pair, "history");
          await trim("history", byAge(hist).slice(0, Math.max(0, hist.length - HISTORY_KEEP)));
        }
        if (finish) {
          await renew();
          await finish();
        }
      } catch (e) {
        if (e === CANCELLED) {
          rep.halted = "cancelled";
          return false;
        }
        if (e === SERVER_MOVED) {
          serverHalt(rep, movedTo);
          return false;
        }
        if (e !== LEASE_LOST) throw e;
        held = false;
        rep.halted = "lease";
        return false;
      } finally {
        deps.remote.onRequest(null);
      }
    } finally {
      if (held) await releaseLease(pair, deps);
    }
    if (deps.cancelled?.()) {
      rep.halted = "cancelled";
      return false;
    }
    return true;
  }
  __name(execute, "execute");
  function sameTask(a, b, withParent = true) {
    return FIELDS.every((f) => f === "parent" && !withParent || same(a[f], b[f]));
  }
  __name(sameTask, "sameTask");

  // src/device.js
  var AUTH_KEY = `${PLUGIN_ID}.auth`;
  var UI_TIMEOUT_MS = 15e3;
  var NO_TOKEN = "Set the server address and token in the settings first.";
  var ADDRESS_DIFFERS = "The shared server address differs from the one your token is bound to. Enter the token again and save to confirm it on this device.";
  var describe = /* @__PURE__ */ __name((e) => e && typeof e === "object" && "message" in e ? String(e.message) : String(e), "describe");
  function withTimeout(p, what) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${what}: no answer in ${UI_TIMEOUT_MS / 1e3} s`)), UI_TIMEOUT_MS);
      Promise.resolve(p).then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e))
      );
    });
  }
  __name(withTimeout, "withTimeout");
  function readAuth() {
    try {
      const a = JSON.parse(localStorage.getItem(AUTH_KEY) ?? "null");
      return a && typeof a.baseUrl === "string" && typeof a.token === "string" && a.token ? { baseUrl: a.baseUrl, token: a.token } : null;
    } catch {
      return null;
    }
  }
  __name(readAuth, "readAuth");
  var clearAuth = /* @__PURE__ */ __name(() => localStorage.removeItem(AUTH_KEY), "clearAuth");
  function redactText(text) {
    return redact(text, readAuth()?.token);
  }
  __name(redactText, "redactText");

  // src/schedule.js
  var WAKE_GAP_MS = 6e4;
  function decide(state, event) {
    const finished = event.type === "finished" ? event.report : null;
    const command = event.type === "command";
    const visible = event.type === "visible" ? true : event.type === "hidden" ? false : state.visible;
    let persist;
    let authHalt = state.authHalt;
    let halt;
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
      if (!finished.errors.length && !finished.halted && finished.mode === "apply") {
        if (finished.kind === "full") persist = { lastFull: lastFull = state.now };
      }
    }
    const isDue = lastFull === null || lastFull > state.now || state.now - lastFull >= state.fullMinutes * 6e4;
    const auto = isDue ? "full" : "incremental";
    const asked = command ? event.kind ?? "full" : event.type === "load" || event.type === "token" ? "full" : event.type === "focus" ? "incremental" : event.type === "visible" || event.type === "tick" ? auto : finished && pending ? pending === "full" || isDue ? "full" : "incremental" : null;
    const wake = event.type === "focus" || event.type === "visible";
    const echo = wake && state.woke !== null && state.now >= state.woke && state.now - state.woke < WAKE_GAP_MS;
    const want = echo && asked === "incremental" && !pending ? null : asked;
    let woke;
    const merge = /* @__PURE__ */ __name((a, b) => a === "full" || b === "full" ? "full" : a ?? b, "merge");
    const out = /* @__PURE__ */ __name((run3) => ({
      ...run3 ? { run: run3 } : {},
      pending,
      ...persist ? { persist } : {},
      ...halt !== void 0 ? { halt } : {},
      ...woke !== void 0 ? { woke } : {}
    }), "out");
    if (want === null || authHalt) return out();
    if (command) {
      if (state.running && !finished) return out();
      if (!event.dry && (want === "full" || pending !== "full")) pending = null;
      return out(want);
    }
    if (!state.active || !visible) {
      if (state.active && (event.type === "load" || event.type === "token")) pending = merge(pending, "full");
      return out();
    }
    if (wake) woke = state.now;
    if (state.running && !finished) {
      pending = merge(pending, want);
      return out();
    }
    const run2 = merge(want, pending);
    pending = null;
    return out(run2 ?? void 0);
  }
  __name(decide, "decide");

  // src/thymer-line.js
  var META_KEY = PLUGIN_ID;
  var ROLE_KEY = `${META_KEY}.role`;
  var LEASE_KEY = `${META_KEY}.lease`;
  var ENTRY_KEY = `${META_KEY}.entry`;
  var SERVER_KEY = `${META_KEY}.server`;
  var CHOICE_KEY = `${META_KEY}.choice`;
  var PICK_KEY = `${META_KEY}.pick`;
  var NAMED_KEY = `${META_KEY}.named`;
  var FROM_KEY = `${META_KEY}.from`;
  var MIGRATED_KEY = `${META_KEY}.migrated`;
  var FIELDS_KEY = `${META_KEY}.fields`;
  var ATTACHMENT_KEY = `${META_KEY}.attachment`;
  var KNOWN_KEY = `${META_KEY}.attachments`;
  var WAS_KEY = `${META_KEY}.was`;
  var DATA_KEY = "vikunjaSyncData";
  var ROLES = (
    /** @type {const} */
    ["target", "conflicts", "tombstones"]
  );
  var TITLE_TYPES = /* @__PURE__ */ new Set(["text", "bold", "italic", "code", "link", "linkobj", "ref"]);
  var storeError = /* @__PURE__ */ __name((op, message) => ({ class: "store", op, message }), "storeError");
  function ok(op, results) {
    if (results.some((r) => r === null || r === false)) throw storeError(op, "the Thymer SDK refused a write");
  }
  __name(ok, "ok");
  var cmp = /* @__PURE__ */ __name((a, b) => a < b ? -1 : a > b ? 1 : 0, "cmp");
  function json(v) {
    if (typeof v !== "string") return null;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  __name(json, "json");
  var segText = /* @__PURE__ */ __name((s) => typeof s.text === "string" ? s.text : typeof s.text?.title === "string" ? s.text.title : "", "segText");
  var plain = /* @__PURE__ */ __name((l) => l.segments.map(segText).join(""), "plain");
  var isNote = /* @__PURE__ */ __name((l, parents) => l.type === "text" && l.getTaskStatus() === null && !parents.has(l.guid), "isNote");
  var parentSet = /* @__PURE__ */ __name((lines) => {
    const any = new Set(lines.map((l) => l.parent_guid));
    return new Set(lines.filter((l) => l.type !== "file" || any.has(l.guid)).map((l) => l.parent_guid));
  }, "parentSet");
  var tagName = /* @__PURE__ */ __name((s) => String(s.text).replace(/^#/, "").toLowerCase(), "tagName");
  var reservedKind = /* @__PURE__ */ __name((name) => RESERVED_KINDS.find((k) => name === `vikunja-${k}`) ?? null, "reservedKind");
  var foreign = /* @__PURE__ */ __name((name) => RESERVED_KINDS.some((k) => name.toLowerCase() === `thymer-${k}`), "foreign");
  var pad = /* @__PURE__ */ __name((n) => String(n).padStart(2, "0"), "pad");
  function dateOf(dt, base) {
    const p = dt.getParts();
    if (!p.year || p.month === void 0 || !p.day) return null;
    if (p.hours === void 0) return `${String(p.year).padStart(4, "0")}-${pad(p.month + 1)}-${pad(p.day)}`;
    const d = new Date(p.year, p.month, p.day, p.hours, p.minutes ?? 0, p.seconds ?? 0);
    if (Number.isNaN(d.getTime())) return null;
    const b = base?.includes("T") ? new Date(base) : null;
    const shows = b && [b.getFullYear(), b.getMonth(), b.getDate(), b.getHours(), b.getMinutes(), b.getSeconds()].every((v, i) => v === [p.year, p.month, p.day, p.hours, p.minutes ?? 0, p.seconds ?? 0][i]);
    return shows ? b.toISOString() : d.toISOString();
  }
  __name(dateOf, "dateOf");
  var dateAt = /* @__PURE__ */ __name((segs, DT) => segs.findIndex((s) => s.type === "datetime" && new DT(s.text).getParts().year), "dateAt");
  function readLine(sdk, line, notes, base = readMeta(line.props?.[META_KEY])?.base) {
    const segments = (
      /** @type {Seg[]} */
      line.segments
    );
    const labels = [];
    const reserved = [];
    for (const s of segments) {
      if (s.type !== "hashtag") continue;
      const name = tagName(s);
      const kind = reservedKind(name);
      if (kind) reserved.push(kind);
      else if (!foreign(name)) labels.push(name);
    }
    let start = null;
    let due = null;
    const when = segments[dateAt(segments, sdk.DateTime)];
    if (when) {
      const dt = new sdk.DateTime(when.text);
      const end = dt.getRangeEnd();
      if (end) start = dateOf(dt, base?.start);
      due = dateOf(end ?? dt, base?.due);
    }
    const status = line.getTaskStatus();
    const task = normalize({
      title: segments.filter((s) => TITLE_TYPES.has(s.type)).map(segText).join(""),
      done: status === "done" || status === "canceled",
      due,
      start,
      labels,
      description: notes.map(plain).join("\n")
    });
    return { task, reserved };
  }
  __name(readLine, "readLine");
  function readMeta(stored) {
    const m = json(stored);
    if (Number.isInteger(m?.v) && m.v > META_VERSION) return { v: m.v, vikunjaId: m.vikunjaId, base: normalize({}) };
    if (!m || !Number.isInteger(m.v) || !Number.isInteger(m.vikunjaId) || typeof m.base !== "object" || m.base === null) return null;
    const base = (
      /** @type {Record<string, unknown>} */
      normalize(m.base)
    );
    for (const f of Object.keys(base)) if (!(f in m.base)) base[f] = void 0;
    return { v: m.v, vikunjaId: m.vikunjaId, base: (
      /** @type {Task} */
      base
    ), ...typeof m.moving === "string" ? { moving: m.moving } : {} };
  }
  __name(readMeta, "readMeta");
  function restoresOf(meta) {
    const m = typeof meta === "string" ? json(meta) : meta;
    return typeof m?.restores === "string" ? { restores: m.restores } : {};
  }
  __name(restoresOf, "restoresOf");
  var parentOf = /* @__PURE__ */ __name((l) => l.parent_guid === l.getRecord().guid ? null : l.parent_guid, "parentOf");
  function untitled(task, meta, stored) {
    const b = meta?.base;
    const old = meta?.v === 1 && startOnly(meta);
    const kept = json(stored);
    const priority = b?.priority !== void 0 ? b.priority : normalize({ priority: kept?.priority }).priority;
    let t = { ...task, ...priority === void 0 ? {} : { priority }, ...b?.assignees === void 0 ? {} : { assignees: b.assignees } };
    if (t.start === null) {
      const start = b?.start !== void 0 ? b.start : kept?.start;
      if (old && t.due !== null && t.due === (meta.moving ?? t.due)) t = { ...t, start: t.due, due: null };
      else if (!(old && meta.moving === void 0) && typeof start === "string") t = { ...t, start };
    }
    return t.title.trim() !== "" ? t : b ? { ...t, title: b.title } : null;
  }
  __name(untitled, "untitled");
  var startOnly = /* @__PURE__ */ __name((m) => !!m && typeof m.base.start === "string" && m.base.due === null, "startOnly");
  function claimOf(lines) {
    for (const line of lines) {
      if (parentOf(line) !== null) continue;
      const c = json(line.props?.[ROLE_KEY]);
      if (c && ROLES.includes(c.role) && Number.isInteger(c.projectId)) return { role: c.role, projectId: c.projectId, ...typeof c.collectionGuid === "string" ? { collectionGuid: c.collectionGuid } : {}, rebuild: c.rebuild === true, line };
    }
    return null;
  }
  __name(claimOf, "claimOf");
  function taskAncestor(line, byGuid) {
    for (let p = line.parent_guid, n = byGuid.size; p && n-- > 0; ) {
      const up = byGuid.get(p);
      if (!up) return null;
      if (up.getTaskStatus() !== null) return up.guid;
      p = up.parent_guid;
    }
    return null;
  }
  __name(taskAncestor, "taskAncestor");
  var entryOf = /* @__PURE__ */ __name((l) => parentOf(l) === null ? json(l.props?.[ENTRY_KEY]) : null, "entryOf");
  function twins(lines) {
    const copies = new Map(lines.filter(entryOf).map((l) => [json(l.props?.[WAS_KEY]), l]));
    return lines.flatMap(
      /** @returns {Array<[PluginLineItem, PluginLineItem]>} */
      (l) => {
        const copy = copies.get(l.guid);
        return copy ? [[l, copy]] : [];
      }
    );
  }
  __name(twins, "twins");
  function logRows(lines, kind) {
    const ticked = /* @__PURE__ */ __name((l) => l?.getTaskStatus() === "done", "ticked");
    const kids = groupBy(lines, (l) => l.parent_guid);
    const replaced = new Set(twins(lines).map(([l]) => l.guid));
    return lines.flatMap(
      /** @returns {LogRow[]} */
      (l) => {
        const e = entryOf(l);
        if (!e || e.kind !== kind || replaced.has(l.guid)) return [];
        const pick = json(l.props?.[PICK_KEY]);
        if (kind !== "conflict") return [{ id: l.guid, entry: e.entry, picked: kind === "tombstone" ? pick === true || ticked(l) : null }];
        const choices = kids.get(l.guid) ?? [];
        const sided = choices.some((c) => c.props?.[CHOICE_KEY] !== void 0);
        const choice2 = /* @__PURE__ */ __name((side) => sided ? choices.find((c) => c.props?.[CHOICE_KEY] === side) : choices[side === "local" ? 0 : 1], "choice");
        const local = choice2("local");
        const remote = choice2("remote");
        const picked = pick === "local" || pick === "remote" ? pick : ticked(local) && ticked(remote) ? "both" : ticked(local) ? "local" : ticked(remote) ? "remote" : null;
        return [{ id: l.guid, entry: e.entry, picked, ...local && remote ? {} : { incomplete: true } }];
      }
    );
  }
  __name(logRows, "logRows");
  function taskEntries(lines) {
    const kids = groupBy(lines, (l) => l.parent_guid);
    const task = /* @__PURE__ */ __name((l) => l.type === "task" || (kids.get(l.guid) ?? []).some(task), "task");
    return lines.filter((l) => entryOf(l) && task(l));
  }
  __name(taskEntries, "taskEntries");
  var tx = /* @__PURE__ */ __name((text) => ({ type: "text", text }), "tx");
  var isBlank = /* @__PURE__ */ __name((s) => s.type === "text" && !/\S/.test(s.text), "isBlank");
  var isBlankLine = /* @__PURE__ */ __name((l) => l.type === "text" && l.getTaskStatus() === null && /** @type {Seg[]} */
  l.segments.every(isBlank), "isBlankLine");
  var endsWithSpace = /* @__PURE__ */ __name((segs) => segs.length === 0 || segs[segs.length - 1]?.type === "text" && /\s$/.test(segs[segs.length - 1]?.text), "endsWithSpace");
  function without(segs, drop) {
    const dead = /* @__PURE__ */ new Set();
    segs.forEach((s, i) => {
      if (!drop(s)) return;
      dead.add(i);
      const before = segs[i - 1];
      const next = segs.slice(i + 1).find((n) => !drop(n));
      if (before && isBlank(before) && (!next || next.type === "text" && /^\s/.test(next.text))) dead.add(i - 1);
    });
    return segs.filter((_, i) => !dead.has(i));
  }
  __name(without, "without");
  var withTag = /* @__PURE__ */ __name((segs, name) => [...segs, ...endsWithSpace(segs) ? [] : [tx(" ")], { type: "hashtag", text: `#${name}` }], "withTag");
  function setTitle(segs, title) {
    const isTitle = /* @__PURE__ */ __name((s) => TITLE_TYPES.has(s.type), "isTitle");
    const a = segs.findIndex((s) => isTitle(s) && !isBlank(s));
    if (a < 0) return [tx(title + (segs[0] && !isBlank(segs[0]) ? " " : "")), ...segs];
    let b = a;
    while (b < segs.length && isTitle(
      /** @type {Seg} */
      segs[b]
    )) b++;
    const first = (
      /** @type {Seg} */
      segs[a]
    );
    const last = (
      /** @type {Seg} */
      segs[b - 1]
    );
    const lead = first.type === "text" ? /^\s*/.exec(first.text)?.[0] ?? "" : "";
    const trail = last.type === "text" ? /\s*$/.exec(last.text)?.[0] ?? "" : "";
    const rest = segs.slice(b).filter((s) => !isTitle(s) || isBlank(s));
    return [...segs.slice(0, a), tx(lead + title + trail), ...rest];
  }
  __name(setTitle, "setTitle");
  function setLabels(segs, labels) {
    const want = new Set(labels);
    let out = without(segs, (s) => s.type === "hashtag" && HASHTAG.test(tagName(s)) && !reservedKind(tagName(s)) && !foreign(tagName(s)) && !want.has(tagName(s)));
    const have = new Set(out.filter((s) => s.type === "hashtag").map(tagName));
    for (const l of labels) if (!have.has(l)) out = withTag(out, l);
    return out;
  }
  __name(setLabels, "setLabels");
  function stamp(DT, s) {
    const m = DATE_ONLY.exec(s);
    if (m) return DT.dateOnly(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const d = new Date(s);
    return DT.dateAndTime(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
  }
  __name(stamp, "stamp");
  function setDates(segs, start, due, DT) {
    const i = dateAt(segs, DT);
    const seg = due === null ? null : { type: "datetime", text: (start !== null ? stamp(DT, start).setRangeEnd(stamp(DT, due)) : stamp(DT, due)).value() };
    if (i >= 0) return seg ? [...segs.slice(0, i), seg, ...segs.slice(i + 1)] : without(segs, (s) => s === segs[i]);
    return seg ? [...segs, ...endsWithSpace(segs) ? [] : [tx(" ")], seg] : segs;
  }
  __name(setDates, "setDates");
  var taskSegments = /* @__PURE__ */ __name((t, DT) => setLabels(setDates([tx(t.title)], t.start, t.due, DT), t.labels), "taskSegments");
  var noteSegments = /* @__PURE__ */ __name((text) => text === "" ? [] : [tx(text)], "noteSegments");
  var noteTexts = /* @__PURE__ */ __name((d) => d === "" ? [] : d.split("\n"), "noteTexts");
  var asSegs = /* @__PURE__ */ __name((s) => (
    /** @type {PluginLineItemSegment[]} */
    /** @type {unknown} */
    s
  ), "asSegs");
  var createLine = /* @__PURE__ */ __name((rec, parent, after, type, segs, props) => rec.createLineItem(parent, after, type, asSegs(segs), props), "createLine");
  async function undate(sdk, op, line, start) {
    const { task } = readLine(sdk, line, []);
    if (task.start !== null || task.due === null) return task.due === null;
    if (task.due !== start) return false;
    ok(op, [await line.setMetaProperty(META_KEY, JSON.stringify({ ...json(line.props?.[META_KEY]), moving: start }))]);
    ok(op, [await line.setSegments(
      /** @type {any} */
      setDates(
        /** @type {Seg[]} */
        line.segments,
        null,
        null,
        sdk.DateTime
      )
    )]);
    return true;
  }
  __name(undate, "undate");
  async function unlink(sdk, op, line) {
    const stored = line.props?.[META_KEY];
    const read = readLine(sdk, line, []).task;
    const m = readMeta(stored);
    const { start, priority } = (
      /** @type {Task} */
      untitled({ ...read, title: "x" }, m, stored)
    );
    if (m?.v === 1 && startOnly(m) && read.start === null && read.due === start) await undate(sdk, op, line, start);
    const kept = { ...start === null ? {} : { start }, ...priority === void 0 ? {} : { priority } };
    ok(op, [await line.setMetaProperty(META_KEY, Object.keys(kept).length ? JSON.stringify({ v: META_VERSION, ...kept }) : null)]);
  }
  __name(unlink, "unlink");
  var claims = /* @__PURE__ */ __name((all, pair, role) => all.filter((s) => s.claim?.role === role && s.claim.projectId === pair.projectId && (s.claim.collectionGuid ?? (s.inPair ? pair.collectionGuid : void 0)) === pair.collectionGuid).sort((a, b) => cmp(a.rec.guid, b.rec.guid)), "claims");
  var claimJson = /* @__PURE__ */ __name((role, pair, rebuild) => JSON.stringify({ role, projectId: pair.projectId, collectionGuid: pair.collectionGuid, ...rebuild ? { rebuild } : {} }), "claimJson");
  var taskRole = /* @__PURE__ */ __name((claim) => !claim || claim.role === "target", "taskRole");
  var inScope = /* @__PURE__ */ __name((s) => s.inPair && taskRole(s.claim), "inScope");

  // src/thymer-fields.js
  var FIELD_KEYS = (
    /** @type {const} */
    ["status", "due", "start", "labels", "priority", "assignees"]
  );
  var LINELESS = /* @__PURE__ */ new Set(["priority", "assignees"]);
  var FIELD_ID = { status: "vs_status", due: "vs_due", start: "vs_start", labels: "vs_labels", priority: "vs_priority", assignees: "vs_assignees" };
  var NEWER_IDS = [FIELD_ID.priority, FIELD_ID.assignees];
  var NEWER_KEY = "vikunjaSyncFields";
  var LINE_FIELD = "vs_line";
  var lineToken = /* @__PURE__ */ __name((rec) => rec.getAllProperties().find((p) => p.guid === LINE_FIELD), "lineToken");
  var choice = /* @__PURE__ */ __name((id, label, color) => ({ id, label, icon: "", color, active: true }), "choice");
  var field = /* @__PURE__ */ __name((id, label, type, over = {}) => ({ id, label, type, icon: "ti-refresh", many: false, read_only: false, active: true, ...over }), "field");
  var FIELDS_ADDED = [
    field(FIELD_ID.status, "Vikunja status", "choice", { choices: [choice("open", "Open", "0"), choice("done", "Done", "1")] }),
    field(FIELD_ID.due, "Vikunja due", "datetime"),
    field(FIELD_ID.start, "Vikunja start", "datetime"),
    field(FIELD_ID.labels, "Vikunja labels", "hashtag", { many: true }),
    field(FIELD_ID.priority, "Vikunja priority", "choice", { choices: ["None", "Low", "Medium", "High", "Urgent", "Do now"].map((label, i) => choice(String(i), label, String(i))) }),
    field(FIELD_ID.assignees, "Vikunja assignees", "text"),
    field(LINE_FIELD, "Vikunja line", "text")
    // in no view: the line the other four hold the values of
  ];
  var view = /* @__PURE__ */ __name((id, label, type, group, icon) => ({ id, label, description: "", type, icon, shown: true, read_only: false, field_ids: ["title", ...Object.values(FIELD_ID)], sort_field_id: null, sort_dir: "asc", group_by_field_id: group }), "view");
  var VIEWS_ADDED = [view("vs_table", "Table", "table", null, "ti-table"), view("vs_board", "Board", "board", FIELD_ID.status, "ti-layout-kanban"), view("vs_calendar", "Calendar", "calendar", FIELD_ID.due, "ti-calendar")];
  function completed(conf, upgrade) {
    const has2 = /* @__PURE__ */ __name((xs, id) => !!xs?.some((x) => x.id === id), "has");
    const fields = FIELDS_ADDED.filter((f) => (!upgrade || NEWER_IDS.includes(f.id)) && !has2(conf.fields, f.id));
    const all = [...conf.fields ?? [], ...fields];
    let changed = fields.length > 0;
    const views = (conf.views ?? []).map((v) => {
      const more = has2(VIEWS_ADDED, v.id) ? NEWER_IDS.filter((id) => has2(all, id) && !v.field_ids?.includes(id)) : [];
      if (!more.length) return v;
      changed = true;
      return { ...v, field_ids: [...v.field_ids ?? [], ...more] };
    });
    const added = upgrade ? [] : VIEWS_ADDED.filter((v) => !has2(conf.views, v.id));
    if (!changed && !added.length && conf.custom?.[NEWER_KEY] === 2) return null;
    return { ...conf, fields: all, views: [...views, ...added], custom: { ...conf.custom, [NEWER_KEY]: 2 } };
  }
  __name(completed, "completed");
  var asFields = /* @__PURE__ */ __name((t) => ({ status: t.done ? "done" : "open", due: t.due, start: t.start, labels: t.labels, priority: t.priority === void 0 ? void 0 : String(t.priority), assignees: t.assignees }), "asFields");
  var priorityOf = /* @__PURE__ */ __name((v) => typeof v === "string" && /^[0-5]$/.test(v) ? Number(v) : void 0, "priorityOf");
  var userStatus = /* @__PURE__ */ __name((status) => typeof status === "string" && status !== "open" && status !== "done", "userStatus");
  function readFields(rec, DT, base) {
    const props = new Map(rec.getAllProperties().map((p) => [p.guid, p]));
    const out = {};
    for (const k of FIELD_KEYS) {
      const p = props.get(FIELD_ID[k]);
      if (!p) continue;
      if (k === "status" || k === "priority") out[k] = p.choice();
      else if (k === "assignees") out[k] = p.text() ?? "";
      else if (k === "labels") out[k] = normalize({ labels: p.texts().map((x) => x.replace(/^#/, "")) }).labels;
      else {
        const dt = p.datetime();
        out[k] = dt ? normalize({ due: dateOf(dt, base?.[
          /** @type {"due" | "start"} */
          k
        ]) }).due : null;
      }
    }
    return out;
  }
  __name(readFields, "readFields");
  function writeField(rec, k, v, DT) {
    const p = (
      /** @type {PluginProperty} */
      rec.getAllProperties().find((x) => x.guid === FIELD_ID[k])
    );
    if (k === "due" || k === "start") p.set(v === null ? null : stamp(DT, v).value());
    else p.set(v);
  }
  __name(writeField, "writeField");
  var stampOn = /* @__PURE__ */ __name((line, rec) => {
    const m = json(line.props?.[FIELDS_KEY]);
    return m?.rec === rec.guid ? m : null;
  }, "stampOn");
  var markOf = /* @__PURE__ */ __name((line, rec) => {
    const token = lineToken(rec);
    return !token || token.text() === line.guid ? stampOn(line, rec) : null;
  }, "markOf");
  var mainOf = /* @__PURE__ */ __name((lines) => lines.find((l) => parentOf(l) === null && l.getTaskStatus() !== null), "mainOf");
  var ownFields = /* @__PURE__ */ __name((line, rec) => {
    const held = lineToken(rec)?.text();
    return !held || held === line.guid;
  }, "ownFields");
  function combine(task, fields, mark, own) {
    const line = (
      /** @type {Record<string, any>} */
      asFields(task)
    );
    const stale = /* @__PURE__ */ __name((k) => !!mark?.pending && k in mark.pending && same(fields[k], mark.pending[k]), "stale");
    const edited = !mark ? [] : FIELD_KEYS.filter((k) => !LINELESS.has(k) && k in fields && k in mark && !(k === "status" && userStatus(fields[k])) && !stale(k) && !same(fields[k], mark[k]) && same(line[k], mark[k]));
    const { status, ...won } = Object.fromEntries(edited.map((k) => [k, fields[k]]));
    const priority = priorityOf(fields.priority);
    const set = priority !== void 0 && !stale("priority") && (mark && "priority" in mark ? !same(fields.priority, mark.priority) : own);
    return { ...task, ...won, ...status === void 0 ? {} : { done: status === "done" }, ...set ? { priority } : {} };
  }
  __name(combine, "combine");
  var combined = /* @__PURE__ */ __name((task, line, rec, DT, base = readMeta(line.props?.[META_KEY])?.base) => {
    const fields = readFields(rec, DT, base ?? void 0);
    const own = ownFields(line, rec);
    const t = combine(task, fields, markOf(line, rec), own);
    return own && task.assignees !== void 0 && typeof fields.assignees === "string" ? { ...t, assignees: normalize({ assignees: fields.assignees }).assignees } : t;
  }, "combined");
  function createFields(sdk, { collection, linesNoting, notMain }) {
    async function addViews(op, pair, upgrade = false) {
      const col = await collection(pair);
      const next = completed(
        /** @type {any} */
        col.getConfiguration(),
        upgrade
      );
      if (next) ok(op, [await col.saveConfiguration(next)]);
    }
    __name(addViews, "addViews");
    async function mirror(rec, o) {
      try {
        await mirrorNow(rec, o);
      } catch {
      }
    }
    __name(mirror, "mirror");
    async function mirrorNow(rec, { guid, meta, anew } = {}) {
      if (guid !== void 0 && await notMain(rec, guid)) return;
      const lines = await linesNoting(rec);
      const line = mainOf(lines);
      if (!line || guid !== void 0 && line.guid !== guid) return;
      const now = meta ?? readMeta(line.props?.[META_KEY]);
      const base = now?.base;
      const read = readLine(sdk, line, [], base).task;
      const mark = anew ? null : markOf(line, rec);
      const fields = readFields(rec, sdk.DateTime, base);
      if (!Object.keys(fields).length) return;
      const task = untitled(read, now, line.props?.[META_KEY]) ?? read;
      const own = !anew && ownFields(line, rec);
      const want = combine(task, fields, mark, own);
      const to = (
        /** @type {Record<string, any>} */
        asFields(want)
      );
      if (to.priority === void 0) to.priority = own ? fields.priority : null;
      if (to.assignees === void 0) to.assignees = own ? fields.assignees : "";
      const tried = FIELD_KEYS.filter((k) => k in fields && !same(fields[k], to[k]) && !(k === "status" && userStatus(fields[k]) && to[k] === "open"));
      for (const k of tried) {
        try {
          writeField(rec, k, to[k], sdk.DateTime);
        } catch {
        }
      }
      const token = lineToken(rec);
      if (token && token.text() !== line.guid) token.set(line.guid);
      let segments = (
        /** @type {Seg[]} */
        line.segments
      );
      if (want.start !== task.start || want.due !== task.due) segments = setDates(segments, want.start, want.due, sdk.DateTime);
      if (!same(want.labels, task.labels)) segments = setLabels(segments, want.labels);
      const jobs = [];
      if (!same(segments, line.segments)) jobs.push(line.setSegments(
        /** @type {any} */
        segments
      ));
      if (want.done !== task.done) jobs.push(line.setTaskStatus(want.done ? "done" : "none"));
      ok("setMeta", await Promise.all(jobs));
      const held = (
        /** @type {Record<string, any>} */
        readFields(rec, sdk.DateTime, base)
      );
      const failed = tried.filter((k) => !same(held[k], to[k]));
      const after = readLine(
        sdk,
        /** @type {PluginLineItem} */
        /** @type {unknown} */
        { segments, getTaskStatus: /* @__PURE__ */ __name(() => null, "getTaskStatus") },
        [],
        base
      ).task;
      const shown2 = asFields(
        /** @type {Task} */
        untitled(after, now, line.props?.[META_KEY]) ?? after
      );
      const mine = JSON.stringify({
        rec: rec.guid,
        ...held,
        ...userStatus(held.status) ? { status: "open" } : {},
        ...Object.fromEntries(
          /** @type {const} */
          ["start", "due", "priority"].filter((k) => k in held).map((k) => [k, shown2[k]])
        ),
        ...Object.fromEntries(failed.map((k) => [k, to[k]])),
        ...failed.length ? { pending: Object.fromEntries(failed.map((k) => [k, held[k]])) } : {}
      });
      if (mine !== line.props?.[FIELDS_KEY]) ok("setMeta", [await line.setMetaProperty(FIELDS_KEY, mine)]);
      for (const l of lines) if (l.guid !== line.guid && stampOn(l, rec)) ok("setMeta", [await l.setMetaProperty(FIELDS_KEY, null)]);
    }
    __name(mirrorNow, "mirrorNow");
    return { mirror, addViews };
  }
  __name(createFields, "createFields");

  // src/thymer-migrate.js
  function migrate({ sdk, tails, mains, logTails, members, collection, dataCollection: dataCollection2, scanPair, inCollection, newRecord, isSpare, trashIfEmpty, dropEntries, titleOf, addViews, mirror }) {
    const data = sdk.data;
    const movesOut = /* @__PURE__ */ __name((l) => parentOf(l) === null && l.getTaskStatus() !== null && titleOf(l) !== null, "movesOut");
    async function moveOut(line, col, name) {
      let spare;
      for (const r of await col.getAllRecords()) {
        if (r.getName() !== name || !await isSpare(r)) continue;
        spare = r;
        break;
      }
      const rec = spare ?? newRecord("migrate", col, name);
      try {
        ok("migrate", [await line.move(rec, null)]);
      } catch (e) {
        if (!spare) await trashIfEmpty(rec);
        throw e;
      }
    }
    __name(moveOut, "moveOut");
    async function asText(rec, kids, line, parent, after, props, flip) {
      const made = await createLine(
        rec,
        parent,
        after,
        "text",
        /** @type {Seg[]} */
        line.segments,
        props
      );
      ok("migrate", [made]);
      const copy = (
        /** @type {PluginLineItem} */
        made
      );
      let prev = null;
      for (const k of kids.get(line.guid) ?? []) prev = await asText(rec, kids, k, copy, prev, k.props);
      await flip?.(copy);
      return copy;
    }
    __name(asText, "asText");
    const oldStarts = /* @__PURE__ */ __name((all) => all.filter(inScope).flatMap((s) => s.lines).filter((l) => {
      const m = readMeta(l.props?.[META_KEY]);
      if (m?.v !== 1 || !startOnly(m) || l.getTaskStatus() === null) return false;
      const { start, due } = readLine(sdk, l, []).task;
      return due === null ? m.moving !== void 0 : start === null && due === m.base.start;
    }), "oldStarts");
    const unfilled = /* @__PURE__ */ __name((all) => all.filter(inScope).filter((s) => {
      const line = mainOf(s.lines);
      if (!line) return false;
      const mark = markOf(line, s.rec);
      return Object.keys(readFields(s.rec, sdk.DateTime)).some((k) => !mark || !LINELESS.has(k) && !(k in mark));
    }), "unfilled");
    return async (pair, hold = async () => {
    }, now = Date.now) => {
      tails.clear();
      mains.clear();
      logTails.clear();
      const col = await collection(pair);
      let all = await scanPair(pair);
      const left = /* @__PURE__ */ __name((from) => claims(from, pair, "target").map((s) => (
        /** @type {Claim} */
        s.claim.line
      )).filter((l) => l.props?.[FROM_KEY] !== void 0), "left");
      const logRecords = /* @__PURE__ */ __name((from) => [...claims(from, pair, "conflicts"), ...claims(from, pair, "tombstones")], "logRecords");
      const stuck = /* @__PURE__ */ __name((from) => {
        const stamped2 = claims(from, pair, "target").find((s) => !s.inPair && s.claim?.line.props?.[MIGRATED_KEY] !== void 0);
        const notes2 = stamped2 ? from.filter((s) => {
          if (!s.inPair || s.claim || !s.rec.getName().startsWith("Vikunja: ")) return false;
          const moving = s.lines.filter(movesOut);
          return moving.length > 0 && moving.every((l) => typeof readMeta(l.props?.[META_KEY])?.vikunjaId === "number") && !s.lines.some((l) => parentOf(l) === null && l.type === "text" && !isBlankLine(l)) && !(moving.length === 1 && titleOf(moving[0]) === s.rec.getName());
        }) : [];
        return { stamped: stamped2, notes: notes2 };
      }, "stuck");
      const conf = (
        /** @type {any} */
        col.getConfiguration()
      );
      const bare = !(conf.fields ?? []).some((f) => FIELDS_ADDED.some((x) => x.id === f.id));
      const older = !bare && conf.custom?.[NEWER_KEY] !== 2;
      if (!bare && !older && !unfilled(all).length && !oldStarts(all).length && !left(all).length && !ROLES.some((role) => claims(all, pair, role).some((s) => s.inPair)) && !logRecords(all).some((s) => taskEntries(s.lines).length || twins(s.lines).length) && !stuck(all).notes.length) return;
      await hold();
      all = await scanPair(pair);
      const leave = /* @__PURE__ */ __name(async (line, rec) => {
        if (rec) await trashIfEmpty(rec);
        ok("migrate", [await line.setMetaProperty(FROM_KEY, null)]);
      }, "leave");
      for (const line of left(all)) {
        const from = json(line.props?.[FROM_KEY]);
        await leave(line, typeof from === "string" && await inCollection(pair, from, true) ? data.getRecord(from) : null);
      }
      const repoint = /* @__PURE__ */ __name(async (from, to) => {
        for (const l of all.filter(inScope).flatMap((x) => x.lines)) {
          const mark = json(l.props?.[META_KEY]);
          if (mark?.restores === from) ok("migrate", [await l.setMetaProperty(META_KEY, JSON.stringify({ ...mark, restores: to }))]);
        }
      }, "repoint");
      for (const s of logRecords(all)) {
        const kids = groupBy(s.lines, (l) => l.parent_guid);
        const gone = /* @__PURE__ */ new Set();
        for (const [old, copy] of twins(s.lines)) {
          await hold();
          await repoint(old.guid, copy.guid);
          await dropEntries(s.lines, [old.guid], "migrate");
          gone.add(old.guid);
        }
        for (const old of taskEntries(s.lines).filter((l) => !gone.has(l.guid))) {
          const e = entryOf(old);
          const picked = logRows(s.lines, e.kind).find((r) => r.id === old.guid)?.picked;
          const { [ENTRY_KEY]: entry, ...props } = old.props ?? {};
          if (picked === true || picked === "local" || picked === "remote") props[PICK_KEY] = JSON.stringify(picked);
          props[WAS_KEY] = JSON.stringify(old.guid);
          await hold();
          await dropEntries(s.lines, s.lines.filter((l) => !entryOf(l) && json(l.props?.[WAS_KEY]) === old.guid).map((l) => l.guid), "migrate");
          await asText(s.rec, kids, old, null, old, props, async (copy) => {
            ok("migrate", [await copy.setMetaProperty(
              ENTRY_KEY,
              /** @type {string} */
              entry
            )]);
            await repoint(old.guid, copy.guid);
            ok("migrate", [await old.setMetaProperty(ENTRY_KEY, null)]);
          });
          await dropEntries(s.lines, [old.guid], "migrate");
        }
      }
      for (const role of ROLES) {
        let todo = claims(all, pair, role);
        const [winner] = todo;
        todo = role === "target" && todo.some((x) => x.inPair) ? todo.reverse() : todo.filter((x) => x.inPair);
        for (const s of todo) {
          const claim = (
            /** @type {Claim} */
            s.claim
          );
          if (role === "target" && s.inPair) {
            let after = claim.line;
            for (const k of s.lines.filter((l) => l.parent_guid === claim.line.guid)) {
              await hold();
              after = await k.move(s.rec, after);
              ok("migrate", [after]);
            }
            ok("migrate", [await /** @type {Claim} */
            winner.claim.line.setMetaProperty(MIGRATED_KEY, JSON.stringify(now()))]);
            for (const l of (await s.rec.getLineItems(false)).filter(movesOut)) {
              await hold();
              await moveOut(
                l,
                col,
                /** @type {string} */
                titleOf(l)
              );
            }
            if ((await data.getRecord(s.rec.guid)?.getLineItems(false))?.some(movesOut)) throw storeError("migrate", `a task line is still in "${s.rec.getName()}"`);
          }
          await hold();
          if (role === "target" && s !== winner) {
            ok("migrate", [await claim.line.setMetaProperty(ROLE_KEY, null)]);
            continue;
          }
          if (!s.inPair) continue;
          const home = await dataCollection2(data, "migrate");
          ok("migrate", [await claim.line.setMetaProperty(ROLE_KEY, claimJson(role, pair, claim.rebuild))]);
          if (role === "target") {
            ok("migrate", [await claim.line.setMetaProperty(FROM_KEY, JSON.stringify(s.rec.guid))]);
            await moveOut(claim.line, home, "Vikunja sync: state");
            await leave(claim.line, s.rec);
          } else ok("migrate", [await s.rec.moveToCollection(home)]);
        }
      }
      const { stamped, notes } = stuck(all);
      if (stamped && notes.length) ok("migrate", [await /** @type {Claim} */
      stamped.claim.line.setMetaProperty(MIGRATED_KEY, JSON.stringify(now()))]);
      for (const s of notes) {
        for (const l of s.lines.filter(movesOut)) {
          await hold();
          await moveOut(
            l,
            col,
            /** @type {string} */
            titleOf(l)
          );
        }
        await trashIfEmpty(s.rec);
      }
      if (bare || older) await addViews("migrate", pair, older);
      for (const l of oldStarts(await scanPair(pair))) {
        await hold();
        const stored = json(l.props?.[META_KEY]);
        if (await undate(
          sdk,
          "migrate",
          l,
          /** @type {Meta} */
          readMeta(l.props?.[META_KEY]).base.start
        )) ok("migrate", [await l.setMetaProperty(META_KEY, JSON.stringify({ ...stored, moving: void 0, v: META_VERSION }))]);
      }
      for (const s of unfilled(await scanPair(pair))) {
        await hold();
        await mirror(s.rec);
      }
      members.clear();
    };
  }
  __name(migrate, "migrate");

  // src/thymer.js
  var guarded = /* @__PURE__ */ __name((op, fn) => async (...a) => {
    try {
      return await fn(...a);
    } catch (e) {
      throw typeof e === "object" && e !== null && /** @type {any} */
      e.class === "store" ? e : storeError(op, e instanceof Error ? e.message : String(e));
    }
  }, "guarded");
  var shown = /* @__PURE__ */ __name((v) => typeof v === "string" ? v : JSON.stringify(v), "shown");
  function knownOn(line) {
    const k = json(line.props?.[KNOWN_KEY]);
    return Number.isInteger(k?.vid) && Array.isArray(k.ids) ? { known: { vid: k.vid, ids: k.ids.filter(Number.isInteger), ...typeof k.at === "number" ? { at: k.at } : {} } } : {};
  }
  __name(knownOn, "knownOn");
  function stampOf(line) {
    const s = json(line.props?.[ATTACHMENT_KEY]);
    return Number.isInteger(s?.id) && typeof s.blob === "string" ? s : null;
  }
  __name(stampOf, "stampOf");
  async function fileOf(line) {
    const blob = await line.getBlob().catch(() => null);
    const s = stampOf(line);
    const id = s && (!blob || s.blob === blob.guid) ? s.id : null;
    return { guid: line.guid, name: blob?.fileName ?? null, size: blob?.fileSize ?? 0, id, blob: blob?.guid ?? null, ...s && id === null ? { was: s.id } : {} };
  }
  __name(fileOf, "fileOf");
  async function collectionOf(data, pair) {
    const col = (await data.getAllCollections()).find((c) => c.getGuid() === pair.collectionGuid);
    if (!col) throw storeError("scan", `collection ${pair.collectionGuid} not found`);
    return col;
  }
  __name(collectionOf, "collectionOf");
  async function recordCollection(data, guids, recGuid) {
    if (!recGuid) return void 0;
    for (const c of await data.getAllCollections()) if (guids.includes(c.getGuid()) && (await c.getAllRecords()).some((r) => r.guid === recGuid)) return c.getGuid();
    return void 0;
  }
  __name(recordCollection, "recordCollection");
  async function* workspaceLines(data) {
    for (const c of await data.getAllCollections()) {
      for (const r of await c.getAllRecords()) yield* await r.getLineItems(false);
    }
  }
  __name(workspaceLines, "workspaceLines");
  async function lineOf(data, guid) {
    return await data.getLineItem(guid) ?? rescan(data, guid);
  }
  __name(lineOf, "lineOf");
  async function rescan(data, guid) {
    for await (const l of workspaceLines(data)) if (l.guid === guid) return l;
    return null;
  }
  __name(rescan, "rescan");
  var isDataCollection = /* @__PURE__ */ __name((c) => c.getConfiguration()?.custom?.[DATA_KEY] === true, "isDataCollection");
  async function holdsClaim(c) {
    for (const rec of await c.getAllRecords()) {
      if (!rec.getName().startsWith("Vikunja sync: ")) continue;
      const of = claimOf(await rec.getLineItems(false))?.collectionGuid;
      if (of !== void 0 && of !== c.getGuid()) return true;
    }
    return false;
  }
  __name(holdsClaim, "holdsClaim");
  async function dataCollections(data) {
    const all = await data.getAllCollections();
    let found = all.filter(isDataCollection);
    if (!found.length) {
      for (const c of all) if (await holdsClaim(c)) found.push(c);
    }
    return found.sort((a, b) => cmp(a.getGuid(), b.getGuid()));
  }
  __name(dataCollections, "dataCollections");
  async function dataCollection(data, op) {
    const [found] = await dataCollections(data);
    if (found) return found;
    const made = await data.createCollection();
    if (!made) throw storeError(op, "the data collection was not created");
    const conf = made.getConfiguration();
    ok(op, [await made.saveConfiguration({ ...conf, name: "Vikunja Sync data", sidebar_display_mode: { mode: "hidden_completely" }, show_sidebar_items: false, show_cmdpal_items: false, custom: { ...conf.custom, [DATA_KEY]: true } })]);
    const [again] = await dataCollections(data);
    if (!again) throw storeError(op, "the data collection was not found again");
    return again;
  }
  __name(dataCollection, "dataCollection");
  async function scan(data, pair) {
    const cols = [await collectionOf(data, pair), ...await dataCollections(data)];
    const recs = await Promise.all(cols.map(async (c, i) => (await c.getAllRecords()).map((rec) => ({ rec, inPair: i === 0 }))));
    return Promise.all(recs.flat().map(async ({ rec, inPair }) => {
      const lines = await rec.getLineItems(false);
      return { rec, lines, claim: claimOf(lines), inPair };
    }));
  }
  __name(scan, "scan");
  var serverOn = /* @__PURE__ */ __name((claim) => {
    const url = json(claim?.line.props?.[SERVER_KEY]);
    return typeof url === "string" ? url : null;
  }, "serverOn");
  var rolesOf = /* @__PURE__ */ __name((all, pair) => {
    const target = claims(all, pair, "target");
    const stamps = target.map((s) => json(s.claim?.line.props?.[MIGRATED_KEY])).filter((m) => typeof m === "number");
    const migrated = stamps.length ? Math.max(...stamps) : void 0;
    return {
      target: target.map((s) => s.rec.guid),
      conflicts: claims(all, pair, "conflicts").map((s) => s.rec.guid),
      tombstones: claims(all, pair, "tombstones").map((s) => s.rec.guid),
      rebuild: target.length > 0 && target.every((s) => s.claim?.rebuild === true),
      server: serverOn(target[0]?.claim),
      // an older build's claim (`claims` counts one only in the pair's own collection): `migrate` is still to run
      ...ROLES.some((role) => claims(all, pair, role).some((s) => s.claim?.collectionGuid === void 0)) ? { older: true } : {},
      ...migrated === void 0 ? {} : { migrated }
    };
  }, "rolesOf");
  function createTaskStore(sdk) {
    const data = sdk.data;
    const collection = /* @__PURE__ */ __name((pair) => collectionOf(data, pair), "collection");
    const logs = /* @__PURE__ */ new Set();
    const scanPair = /* @__PURE__ */ __name(async (pair) => {
      const all = await scan(data, pair);
      for (const s of all) {
        if (inScope(s)) logs.delete(s.rec.guid);
        else logs.add(s.rec.guid);
      }
      return all;
    }, "scanPair");
    const titleOf = /* @__PURE__ */ __name((line) => untitled(readLine(sdk, line, []).task, readMeta(line.props?.[META_KEY]), line.props?.[META_KEY])?.title ?? null, "titleOf");
    function newRecord(op, col, name) {
      const guid = col.createRecord(name);
      const rec = guid ? data.getRecord(guid) : null;
      if (!rec) throw storeError(op, `the record "${name}" was not created`);
      return rec;
    }
    __name(newRecord, "newRecord");
    async function isSpare(rec) {
      const lines = await rec.getLineItems(false);
      if (claimOf(lines) || !lines.every(isBlankLine) || (await rec.getBackReferenceRecords()).length) return false;
      const fields = new Set((await data.getAllCollections()).flatMap((c) => c.getConfiguration()?.fields ?? []).filter((f) => !f.read_only && f.id !== "title" && f.id !== "collection" && !FIELDS_ADDED.some((x) => x.id === f.id)).map((f) => f.id));
      return !rec.getAllProperties().some((p) => fields.has(p.guid) && p.count() > 0);
    }
    __name(isSpare, "isSpare");
    async function trashIfEmpty(rec) {
      if (!await isSpare(rec)) return true;
      rec.trash();
      return false;
    }
    __name(trashIfEmpty, "trashIfEmpty");
    async function fresh(op, guid) {
      const line = await lineOf(data, guid);
      if (!line) throw storeError(op, `no line ${guid}`);
      return line;
    }
    __name(fresh, "fresh");
    async function lineNow(guid, hit, first, rec, fields) {
      const main = (!!markOf(first, rec) || fields || priorityOf(readFields(rec, sdk.DateTime).priority) !== void 0) && !await notMain(rec, guid) && mainOf(await linesNoting(rec))?.guid === guid;
      let up;
      let below;
      let line;
      if (hit) {
        const tree = await hit.getTreeContext();
        up = tree.ancestors.find((a) => a.getTaskStatus() !== null)?.guid ?? null;
        below = tree.descendants;
        line = await data.getLineItem(guid);
      } else {
        below = await rec.getLineItems(false);
        line = below.find((l) => l.guid === guid);
        up = line ? taskAncestor(line, new Map(below.map((l) => [l.guid, l]))) : null;
      }
      if (!line || line.getTaskStatus() === null || line.getRecord().guid !== rec.guid) return null;
      const parents = parentSet(below);
      const notes = below.filter((l) => l.parent_guid === guid && isNote(l, parents));
      const meta = readMeta(line.props?.[META_KEY]);
      const { task: read } = readLine(sdk, line, notes, meta?.base ?? null);
      const titled = untitled(read, meta, line.props?.[META_KEY]) ?? read;
      return { main, up, below, line, notes, read, now: main ? combined(titled, line, rec, sdk.DateTime, meta?.base ?? null) : titled };
    }
    __name(lineNow, "lineNow");
    const lastChild = /* @__PURE__ */ __name((lines, parent, except) => lines.filter((l) => parentOf(l) === parent && l.guid !== except).at(-1) ?? null, "lastChild");
    let workspace = null;
    async function located(guid) {
      const line = await data.getLineItem(guid);
      if (line) return line;
      if (!workspace) {
        const built = /* @__PURE__ */ new Map();
        for await (const l of workspaceLines(data)) built.set(l.guid, l);
        workspace = built;
      }
      return workspace.get(guid) ?? null;
    }
    __name(located, "located");
    const known = /* @__PURE__ */ new Map();
    const remember = /* @__PURE__ */ __name((pair, all) => {
      const r = rolesOf(all, pair);
      known.set(pair.id, r);
      return r;
    }, "remember");
    async function claimed(pair, role) {
      const guid = known.get(pair.id)?.[role][0];
      const rec = guid ? data.getRecord(guid) : null;
      if (rec) {
        const lines = await rec.getLineItems(false);
        const claim = claimOf(lines);
        const inPair = !!claim && claim.collectionGuid === void 0 && await inCollection(pair, rec.guid);
        const [mine] = claims([{ rec, lines, claim, inPair }], pair, role);
        if (mine) return mine;
      }
      const all = await scanPair(pair);
      remember(pair, all);
      return claims(all, pair, role)[0];
    }
    __name(claimed, "claimed");
    const tails = /* @__PURE__ */ new Map();
    const mains = /* @__PURE__ */ new Map();
    async function linesNoting(rec) {
      const lines = await rec.getLineItems(false);
      const main = mainOf(lines);
      if (main) mains.set(rec.guid, main.guid);
      else mains.delete(rec.guid);
      return lines;
    }
    __name(linesNoting, "linesNoting");
    async function notMain(rec, guid) {
      const noted = mains.get(rec.guid);
      if (noted === void 0 || noted === guid) return false;
      const line = await data.getLineItem(noted);
      if (line && line.getRecord().guid === rec.guid && parentOf(line) === null && line.getTaskStatus() !== null) return true;
      mains.delete(rec.guid);
      return false;
    }
    __name(notMain, "notMain");
    const { mirror, addViews } = createFields(sdk, { collection, linesNoting, notMain });
    let blanks = /* @__PURE__ */ new Map();
    async function spareFor(pair, name) {
      for (const r of blanks.get(name) ?? []) if (await inCollection(pair, r.guid, true) && await isSpare(r)) return r;
      return void 0;
    }
    __name(spareFor, "spareFor");
    const tailOf = /* @__PURE__ */ __name((rec, lines) => ({ rec, last: new Map(lines.map((l) => [parentOf(l), l])), scoped: taskRole(claimOf(lines)) }), "tailOf");
    const members = /* @__PURE__ */ new Map();
    async function inCollection(pair, recGuid, fresh2 = false) {
      if (!fresh2 && members.get(pair.collectionGuid)?.has(recGuid)) return true;
      const m = new Set((await (await collection(pair)).getAllRecords()).map((r) => r.guid));
      members.set(pair.collectionGuid, m);
      return m.has(recGuid);
    }
    __name(inCollection, "inCollection");
    const outside = /* @__PURE__ */ __name(async (pair, recGuid, fresh2 = false) => logs.has(recGuid) || !!pair && !await inCollection(pair, recGuid, fresh2), "outside");
    const logTails = /* @__PURE__ */ new Map();
    const logRole = /* @__PURE__ */ __name((kind) => kind === "tombstone" ? "tombstones" : "conflicts", "logRole");
    async function logHolder(pair, kind) {
      const role = logRole(kind);
      return { role, holder: await claimed(pair, role) };
    }
    __name(logHolder, "logHolder");
    async function logLines(pair, kind) {
      const { role, holder } = await logHolder(pair, kind);
      if (!holder) return [];
      const others = (known.get(pair.id)?.[role] ?? []).filter((g) => g !== holder.rec.guid);
      return [holder.lines, ...await Promise.all(others.map(async (g) => await data.getRecord(g)?.getLineItems(false) ?? []))];
    }
    __name(logLines, "logLines");
    async function dropEntries(lines, ids, op) {
      logTails.clear();
      const byGuid = new Map(lines.map((l) => [l.guid, l]));
      const kids = groupBy(lines, (l) => l.parent_guid);
      for (const id of ids) {
        const line = byGuid.get(id);
        if (!line) continue;
        const seen = /* @__PURE__ */ new Set([id]);
        const below = /* @__PURE__ */ __name((g) => (kids.get(g) ?? []).flatMap((l) => {
          if (seen.has(l.guid)) throw storeError(op, `parent cycle at line ${l.guid}`);
          seen.add(l.guid);
          return [...below(l.guid), l];
        }), "below");
        for (const l of [...below(id), line]) ok(op, [await l.delete()]);
      }
    }
    __name(dropEntries, "dropEntries");
    async function rescanPair(pair) {
      workspace = null;
      tails.clear();
      mains.clear();
      members.clear();
      logTails.clear();
      return scanPair(pair);
    }
    __name(rescanPair, "rescanPair");
    async function linesOf(all) {
      const out = [];
      blanks = groupBy(all.filter((s) => s.inPair && !s.claim && s.lines.every(isBlankLine)).map((s) => s.rec), (r) => r.getName());
      for (const s of all) {
        if (!inScope(s)) continue;
        const parents = parentSet(s.lines);
        const byGuid = new Map(s.lines.map((l) => [l.guid, l]));
        const kids = groupBy(s.lines, (l) => l.parent_guid);
        const main = mainOf(s.lines);
        if (main) mains.set(s.rec.guid, main.guid);
        const filesOf = groupBy(s.lines.filter((l) => l.type === "file"), (l) => taskAncestor(l, byGuid));
        for (const l of s.lines) {
          if (l.getTaskStatus() === null) continue;
          const files = await Promise.all((filesOf.get(l.guid) ?? []).map(fileOf));
          const meta = readMeta(l.props?.[META_KEY]);
          const { task, reserved } = readLine(sdk, l, (kids.get(l.guid) ?? []).filter((k) => isNote(k, parents)), meta?.base ?? null);
          let titled = untitled(task, meta, l.props?.[META_KEY]);
          if (titled && l === main) titled = combined(titled, l, s.rec, sdk.DateTime, meta?.base ?? null);
          if (titled) out.push({ guid: l.guid, recordGuid: s.rec.guid, parentGuid: taskAncestor(l, byGuid), task: titled, meta, reserved, ...restoresOf(l.props?.[META_KEY]), ...files.length ? { files } : {}, ...knownOn(l) });
        }
      }
      return out;
    }
    __name(linesOf, "linesOf");
    const store = (
      /** @satisfies {ThymerStore} */
      {
        async list(pair) {
          return linesOf(await rescanPair(pair));
        },
        /** The roles and the lines from one scan: a run reads the pair once (thymer-todo-6oa). */
        async read(pair) {
          let all = await rescanPair(pair);
          let roles = remember(pair, all);
          if (!roles.target.length) roles = remember(pair, all = await rescanPair(pair));
          return { roles, lines: await linesOf(all) };
        },
        async locate(pair, guid) {
          const line = await located(guid);
          if (!line) return "gone";
          const rec = line.getRecord();
          if (!await inCollection(pair, rec.guid)) return "elsewhere";
          if (!taskRole(claimOf(await rec.getLineItems(false)))) return "elsewhere";
          return line.getTaskStatus() === null ? "gone" : "in-scope";
        },
        async create(pair, task, meta, parentGuid, recordGuid) {
          let parent = null;
          let tail;
          if (parentGuid) {
            parent = await fresh("create", parentGuid);
            if (parent.getTaskStatus() === null) throw storeError("create", `parent ${parentGuid} is no task line`);
            const rec2 = parent.getRecord();
            if (!await inCollection(pair, rec2.guid)) throw storeError("create", `parent ${parentGuid} is outside the pair's collection`);
            tail = tails.get(rec2.guid) ?? tailOf(rec2, await rec2.getLineItems(false));
            if (!tail.scoped) throw storeError("create", `parent ${parentGuid} is in a log record`);
          } else if (recordGuid && await inCollection(pair, recordGuid, true)) {
            const rec2 = data.getRecord(recordGuid);
            const lines = rec2 ? await rec2.getLineItems(false) : [];
            if (rec2 && !claimOf(lines)) tail = tailOf(rec2, lines);
          }
          const spare = tail ? void 0 : await spareFor(pair, task.title);
          const own = tail || spare ? null : newRecord("create", await collection(pair), task.title);
          const { rec, last } = tail ?? (tail = tailOf(
            /** @type {PluginRecord} */
            spare ?? own,
            []
          ));
          const under = parent ? parent.guid : null;
          let made;
          try {
            const line = await createLine(rec, parent, last.get(under) ?? null, "task", taskSegments(task, sdk.DateTime), meta ? { [META_KEY]: JSON.stringify(meta) } : null);
            ok("create", [line]);
            made = /** @type {PluginLineItem} */
            line;
            if (task.done) ok("create", [await made.setTaskStatus("done")]);
          } catch (e) {
            own?.trash();
            throw e;
          }
          if (own) members.get(pair.collectionGuid)?.add(rec.guid);
          tails.set(rec.guid, tail);
          last.set(under, made);
          let prev = null;
          for (const text of noteTexts(task.description)) {
            prev = await createLine(rec, made, prev, "text", noteSegments(text), null);
            ok("create", [prev]);
            last.set(
              made.guid,
              /** @type {PluginLineItem} */
              prev
            );
          }
          return made.guid;
        },
        /** @param {Pair} [pair] known: a line or a new parent outside the pair's collection is out of scope (bj6.111, bj6.200) */
        async update(guid, changed, expect, parentGuid, pair) {
          const hit = await data.getLineItem(guid);
          const first = hit ?? await rescan(data, guid);
          if (!first || first.getTaskStatus() === null) return "stale";
          const rec = first.getRecord();
          if (await outside(pair, rec.guid)) return "stale";
          let dest = null;
          if (parentGuid !== void 0) {
            const np = parentGuid === null ? null : await lineOf(data, parentGuid);
            if (parentGuid !== null && (!np || np.getTaskStatus() === null)) return "stale";
            const home = np ? np.getRecord() : rec;
            const room = await home.getLineItems(false);
            if (!taskRole(claimOf(room))) return "stale";
            if (np && pair && !await inCollection(pair, home.guid)) return "stale";
            dest = { np: np ?? rec, room };
          }
          const at = await lineNow(guid, hit, first, rec, changed.priority !== void 0 || changed.assignees !== void 0);
          if (!at || !sameTask(at.now, normalize(expect), false)) return "stale";
          const { main, up, below, notes, read, now } = at;
          let { line } = at;
          const move = dest && parentGuid !== up ? { np: dest.np, after: lastChild(
            dest.room,
            /** @type {string | null} */
            parentGuid,
            guid
          ) } : null;
          let segments = (
            /** @type {Seg[]} */
            line.segments
          );
          if (changed.title !== void 0) segments = setTitle(segments, changed.title);
          if (changed.start !== void 0 || changed.due !== void 0) segments = setDates(segments, changed.start !== void 0 ? changed.start : now.start, changed.due !== void 0 ? changed.due : now.due, sdk.DateTime);
          if (changed.labels !== void 0) segments = setLabels(segments, changed.labels);
          if (move || changed.description !== void 0) {
            tails.clear();
            mains.clear();
          }
          const jobs = [];
          const link = readMeta(line.props?.[META_KEY]);
          if (link?.v === 1 && startOnly(link) && (changed.start !== void 0 || changed.due !== void 0)) {
            const stored = line.props?.[META_KEY];
            ok("update", [await line.setMetaProperty(META_KEY, JSON.stringify({ ...json(stored), moving: link.moving ?? (read.start === null ? read.due : null) ?? "" }))]);
            const again = await lineOf(data, guid);
            if (!again || !same(again.segments, line.segments) || again.getTaskStatus() !== line.getTaskStatus()) {
              if (again) ok("update", [await again.setMetaProperty(META_KEY, stored)]);
              return "stale";
            }
            line = again;
          }
          if (!same(segments, line.segments)) jobs.push(line.setSegments(
            /** @type {any} */
            segments
          ));
          const status = line.getTaskStatus();
          const finished = status === "done" || status === "canceled";
          if (changed.done === true && !finished) jobs.push(line.setTaskStatus("done"));
          if (changed.done === false && finished) jobs.push(line.setTaskStatus("none"));
          if (main && changed.priority !== void 0 && "priority" in readFields(rec, sdk.DateTime)) writeField(rec, "priority", String(changed.priority), sdk.DateTime);
          if (main && changed.assignees !== void 0 && "assignees" in readFields(rec, sdk.DateTime)) writeField(rec, "assignees", changed.assignees, sdk.DateTime);
          let more = [];
          if (changed.description !== void 0) {
            const texts = noteTexts(changed.description);
            notes.forEach((n, i) => {
              if (i >= texts.length) jobs.push(below.some((l) => l.parent_guid === n.guid) ? n.setSegments([]) : n.delete());
              else if (plain(n) !== texts[i]) jobs.push(n.setSegments(
                /** @type {any} */
                noteSegments(
                  /** @type {string} */
                  texts[i]
                )
              ));
            });
            more = texts.slice(notes.length);
          }
          ok("update", await Promise.all(jobs));
          let prev = notes.at(-1) ?? null;
          for (const text of more) {
            prev = await createLine(rec, line, prev, "text", noteSegments(text), null);
            ok("update", [prev]);
          }
          if (move) {
            ok("update", [await line.move(move.np, move.after)]);
            const stays = rec.getName() !== now.title || await trashIfEmpty(rec);
            if (stays && lineToken(rec)?.text() === guid) await mirror(rec, { anew: true });
          }
          return "done";
        },
        async setMeta(guid, meta) {
          const line = await fresh("setMeta", guid);
          const was = readMeta(line.props?.[META_KEY])?.base.title ?? json(line.props?.[NAMED_KEY]);
          const title = meta?.base.title;
          if (meta && title === void 0 && was) ok("setMeta", [await line.setMetaProperty(NAMED_KEY, JSON.stringify(was))]);
          const rec = line.getRecord();
          if (was && title && title !== was && rec.getName() === was && !await notMain(rec, guid) && mainOf(await linesNoting(rec))?.guid === guid) {
            try {
              rec.prop("title")?.set(title);
            } catch {
            }
          }
          const old = readMeta(line.props?.[META_KEY]);
          if (meta && old?.v === 1 && startOnly(old)) {
            const shown2 = untitled(readLine(sdk, line, []).task, old)?.start;
            if (old.moving === void 0 && shown2 !== meta.base.start && startOnly(meta)) meta = { ...meta, v: 1 };
            else await undate(
              sdk,
              "setMeta",
              line,
              /** @type {string | null} */
              meta.base.start
            );
          }
          if (!meta) return unlink(sdk, "setMeta", line);
          const read = readLine(sdk, line, []).task;
          const before = untitled({ ...read, title: "x" }, old, line.props?.[META_KEY]);
          const aside = {
            ...meta.base.start === void 0 && read.start === null && typeof before?.start === "string" ? { start: before.start } : {},
            ...meta.base.priority === void 0 && before?.priority !== void 0 ? { priority: before.priority } : {}
          };
          const stored = JSON.stringify({ ...meta, ...aside });
          if (parentOf(line) === null) await mirror(rec, { guid, meta });
          ok("setMeta", [await line.setMetaProperty(META_KEY, stored)]);
        },
        /** @param {Pair} pair a line outside the pair's collection or in a log record is not written (bj6.280) */
        async park(guid, kind, pair) {
          const home = (await fresh("park", guid)).getRecord().guid;
          if (await outside(pair, home)) return "stale";
          const line = await fresh("park", guid);
          if (line.getRecord().guid !== home) return "stale";
          const segments = (
            /** @type {Seg[]} */
            line.segments
          );
          const next = kind === null ? without(segments, (s) => s.type === "hashtag" && reservedKind(tagName(s)) !== null) : segments.some((s) => s.type === "hashtag" && tagName(s) === `vikunja-${kind}`) ? segments : withTag(segments, `vikunja-${kind}`);
          if (!same(next, segments)) ok("park", [await line.setSegments(
            /** @type {any} */
            next
          )]);
          if (kind !== null) await unlink(sdk, "park", line);
          return "done";
        },
        /** @param {Pair} pair a line moved out of the pair's collection or into a log record is not deleted (bj6.241)
         * @param {Task} expect the line as listed: one edited since is not deleted (thymer-todo-n19) */
        async remove(guid, pair, expect) {
          tails.clear();
          mains.clear();
          const line = await fresh("remove", guid);
          const rec = line.getRecord();
          if (pair && !await inCollection(pair, rec.guid, true)) return "stale";
          const lines = await rec.getLineItems(false);
          if (pair && !taskRole(claimOf(lines))) return "stale";
          const parents = parentSet(lines);
          const kids = lines.filter((l) => l.parent_guid === guid);
          const title = titleOf(line);
          const above = parentOf(line);
          const up = above ? await fresh("remove", above) : rec;
          if (expect) {
            const at = await lineNow(guid, await data.getLineItem(guid), line, rec, true);
            if (!at || !sameTask(at.now, normalize(expect), false)) return "stale";
          }
          const own = /* @__PURE__ */ __name((k) => isNote(k, parents) || k.type === "file" && !parents.has(k.guid), "own");
          let after = line;
          for (const k of kids) {
            if (own(k)) continue;
            after = await k.move(up, after);
            ok("remove", [after]);
          }
          const gone = kids.filter(own);
          ok("remove", await Promise.all(lines.filter((l) => gone.some((k) => k.guid === l.parent_guid)).map((l) => l.delete())));
          ok("remove", await Promise.all(gone.map((k) => k.delete())));
          if ((await rec.getLineItems(false)).some((l) => l.parent_guid === guid)) throw storeError("remove", `line ${guid} still has children`);
          const wasMain = mainOf(lines)?.guid === guid;
          ok("remove", [await line.delete()]);
          const stays = rec.getName() !== title || await trashIfEmpty(rec);
          if (wasMain && stays) await mirror(rec, { anew: true });
          return "done";
        },
        async lease(pair) {
          const target = await claimed(pair, "target");
          const l = json(target?.claim?.line.props?.[LEASE_KEY]);
          return l && typeof l.instance === "string" && typeof l.until === "number" ? { instance: l.instance, until: l.until, server: serverOn(target?.claim) } : null;
        },
        async setLease(pair, lease) {
          workspace = null;
          members.clear();
          const target = await claimed(pair, "target");
          if (!target?.claim) throw storeError("setLease", "target record missing");
          ok("setLease", [await target.claim.line.setMetaProperty(LEASE_KEY, lease ? JSON.stringify(lease) : null)]);
        },
        async log(pair, kind, entry) {
          const key = `${pair.id}
${logRole(kind)}`;
          const e = (
            /** @type {any} */
            entry
          );
          const text = kind === "tombstone" ? `Deleted in ${e.side}: ${e.survivor.title} (${e.reason})` : kind === "conflict" ? `Conflict on ${e.field} of ${e.guid}` : `Kept ${e.field} of ${e.guid}: Thymer ${shown(e.local)}, Vikunja ${shown(e.remote)}`;
          const add = /* @__PURE__ */ __name((t) => createLine(t.rec, null, t.last, "text", [tx(text)], { [ENTRY_KEY]: JSON.stringify({ kind, entry }) }), "add");
          let tail = logTails.get(key);
          let line = tail ? await add(tail).catch(() => null) : null;
          if (!line || !tail) {
            const { role, holder } = await logHolder(pair, kind);
            if (!holder) throw storeError("log", `no ${role} record`);
            tail = { rec: holder.rec, last: lastChild(holder.lines, null) };
            line = await add(tail);
          }
          const rec = tail.rec;
          ok("log", [line]);
          const made = (
            /** @type {PluginLineItem} */
            line
          );
          logTails.set(key, { rec, last: made });
          if (kind === "conflict") {
            const local = await createLine(rec, made, null, "text", [tx(`Thymer: ${shown(e.local)}`)], { [CHOICE_KEY]: "local" });
            ok("log", [local]);
            ok("log", [await createLine(rec, made, local, "text", [tx(`Vikunja: ${shown(e.remote)}`)], { [CHOICE_KEY]: "remote" })]);
            const task = await lineOf(data, e.guid);
            if (task && parentOf(task) === null && await inCollection(pair, task.getRecord().guid)) await mirror(task.getRecord(), { guid: e.guid });
          }
          return made.guid;
        },
        async readLog(pair, kind) {
          return (await logLines(pair, kind)).flatMap((lines) => logRows(lines, kind));
        },
        async pick(pair, kind, id, side) {
          const line = (await logLines(pair, kind)).flat().find((l) => l.guid === id && json(l.props?.[ENTRY_KEY])?.kind === kind);
          if (!line) throw storeError("pick", "the entry is gone");
          ok("pick", [await line.setMetaProperty(PICK_KEY, JSON.stringify(side ?? true))]);
        },
        async dropLog(pair, kind, ids) {
          for (const lines of await logLines(pair, kind)) await dropEntries(lines, [...ids, ...twins(lines).filter(([, copy]) => ids.includes(copy.guid)).map(([old]) => old.guid)], "dropLog");
        },
        async server(pair) {
          return serverOn((await claimed(pair, "target"))?.claim);
        },
        async setServer(pair, url) {
          const target = await claimed(pair, "target");
          if (!target?.claim) throw storeError("setServer", "target record missing");
          ok("setServer", [await target.claim.line.setMetaProperty(SERVER_KEY, url === null ? null : JSON.stringify(url))]);
        },
        /**
         * Forget every link of the pair (bj6.196: the new address is another server). No task line goes; a tombstone keeps
         * its row with Vikunja id 0, so a restore makes a new task. The stored server is FORGETTING first and FORGOTTEN
         * last: an interruption at any point leaves a marker, and every automatic run stays halted (bj6.267).
         */
        async forgetLinks(pair) {
          tails.clear();
          mains.clear();
          const all = await scanPair(pair);
          const line = claims(all, pair, "target")[0]?.claim?.line;
          const stamp2 = /* @__PURE__ */ __name(async (v) => {
            if (line) ok("forgetLinks", [await line.setMetaProperty(SERVER_KEY, JSON.stringify(v))]);
          }, "stamp");
          await stamp2(FORGETTING);
          for (const s of all.filter(inScope)) {
            for (const l of s.lines) {
              for (const key of [ATTACHMENT_KEY, KNOWN_KEY]) if (l.props?.[key] !== void 0) ok("forgetLinks", [await l.setMetaProperty(key, null)]);
              if (l.props?.[META_KEY] !== void 0 && !restoresOf(l.props[META_KEY]).restores) await unlink(sdk, "forgetLinks", l);
            }
          }
          for (const s of claims(all, pair, "tombstones")) {
            for (const l of s.lines) {
              const e = entryOf(l);
              if (e?.kind === "tombstone" && e.entry?.vikunjaId !== 0) ok("forgetLinks", [await l.setMetaProperty(ENTRY_KEY, JSON.stringify({ ...e, entry: { ...e.entry, vikunjaId: 0 } }))]);
            }
          }
          for (const s of claims(all, pair, "conflicts")) await dropEntries(s.lines, s.lines.filter((l) => entryOf(l)?.kind === "conflict").map((l) => l.guid), "forgetLinks");
          await stamp2(FORGOTTEN);
        },
        async roles(pair) {
          return remember(pair, await scanPair(pair));
        },
        async ensureRecords(pair, opts = {}) {
          const have = rolesOf(await scanPair(pair), pair);
          for (const role of ROLES) {
            if (have[role].length || role === "target" && !opts.activate) continue;
            const rec = newRecord("ensureRecords", await dataCollection(data, "ensureRecords"), `Vikunja sync: ${role === "target" ? "state" : role}`);
            ok("ensureRecords", [await createLine(rec, null, null, "text", [tx(`Vikunja sync (${role}): reserved line, do not edit`)], { [ROLE_KEY]: claimJson(role, pair, role === "target") })]);
          }
          if (opts.activate) await addViews("ensureRecords", pair);
          return remember(pair, await scanPair(pair));
        },
        migrate: migrate({ sdk, tails, mains, logTails, members, collection, dataCollection, scanPair, inCollection, newRecord, isSpare, trashIfEmpty, dropEntries, titleOf, addViews, mirror }),
        async files(pair, taskGuid) {
          const task = await lineOf(data, taskGuid);
          if (!task || task.getTaskStatus() === null || await outside(pair, task.getRecord().guid)) return null;
          const lines = await task.getRecord().getLineItems(false);
          const byGuid = new Map(lines.map((l) => [l.guid, l]));
          return { files: await Promise.all(lines.filter((l) => l.type === "file" && taskAncestor(l, byGuid) === taskGuid).map(fileOf)), ...knownOn(task) };
        },
        async readFile(guid) {
          const blob = await (await fresh("readFile", guid)).getBlob();
          const bytes = blob ? await blob.download() : null;
          return blob && bytes ? { name: blob.fileName, mime: blob.contentType, data: bytes, blob: blob.guid } : null;
        },
        async addFile(pair, taskGuid, file, held) {
          const blob = await data.uploadBlob(new File([file.data], file.name, { type: file.mime }));
          if (!blob) throw storeError("addFile", `"${file.name}" was not uploaded`);
          if (held && !await held()) return "stale";
          const task = await lineOf(data, taskGuid);
          if (!task || task.getTaskStatus() === null) return "stale";
          const rec = task.getRecord();
          if (await outside(pair, rec.guid)) return "stale";
          const lines = await rec.getLineItems(false);
          const parents = parentSet(lines);
          const kids = lines.filter((l) => l.parent_guid === taskGuid);
          const sub = kids.findIndex((l) => l.getTaskStatus() !== null);
          const after = kids.slice(0, sub < 0 ? kids.length : sub).filter((l) => l.type === "file" || isNote(l, parents)).at(-1) ?? null;
          tails.clear();
          mains.clear();
          const line = await createLine(rec, task, after, "file", [], null);
          ok("addFile", [line]);
          const made = (
            /** @type {PluginLineItem} */
            line
          );
          try {
            ok("addFile", [await made.setBlob(blob)]);
            ok("addFile", [await made.setMetaProperty(ATTACHMENT_KEY, JSON.stringify({ id: file.id, blob: blob.guid }))]);
          } catch (e) {
            await made.delete();
            throw e;
          }
          return "done";
        },
        async stampFile(pair, guid, id, blob) {
          const line = await lineOf(data, guid);
          if (!line || line.type !== "file" || await outside(pair, line.getRecord().guid)) return "stale";
          if ((await line.getBlob())?.guid !== blob) return "stale";
          ok("stampFile", [await line.setMetaProperty(ATTACHMENT_KEY, JSON.stringify({ id, blob }))]);
          return "done";
        },
        async removeFile(pair, guid, id, taskGuid) {
          const line = await lineOf(data, guid);
          if (!line) return "done";
          const rec = line.getRecord();
          if (line.type !== "file" || stampOf(line)?.id !== id || stampOf(line)?.blob !== (await line.getBlob())?.guid || await outside(pair, rec.guid, true)) return "stale";
          const lines = await rec.getLineItems(false);
          const byGuid = new Map(lines.map((l) => [l.guid, l]));
          const now = byGuid.get(guid);
          if (!now || lines.some((l) => l.parent_guid === guid) || taskAncestor(now, byGuid) !== taskGuid) return "stale";
          tails.clear();
          mains.clear();
          ok("removeFile", [await line.delete()]);
          return "done";
        },
        async setKnown(taskGuid, known2) {
          const line = await lineOf(data, taskGuid);
          if (line) ok("setKnown", [await line.setMetaProperty(KNOWN_KEY, JSON.stringify(known2))]);
        },
        async clearRebuild(pair) {
          const target = await claimed(pair, "target");
          if (!target?.claim) throw storeError("clearRebuild", "target record missing");
          if (target.claim.rebuild) ok("clearRebuild", [await target.claim.line.setMetaProperty(ROLE_KEY, claimJson("target", pair, false))]);
        },
        /** The title of each named line, one line read each, as `list` reads it; a line not found is left out. */
        async titles(guids) {
          const out = /* @__PURE__ */ new Map();
          for (const guid of new Set(guids)) {
            const line = await data.getLineItem(guid);
            const title = line ? titleOf(line) : null;
            if (title !== null) out.set(guid, title);
          }
          return out;
        }
      }
    );
    return (
      /** @type {ThymerStore} */
      Object.fromEntries(Object.entries(store).map(([op, fn]) => [op, guarded(
        op,
        /** @type {any} */
        fn
      )]))
    );
  }
  __name(createTaskStore, "createTaskStore");

  // src/settings.js
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    Object.assign(el, props);
    el.append(...kids);
    return el;
  }
  __name(h, "h");
  async function renderSettings(plugin, panel) {
    const root = panel.getElement();
    if (!root) return;
    plugin.drawn.add(root);
    panel.setTitle("Vikunja Sync");
    const cols = (await withTimeout(plugin.data.getAllCollections(), "getAllCollections")).filter((c) => !isDataCollection(c));
    const draft = JSON.parse(JSON.stringify(plugin.cfg));
    const auth = readAuth();
    const field2 = /* @__PURE__ */ __name((label, input2) => h("label", { style: "display:block;margin:8px 0" }, `${label} `, input2), "field");
    const input = /* @__PURE__ */ __name((props, on) => {
      const el = (
        /** @type {HTMLInputElement} */
        h("input", props)
      );
      el.oninput = () => on(el.value);
      return el;
    }, "input");
    const select = /* @__PURE__ */ __name((options, value, on, label) => {
      const el = (
        /** @type {HTMLSelectElement} */
        h("select", { ariaLabel: label }, ...options.map(([v, t]) => h("option", { value: v, textContent: t, selected: v === value })))
      );
      el.onchange = () => on(el.value);
      return el;
    }, "select");
    const token = (
      /** @type {HTMLInputElement} */
      h("input", { type: "password", autocomplete: "off", placeholder: auth ? "stored on this device; type to replace" : "API token" })
    );
    const differs = auth && !sameAddress(auth.baseUrl, plugin.cfg.baseUrl) ? h("p", { textContent: ADDRESS_DIFFERS }) : null;
    let projects = [];
    const clear = h("button", { textContent: "Clear token", hidden: !auth, onclick: /* @__PURE__ */ __name(() => void plugin.guard(async () => {
      clearAuth();
      clear.hidden = true;
      if (differs) differs.hidden = true;
      token.placeholder = "API token";
      plugin.setStatus(NO_TOKEN);
    }), "onclick") });
    const once = /* @__PURE__ */ __name((key, label, fn) => {
      const button = (
        /** @type {HTMLButtonElement} */
        h("button", { textContent: label, onclick: /* @__PURE__ */ __name(() => void plugin.guard(() => fn(button)), "onclick") })
      );
      const running = plugin.busy.get(key);
      if (running) {
        button.disabled = true;
        running.push(button);
      }
      return button;
    }, "once");
    const rows = h("div");
    const draw = /* @__PURE__ */ __name(() => {
      rows.replaceChildren(...draft.pairs.map((p) => h(
        "div",
        { style: "margin:6px 0;padding:6px;border:1px solid #8884" },
        select([...cols.some((c) => c.getGuid() === p.collectionGuid) ? [] : [
          /** @type {[string, string]} */
          [p.collectionGuid, p.collectionGuid ? "Missing collection" : "Choose a collection"]
        ], ...cols.map((c) => (
          /** @type {[string, string]} */
          [c.getGuid(), c.getName()]
        ))], p.collectionGuid, (v) => p.collectionGuid = v, "Collection"),
        // The stored value stays the numeric ID; the names only help to pick it.
        projects.length ? select([...projects.some((x) => x.id === p.projectId) ? [] : [
          /** @type {[string, string]} */
          [String(p.projectId), p.projectId ? `Project ${p.projectId}` : "Choose a project"]
        ], ...projects.map((x) => (
          /** @type {[string, string]} */
          [String(x.id), x.title]
        ))], String(p.projectId), (v) => p.projectId = Number(v), "Vikunja project") : input({ type: "number", value: String(p.projectId), placeholder: "Vikunja project ID", ariaLabel: "Vikunja project" }, (v) => p.projectId = Number(v)),
        select([["flag", "flag deletions"], ["delete", "delete"]], p.deleteMode, (v) => p.deleteMode = /** @type {Pair["deleteMode"]} */
        v, "Delete mode"),
        select([["none", "no preferred side"], ["thymer", "prefer Thymer"], ["vikunja", "prefer Vikunja"]], p.prefer, (v) => p.prefer = /** @type {Pair["prefer"]} */
        v, "Preferred side"),
        h("span", { textContent: p.active ? " active " : " inactive " }),
        // An active pair gets the button too: its target record may be gone (bj6.94). No scan on open; a healthy pair answers with a toast.
        once("activate", p.active ? "Re-activate" : "Activate", async (button) => {
          const saved = plugin.cfg.pairs.find((x) => x.id === p.id);
          if (!saved || !same(saved, p)) return plugin.show("Save the settings first, then activate the pair.");
          await plugin.activate(p.id, button);
        }),
        h("button", { textContent: "Remove", onclick: /* @__PURE__ */ __name(() => {
          draft.pairs = draft.pairs.filter((x) => x !== p);
          draw();
        }, "onclick") })
      )));
    }, "draw");
    draw();
    const logs = h("div");
    const drawLogs = /* @__PURE__ */ __name(async () => {
      logs.replaceChildren(...await Promise.all(plugin.cfg.pairs.map((p) => logSection(plugin, p, cols.find((c) => c.getGuid() === p.collectionGuid)?.getName() ?? p.collectionGuid, once, drawLogs))));
    }, "drawLogs");
    root.replaceChildren(
      h("h3", { textContent: "Vikunja Sync" }),
      ...differs ? [differs] : [],
      field2("Server address", input({ type: "text", value: draft.baseUrl, placeholder: "https://vikunja.example" }, (v) => draft.baseUrl = v)),
      field2("API token", token),
      clear,
      field2("Incremental run every (minutes, 1-60)", input({ type: "number", value: String(draft.intervalMinutes) }, (v) => draft.intervalMinutes = Number(v))),
      field2("Full run every (minutes, 15-1440)", input({ type: "number", value: String(draft.fullMinutes) }, (v) => draft.fullMinutes = Number(v))),
      rows,
      h("button", { textContent: "Add pair", onclick: /* @__PURE__ */ __name(() => {
        draft.pairs.push({ id: globalThis.crypto.randomUUID(), collectionGuid: cols.find((c) => !draft.pairs.some((p) => p.collectionGuid === c.getGuid()))?.getGuid() ?? "", projectId: 0, deleteMode: "flag", prefer: "none", active: false });
        draw();
      }, "onclick") }),
      once("save", "Save", (button) => plugin.alone("save", async () => {
        if (await plugin.saveSettings(draft, token.value)) token.value = "";
      }, button)),
      h("button", { textContent: "Test connection", onclick: /* @__PURE__ */ __name(() => void plugin.guard(() => plugin.testConnection()), "onclick") }),
      logs
    );
    await drawLogs();
    projects = await plugin.loadProjects();
    if (!plugin.unloaded && root.isConnected) draw();
  }
  __name(renderSettings, "renderSettings");
  async function logSection(plugin, pair, name, once, redraw) {
    const box = h("div", { style: "margin:12px 0" }, h("h4", { textContent: name }));
    try {
      const conflicts = (await plugin.store.readLog(pair, "conflict")).filter((r) => r.picked !== "local" && r.picked !== "remote" && !r.incomplete);
      const deleted = byAge((await plugin.store.readLog(pair, "tombstone")).filter((r) => r.picked !== true)).reverse();
      const history = byAge(await plugin.store.readLog(pair, "history")).reverse();
      const titles = await plugin.store.titles([...conflicts, ...history].map((r) => r.entry.guid));
      const both = /* @__PURE__ */ __name((r) => `${titles.get(r.entry.guid) ?? r.entry.guid}, ${r.entry.field}: Thymer ${shown(r.entry.local)}, Vikunja ${shown(r.entry.remote)}`, "both");
      const pick = /* @__PURE__ */ __name((label, kind, id, side) => once(`pick:${id}`, label, (button) => plugin.alone(`pick:${id}`, async () => {
        try {
          await plugin.store.pick(pair, kind, id, side);
          await plugin.syncNow(pair);
        } finally {
          await redraw();
        }
      }, button)), "pick");
      const section = /* @__PURE__ */ __name((title, rows) => box.append(h("h5", { textContent: title }), ...rows.length ? rows : [h("p", { textContent: "None" })]), "section");
      section("Conflicts", conflicts.map((r) => h(
        "div",
        {},
        h("span", { textContent: `${both(r)} ` }),
        pick("Keep Thymer", "conflict", r.id, "local"),
        pick("Keep Vikunja", "conflict", r.id, "remote")
      )));
      section("Deleted tasks", deleted.map((r) => h(
        "div",
        {},
        h("span", { textContent: `${r.entry.survivor.title}, deleted in ${r.entry.side === "thymer" ? "Thymer" : "Vikunja"} (${r.entry.reason}) ` }),
        pick("Restore", "tombstone", r.id, void 0)
      )));
      section("History", history.map((r) => h("div", {}, h("span", { textContent: both(r) }))));
    } catch (e) {
      box.append(h("p", { textContent: redactText(describe(e)) }));
    }
    return box;
  }
  __name(logSection, "logSection");

  // src/vikunja.js
  var MIN_GAP_MS = 334;
  var PAGE = 50;
  var ZERO_DATE = "0001-01-01T00:00:00Z";
  var RESERVED_LABEL = new Map(RESERVED_KINDS.map((k) => [`thymer-${k}`, k]));
  var MARKER_LABEL = /^thymer-sync:(.+)$/i;
  var FOREIGN = new RegExp(`^vikunja-(${RESERVED_KINDS.join("|")})$`, "i");
  var isLabel = /* @__PURE__ */ __name((title) => HASHTAG.test(title) && !RESERVED_LABEL.has(title.toLowerCase()) && !FOREIGN.test(title), "isLabel");
  var COMMENT = /<!--\s*thymer-sync:([^\s<]+?)\s*-->/;
  var TOKEN_TAIL = /(?:^|<p>\s*|<br\s*\/?>\s*)\[thymer:([^\]\s[]+)\](?:\s*<br\s*\/?>)?(?:\s*<\/p>)?(?:\s*(?:<p>\s*<\/p>|<br\s*\/?>))*\s*$/;
  var FIX = {
    auth: "The server rejected the token. Create a new API token in Vikunja (Settings, API tokens) with these permissions, and enter it again. projects: read all. tasks: read all, read one, create, update, delete. labels: read all, create. tasks_labels: update bulk. tasks_relations: create, delete. tasks_attachments: read one, create, delete.",
    rate: "The server asked the plugin to slow down. Wait a minute, then try again.",
    server: "The server answered with an error. Check the Vikunja server log, then try again.",
    missing: "A required endpoint was not found. Check that the address is the Vikunja root (the part before /api/v1) and that Vikunja is up to date."
  };
  var version = /* @__PURE__ */ __name((s) => /(\d+)\.(\d+)\.(\d+)/.exec(s)?.slice(1).map(Number) ?? null, "version");
  function insecure(message, origin) {
    return { class: "insecure", message, origin, fix: "Use an https:// address. Plain http:// is accepted only for localhost, 127.x.x.x and [::1]." };
  }
  __name(insecure, "insecure");
  function normalizeBaseUrl(baseUrl, origin = "") {
    let u;
    try {
      u = new URL(baseUrl);
    } catch {
      throw insecure("the server address is not a valid URL", origin);
    }
    if (!isSafeUrl(u)) throw insecure("the server address must use https (plain http only to loopback)", origin);
    return addressForm(u.href);
  }
  __name(normalizeBaseUrl, "normalizeBaseUrl");
  var dateOut = /* @__PURE__ */ __name((d) => d === null ? ZERO_DATE : DATE_ONLY.test(d) ? `${d}T12:00:00Z` : d, "dateOut");
  var ENTITY = new Map(`quot:22 amp:26 apos:27 lt:3c gt:3e nbsp:a0 iexcl:a1 cent:a2 pound:a3 curren:a4 yen:a5 brvbar:a6 sect:a7 uml:a8 copy:a9 ordf:aa laquo:ab not:ac shy:ad 
reg:ae macr:af deg:b0 plusmn:b1 sup2:b2 sup3:b3 acute:b4 micro:b5 para:b6 middot:b7 cedil:b8 sup1:b9 ordm:ba raquo:bb frac14:bc frac12:bd frac34:be 
iquest:bf Agrave:c0 Aacute:c1 Acirc:c2 Atilde:c3 Auml:c4 Aring:c5 AElig:c6 Ccedil:c7 Egrave:c8 Eacute:c9 Ecirc:ca Euml:cb Igrave:cc Iacute:cd Icirc:ce 
Iuml:cf ETH:d0 Ntilde:d1 Ograve:d2 Oacute:d3 Ocirc:d4 Otilde:d5 Ouml:d6 times:d7 Oslash:d8 Ugrave:d9 Uacute:da Ucirc:db Uuml:dc Yacute:dd THORN:de 
szlig:df agrave:e0 aacute:e1 acirc:e2 atilde:e3 auml:e4 aring:e5 aelig:e6 ccedil:e7 egrave:e8 eacute:e9 ecirc:ea euml:eb igrave:ec iacute:ed icirc:ee 
iuml:ef eth:f0 ntilde:f1 ograve:f2 oacute:f3 ocirc:f4 otilde:f5 ouml:f6 divide:f7 oslash:f8 ugrave:f9 uacute:fa ucirc:fb uuml:fc yacute:fd thorn:fe 
yuml:ff OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 fnof:192 circ:2c6 tilde:2dc Alpha:391 Beta:392 Gamma:393 Delta:394 Epsilon:395 Zeta:396 
Eta:397 Theta:398 Iota:399 Kappa:39a Lambda:39b Mu:39c Nu:39d Xi:39e Omicron:39f Pi:3a0 Rho:3a1 Sigma:3a3 Tau:3a4 Upsilon:3a5 Phi:3a6 Chi:3a7 Psi:3a8 
Omega:3a9 alpha:3b1 beta:3b2 gamma:3b3 delta:3b4 epsilon:3b5 zeta:3b6 eta:3b7 theta:3b8 iota:3b9 kappa:3ba lambda:3bb mu:3bc nu:3bd xi:3be omicron:3bf 
pi:3c0 rho:3c1 sigmaf:3c2 sigma:3c3 tau:3c4 upsilon:3c5 phi:3c6 chi:3c7 psi:3c8 omega:3c9 thetasym:3d1 upsih:3d2 piv:3d6 ensp:2002 emsp:2003 
thinsp:2009 zwnj:200c zwj:200d lrm:200e rlm:200f ndash:2013 mdash:2014 lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e dagger:2020 
Dagger:2021 bull:2022 hellip:2026 permil:2030 prime:2032 Prime:2033 lsaquo:2039 rsaquo:203a oline:203e frasl:2044 euro:20ac image:2111 weierp:2118 
real:211c trade:2122 alefsym:2135 larr:2190 uarr:2191 rarr:2192 darr:2193 harr:2194 crarr:21b5 lArr:21d0 uArr:21d1 rArr:21d2 dArr:21d3 hArr:21d4 
forall:2200 part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 radic:221a prop:221d 
infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c cong:2245 asymp:2248 ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 
sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:2329 rang:232a 
loz:25ca spades:2660 clubs:2663 hearts:2665 diams:2666`.split(/\s+/).map((e) => {
    const [name, hex] = (
      /** @type {[string, string]} */
      e.split(":")
    );
    return [name, String.fromCodePoint(parseInt(hex, 16))];
  }));
  var ANY_CASE = /^(amp|lt|gt|quot|apos|nbsp)$/i;
  var chr = /* @__PURE__ */ __name((n) => Number.isInteger(n) && n >= 0 && n <= 1114111 ? String.fromCodePoint(n) : "", "chr");
  var decode = /* @__PURE__ */ __name((s) => s.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (m, d, h2, n) => d ? chr(Number(d)) : h2 ? chr(parseInt(h2, 16)) : ENTITY.get(n) ?? (ANY_CASE.test(n) ? ENTITY.get(n.toLowerCase()) : void 0) ?? m), "decode");
  var UNMARKED = `[${String.fromCodePoint(8203)}thymer:`;
  var escapeHtml = /* @__PURE__ */ __name((s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\[thymer:/g, UNMARKED), "escapeHtml");
  function htmlToText(html) {
    if (!HAS_TAG.test(html)) return decode(html.replace(/\r\n?/g, "\n").trim());
    const { lines } = scan2(html);
    let a = 0;
    let b = lines.length;
    while (a < b && !lines[a]) a++;
    while (b > a && !lines[b - 1]) b--;
    return lines.slice(a, b).join("\n");
  }
  __name(htmlToText, "htmlToText");
  var HAS_TAG = /<(?:[!\/]|[a-z][a-z0-9:-]*(?=[\s>]|\/>))/i;
  var VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
  function scan2(html) {
    const lines = [];
    const owner = [];
    const blocks = [];
    const open = [];
    const opened = /* @__PURE__ */ new Map();
    let blk = -1;
    let inText = false;
    let cur = "";
    let bullet = false;
    let pre = false;
    let lead = false;
    let first = true;
    const push = /* @__PURE__ */ __name(() => {
      lines.push(cur.trimEnd());
      owner.push(blk);
      if (pre || cur.trim()) first = false;
      cur = "";
    }, "push");
    const flush = /* @__PURE__ */ __name(() => cur.trim() ? push() : void (cur = ""), "flush");
    const begin = /* @__PURE__ */ __name((start) => {
      blk = blocks.length;
      blocks.push({ start, end: html.length });
    }, "begin");
    for (const m of html.matchAll(/<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9:-]*)(?=[\s>]|\/>)[^<>]*>|[^<]+|</gi)) {
      const [tok, close, name] = m;
      const at = m.index;
      if (tok.startsWith("<!--")) {
        inText = false;
        continue;
      }
      if (!open.length && !name) {
        if (!inText && tok.trim()) {
          begin(at);
          inText = true;
        }
        if (inText) blocks[blk].end = at + tok.length;
      }
      if (!name) {
        if (bullet && !cur.trim()) {
          cur = "- ";
          bullet = false;
        }
        const text = lead ? tok.replace(/^\r?\n/, "") : tok;
        lead = false;
        if (pre && tok !== "<") text.split(/\r\n?|\n/).forEach((part, i) => (i && push(), cur += decode(part)));
        else if (tok === "<") cur += "<";
        else {
          const raw = tok.replace(/[\t\r\n]+/g, " ");
          cur += decode(first && !cur ? raw.trimStart() : raw);
        }
        continue;
      }
      const tag = name.toLowerCase();
      if (tag === "br") push();
      else if (tag === "p") (close ? push : flush)();
      else if (tag === "li") {
        flush();
        bullet = !close;
      } else if (/^(h[1-6]|div|blockquote|pre|ul|ol|table|tr|td|th)$/.test(tag)) flush();
      if (tag === "pre") lead = pre = !close;
      inText = false;
      if (close) {
        if (!opened.get(tag)) continue;
        const i = open.lastIndexOf(tag);
        for (let k = i; k < open.length; k++) opened.set(
          /** @type {string} */
          open[k],
          /** @type {number} */
          opened.get(
            /** @type {string} */
            open[k]
          ) - 1
        );
        open.length = i;
        if (!open.length) blocks[blk].end = at + tok.length;
        continue;
      }
      if (!open.length) begin(at);
      if (!VOID.test(tag) && !tok.endsWith("/>")) {
        open.push(tag);
        opened.set(tag, (opened.get(tag) ?? 0) + 1);
      } else if (!open.length) blocks[blk].end = at + tok.length;
    }
    flush();
    return { lines, owner, blocks };
  }
  __name(scan2, "scan");
  var textToHtml = /* @__PURE__ */ __name((text) => text === "" ? "" : paragraphs(text.replace(/\r\n?/g, "\n").split("\n")), "textToHtml");
  var paragraphs = /* @__PURE__ */ __name((lines) => lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""), "paragraphs");
  var PLAIN = /^(?:<p>(?:[^<]|<br\s*\/?>)*<\/p>|\s*)$/i;
  var allPlain = /* @__PURE__ */ __name((html) => scan2(html).blocks.every((k) => PLAIN.test(html.slice(k.start, k.end))), "allPlain");
  function splice(html, text, force) {
    if (!HAS_TAG.test(html)) return textToHtml(text);
    const { lines, owner, blocks } = scan2(html);
    const O = [];
    const o = [];
    lines.forEach((l, i) => storable(l).split("\n").forEach((s2) => (O.push(s2.trimEnd()), o.push(
      /** @type {number} */
      owner[i]
    ))));
    let k = 0;
    while (k < O.length && !O[k]?.trim()) k++;
    O.splice(0, k);
    o.splice(0, k);
    while (O.length && !O.at(-1)) O.pop(), o.pop();
    if (O.length) O[0] = /** @type {string} */
    O[0].trimStart();
    const N = text === "" ? [] : text.split("\n");
    let p = 0;
    while (p < O.length && p < N.length && O[p] === N[p]) p++;
    let s = 0;
    while (s < O.length - p && s < N.length - p && O[O.length - 1 - s] === N[N.length - 1 - s]) s++;
    const b = O.length - s;
    if (p === b && !(p > 0 && p < O.length && o[p - 1] === o[p])) {
      const at = p > 0 ? (
        /** @type {{ end: number }} */
        blocks[
          /** @type {number} */
          o[p - 1]
        ].end
      ) : O.length ? (
        /** @type {{ start: number }} */
        blocks[
          /** @type {number} */
          o[0]
        ].start
      ) : html.length;
      return html.slice(0, at) + paragraphs(N.slice(p, N.length - s)) + html.slice(at);
    }
    const first = (
      /** @type {number} */
      o[p]
    );
    const last = (
      /** @type {number} */
      o[p === b ? p : b - 1]
    );
    if (!force && blocks.slice(first, last + 1).some((k2) => !PLAIN.test(html.slice(k2.start, k2.end)))) return null;
    let a2 = p;
    while (a2 > 0 && /** @type {number} */
    o[a2 - 1] >= first) a2--;
    let b2 = b;
    while (b2 < O.length && /** @type {number} */
    o[b2] <= last) b2++;
    const { start } = (
      /** @type {{ start: number }} */
      blocks[first]
    );
    const { end } = (
      /** @type {{ end: number }} */
      blocks[last]
    );
    return html.slice(0, start) + paragraphs(N.slice(a2, N.length - (O.length - b2))) + html.slice(end);
  }
  __name(splice, "splice");
  var BR_TOKEN_END = /^<br[^>]*>\s*\[thymer:[^\]]*\](?:\s*<br\s*\/?>)?\s*<\/p>/i;
  var OLD_ESCAPE = /&#0*91;(?=thymer:)/gi;
  var withMarker = /* @__PURE__ */ __name((html, guid) => html.replace(OLD_ESCAPE, UNMARKED).replace(COMMENT, "").replace(TOKEN_TAIL, (m) => BR_TOKEN_END.test(m) ? "</p>" : "") + (guid ? `<p>[thymer:${guid}]</p>` : ""), "withMarker");
  var pairParents = /* @__PURE__ */ __name((t) => (t.related_tasks?.parenttask ?? []).filter((p) => p.project_id === void 0 || p.project_id === t.project_id).map((p) => p.id), "pairParents");
  var names = /* @__PURE__ */ __name((users) => (users ?? []).map((u) => u.name || u.username || "").filter(Boolean).sort().join(", "), "names");
  function toRemote(t) {
    const labels = [];
    const reserved = [];
    let marker = null;
    for (
      const { title } of
      /** @type {Array<{ title: string }>} */
      t.labels ?? []
    ) {
      const kind = RESERVED_LABEL.get(title.toLowerCase());
      const m = MARKER_LABEL.exec(title);
      if (m) marker = m[1] ?? null;
      else if (kind) reserved.push(kind);
      else if (isLabel(title)) labels.push(title);
    }
    let html = String(t.description ?? "");
    const comment = COMMENT.exec(html);
    html = html.replace(COMMENT, "");
    const token = TOKEN_TAIL.exec(html);
    if (token) html = html.slice(0, token.index);
    const parents = pairParents(t);
    return {
      // a task row carries its attachments: one without the key says nothing about them
      ..."attachments" in t ? { attachments: (t.attachments ?? []).map((a) => ({ id: a.id, name: a.file?.name ?? "", mime: a.file?.mime ?? "", size: a.file?.size ?? 0 })) } : {},
      // one with no file record is still there
      id: t.id,
      projectId: t.project_id,
      updated: String(t.updated),
      task: normalize({ title: t.title, done: t.done, due: t.due_date, start: t.start_date, labels, description: htmlToText(html), parent: parents.length ? Math.min(...parents) : null, priority: t.priority, assignees: "assignees" in t ? names(t.assignees) : void 0 }),
      markerGuid: comment?.[1] ?? token?.[1] ?? marker,
      reserved
    };
  }
  __name(toRemote, "toRemote");
  async function capped(res) {
    if (!res.body) return new ArrayBuffer(0);
    const reader = res.body.getReader();
    const parts = [];
    let size = Number(res.headers.get("content-length")) || 0;
    if (size <= MAX_FILE_BYTES) {
      size = 0;
      for (let r = await reader.read(); !r.done && size <= MAX_FILE_BYTES; r = await reader.read()) {
        size += r.value.byteLength;
        parts.push(r.value);
      }
    }
    if (size <= MAX_FILE_BYTES) {
      const out = new Uint8Array(size);
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.byteLength;
      }
      return out.buffer;
    }
    await reader.cancel();
    return null;
  }
  __name(capped, "capped");
  function createRemote({ baseUrl, token, fetch: doFetch, origin = "", sleep = timer, now = Date.now, random = Math.random, timeoutMs = TIMEOUT_MS, transferTimeoutMs = TRANSFER_TIMEOUT_MS, pace = {} }) {
    const base = normalizeBaseUrl(baseUrl, origin);
    const api = `${base}/api/v1`;
    const baseOrigin = new URL(base).origin;
    const fail = /* @__PURE__ */ __name((cls, status, message) => ({ class: cls, ...status === void 0 ? {} : { status }, message: redact(message, token) }), "fail");
    const wrong = /* @__PURE__ */ __name((what, kind) => fail("server", void 0, `${what}: the answer is not a ${kind}`), "wrong");
    const hasId = /* @__PURE__ */ __name((b) => b !== null && typeof b === "object" && !Array.isArray(b) && typeof b.id === "number", "hasId");
    const isNamed = /* @__PURE__ */ __name((b) => hasId(b) && typeof b.title === "string", "isNamed");
    const absentOrAll = /* @__PURE__ */ __name((v, ok2) => v === void 0 || v === null || Array.isArray(v) && v.every(ok2), "absentOrAll");
    const isRow = /* @__PURE__ */ __name((b) => isNamed(b) && absentOrAll(b.labels, isNamed) && absentOrAll(b.related_tasks?.parenttask, hasId) && absentOrAll(b.attachments, hasId), "isRow");
    const arr = /* @__PURE__ */ __name((r, what) => {
      if (r.body === null) return [];
      if (Array.isArray(r.body) && r.body.every(isRow)) return r.body;
      throw wrong(what, "list");
    }, "arr");
    const row = /* @__PURE__ */ __name((r, what, kind) => {
      if (isRow(r.body)) return r.body;
      throw wrong(what, kind);
    }, "row");
    let tail = Promise.resolve();
    let labelIndex = null;
    let hook = null;
    async function once(method, path, { query, body, form, binary = false, auth = true }) {
      const limit = form || binary ? transferTimeoutMs : timeoutMs;
      const at = Math.max(now(), (pace.at ?? -Infinity) + MIN_GAP_MS);
      pace.at = at;
      if (at > now()) await sleep(at - now());
      pace.at = Math.max(pace.at, now());
      const what = `${method} ${path}`;
      const headers = { accept: "application/json" };
      if (auth) headers.authorization = `Bearer ${token}`;
      if (body !== void 0) headers["content-type"] = "application/json";
      let res;
      let text = "";
      let bytes = null;
      try {
        res = await doFetch(api + path + (query ? `?${new URLSearchParams(query)}` : ""), {
          method,
          headers,
          body: form ?? (body === void 0 ? void 0 : JSON.stringify(body)),
          redirect: "error",
          signal: AbortSignal.timeout(limit)
        });
        if (binary && res.ok) bytes = await capped(res);
        else text = await res.text();
      } catch (e) {
        if (e instanceof TypeError) return { ok: false, err: fail("network", void 0, `${what}: ${e.message}`) };
        const name = (
          /** @type {any} */
          e?.name
        );
        return { ok: false, err: fail("server", void 0, name === "TimeoutError" || name === "AbortError" ? `${what}: timeout after ${limit} ms` : `${what}: request failed`) };
      }
      if (res.redirected || res.url && new URL(res.url).origin !== baseOrigin) return { ok: false, err: fail("network", void 0, `${what}: the answer came from another origin`) };
      if (binary && res.ok) return { ok: true, body: bytes, headers: res.headers };
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        if (res.ok) return { ok: false, err: fail("server", res.status, `${what}: the answer is not JSON`) };
      }
      if (res.ok) return { ok: true, body: data, headers: res.headers };
      const s = res.status;
      const cls = s === 403 && method !== "GET" ? "forbidden" : s === 401 || s === 403 ? "auth" : s === 404 ? "missing" : s === 429 ? "rate" : method !== "GET" && [400, 412, 413, 422].includes(s) ? "invalid" : "server";
      const detail = typeof data?.message === "string" ? `: ${data.message.slice(0, 200)}` : "";
      const after = res.headers.get("retry-after");
      const ms = after === null ? NaN : /^\d+$/.test(after.trim()) ? Number(after) * 1e3 : Date.parse(after) - now();
      return { ok: false, err: fail(cls, s, `${what}: HTTP ${s}${detail}`), wait: Number.isFinite(ms) ? Math.min(Math.max(ms, 0), RETRY_AFTER_CAP_MS) : void 0 };
    }
    __name(once, "once");
    function request(method, path, o = {}) {
      const run2 = tail.then(async () => {
        for (let n = 0; ; n++) {
          if (hook) await hook();
          const r = await once(method, path, o);
          if (r.ok) {
            if (hook) await hook();
            return r;
          }
          const e = r.err;
          if (method === "DELETE" && e.class === "missing") return { ok: (
            /** @type {const} */
            true
          ), body: null, headers: new Headers() };
          const retryable = o.rateOnly ? e.class === "rate" : e.class === "rate" || e.class === "server" && (e.status === void 0 || e.status >= 500);
          const ceiling = RETRY_MAX_MS[n];
          if (!retryable || ceiling === void 0) throw e;
          await sleep(r.wait ?? random() * ceiling);
        }
      });
      tail = run2.then(() => {
      }, () => {
      });
      return run2;
    }
    __name(request, "request");
    function more(r, page, count) {
      const total = Number(r.headers.get("x-pagination-total-pages"));
      return Number.isFinite(total) && total > 0 ? page < total : count > 0;
    }
    __name(more, "more");
    const promised = /* @__PURE__ */ __name((r, page) => page < Number(r.headers.get("x-pagination-total-pages")), "promised");
    async function paged(path, query, add) {
      const seen = /* @__PURE__ */ new Set();
      for (let page = 1; ; page++) {
        const r = await request("GET", path, { query: [...query, ["page", String(page)]] });
        const rows = arr(r, `GET ${path}`);
        const before = seen.size;
        for (const row2 of rows) if (!seen.has(row2.id)) {
          seen.add(row2.id);
          add(row2);
        }
        if (seen.size === before && promised(r, Math.max(1, page - 1))) throw fail("server", void 0, `GET ${path}: page ${page} adds nothing and more are promised, the listing is incomplete`);
        if (seen.size === before || !more(r, page, rows.length)) return page;
      }
    }
    __name(paged, "paged");
    const getRaw = /* @__PURE__ */ __name(async (id) => {
      try {
        return row(await request("GET", `/tasks/${id}`), `GET /tasks/${id}`, "task");
      } catch (e) {
        if (isTyped(e) && /** @type {RemoteError} */
        e.status === 403) return null;
        throw e;
      }
    }, "getRaw");
    async function labels() {
      if (labelIndex) return labelIndex;
      const index = /* @__PURE__ */ new Map();
      await paged("/labels", [["s", ""]], (l) => void (index.has(l.title.toLowerCase()) || index.set(l.title.toLowerCase(), l)));
      return labelIndex = index;
    }
    __name(labels, "labels");
    async function labelId(title) {
      const index = await labels();
      let l = index.get(title.toLowerCase());
      if (!l) {
        l = row(await request("PUT", "/labels", { body: { title }, rateOnly: true }), "PUT /labels", "label");
        index.set(title.toLowerCase(), l);
      }
      return l.id;
    }
    __name(labelId, "labelId");
    const setLabels2 = /* @__PURE__ */ __name((id, ids) => request("POST", `/tasks/${id}/labels/bulk`, { body: { labels: ids.map((x) => ({ id: x })) } }), "setLabels");
    const addParent = /* @__PURE__ */ __name(async (id, parent) => {
      try {
        await request("PUT", `/tasks/${id}/relations`, { body: { other_task_id: parent, relation_kind: "parenttask" }, rateOnly: true });
      } catch (e) {
        if (!isTyped(e) || /** @type {RemoteError} */
        e.class !== "missing" || !await getRaw(id)) throw e;
        throw { .../** @type {RemoteError} */
        e, class: (
          /** @type {const} */
          "invalid"
        ) };
      }
    }, "addParent");
    const outside = /* @__PURE__ */ __name((raw, projectId) => projectId !== void 0 && raw.project_id !== projectId, "outside");
    const landed = /* @__PURE__ */ __name((e, written) => Object.keys(written).length && isTyped(e) ? { .../** @type {RemoteError} */
    e, written } : e, "landed");
    const remote = {
      /** Open projects the token can read, by title, for the settings picker. Vikunja adds pseudo projects with a negative id. */
      async projects() {
        const out = [];
        await paged("/projects", [], (p) => void (p.id > 0 && !p.is_archived && out.push({ id: p.id, title: p.title })));
        return out.sort((a, b) => a.title.localeCompare(b.title));
      },
      async check() {
        const out = /* @__PURE__ */ __name((result, fix) => (
          /** @type {any} */
          { result, origin, ...fix ? { fix } : {} }
        ), "out");
        try {
          const v = (await request("GET", "/info", { auth: false })).body?.version;
          await request("GET", "/projects");
          const have = typeof v === "string" ? version(v) : null;
          const tested = (
            /** @type {number[]} */
            version(TESTED_VERSION)
          );
          const at = have === null ? -1 : have.findIndex((n, i) => n !== tested[i]);
          const older = have !== null && at >= 0 && /** @type {number} */
          have[at] < /** @type {number} */
          tested[at];
          return { ...out("ok"), ...typeof v === "string" ? { version: v } : {}, ...older ? { warning: `Vikunja ${v} is older than ${TESTED_VERSION}, the newest version this plugin was tested with.` } : {} };
        } catch (e) {
          if (!isTyped(e)) throw e;
          const c = (
            /** @type {RemoteError} */
            e.class
          );
          const cls = c === "forbidden" ? "auth" : c === "invalid" ? "server" : c;
          const fix = cls === "network" ? `The server at ${base} could not be reached. Check the address and that the server is up, and allow the origin in Vikunja's CORS setting: set cors.enable to true and add VIKUNJA_CORS_ORIGINS=${origin} (cors.origins). Or, only when that setting is off, let the proxy in front of /api/ send Access-Control-Allow-Origin: ${origin}, Access-Control-Allow-Headers: Authorization, Content-Type, Accept, Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS and Access-Control-Expose-Headers: X-Pagination-Total-Pages, Retry-After, and answer OPTIONS with 204. Snippets for nginx and Caddy: the README, CORS.` : FIX[cls];
          return out(cls, fix);
        }
      },
      async list(projectId, o = {}) {
        const found = /* @__PURE__ */ new Map();
        let pages = 0;
        let needsFull = false;
        const project = `project = ${projectId}`;
        if (o.since === void 0) {
          pages = await paged("/tasks", [["filter", project], ["per_page", String(PAGE)], ["sort_by", "id"], ["order_by", "asc"]], (t) => void found.set(t.id, toRemote(t)));
        } else {
          let cur = null;
          let prev = 0;
          for (; ; ) {
            const filter = cur === null ? `${project} && updated >= '${o.since}'` : pace.noComposite !== base ? `${project} && (updated > '${cur.u}' || (updated = '${cur.u}' && id > ${cur.id}))` : `${project} && updated >= '${cur.u}'`;
            let r;
            try {
              r = await request("GET", "/tasks", { query: [["filter", filter], ["sort_by", "updated"], ["sort_by", "id"], ["order_by", "asc"], ["order_by", "asc"], ["per_page", String(PAGE)]] });
            } catch (e) {
              if (cur !== null && pace.noComposite !== base && isTyped(e) && /** @type {RemoteError} */
              e.status === 400) {
                pace.noComposite = base;
                continue;
              }
              throw e;
            }
            pages++;
            const rows = arr(r, "GET /tasks");
            if (rows.every((t) => found.has(t.id))) {
              needsFull = promised(r, 1) || rows.length > 1 && rows.length >= prev;
              break;
            }
            prev = rows.length;
            for (const t of rows) found.set(t.id, toRemote(t));
            if (!more(r, 1, rows.length)) break;
            const last = (
              /** @type {any} */
              rows[rows.length - 1]
            );
            cur = { u: String(last.updated), id: last.id };
          }
        }
        const tasks = [...found.values()];
        let maxUpdated = (
          /** @type {string | null} */
          null
        );
        for (const t of tasks) if (maxUpdated === null || Date.parse(t.updated) > Date.parse(maxUpdated)) maxUpdated = t.updated;
        return { tasks, maxUpdated, onePage: pages === 1, needsFull };
      },
      async get(id) {
        const raw = await getRaw(id);
        return raw ? toRemote(raw) : { id, projectId: 0, updated: "", task: normalize({}), markerGuid: null, reserved: [] };
      },
      async create(projectId, t, markerGuid) {
        const description = textToHtml(t.description) + (markerGuid ? `<p>[thymer:${markerGuid}]</p>` : "");
        const body = { title: t.title, description, done: t.done, due_date: dateOut(t.due), start_date: dateOut(t.start), ...t.priority === void 0 ? {} : { priority: t.priority } };
        const id = row(await request("PUT", `/projects/${projectId}/tasks`, { body, rateOnly: true }), `PUT /projects/${projectId}/tasks`, "task").id;
        const written = {};
        try {
          if (t.labels.length) {
            const ids = [];
            for (const l of t.labels) ids.push(await labelId(l));
            await setLabels2(id, ids);
            written.labels = t.labels;
          }
          if (t.parent !== null) await addParent(id, t.parent);
        } catch (e) {
          throw isTyped(e) ? { .../** @type {RemoteError} */
          landed(e, written), created: id } : e;
        }
        return id;
      },
      async update(id, changed, expect, markerGuid, projectId, force = false) {
        const raw = await getRaw(id);
        if (!raw || outside(raw, projectId)) return "stale";
        const cur = toRemote(raw);
        if (Object.keys(changed).length === 0 ? cur.reserved.some((k) => k !== "unmatched") : !sameTask(comparable(cur.task, expect), expect)) return "stale";
        const body = { ...raw };
        const sent = [];
        const put2 = /* @__PURE__ */ __name((key, value, field2) => void (body[key] = value, field2 && sent.push(field2)), "put");
        if (changed.title !== void 0 && changed.title !== cur.task.title) put2("title", changed.title, "title");
        if (changed.done !== void 0 && changed.done !== cur.task.done) put2("done", changed.done, "done");
        if (changed.due !== void 0 && changed.due !== cur.task.due) put2("due_date", dateOut(changed.due), "due");
        if (changed.start !== void 0 && changed.start !== cur.task.start) put2("start_date", dateOut(changed.start), "start");
        if (changed.priority !== void 0 && changed.priority !== cur.task.priority) put2("priority", changed.priority, "priority");
        const rawLabels = (
          /** @type {Array<{ id: number, title: string }>} */
          raw.labels ?? []
        );
        const dropMarkerLabel = markerGuid !== void 0 && rawLabels.some((l) => MARKER_LABEL.test(l.title));
        const marker = markerGuid === void 0 ? cur.markerGuid : markerGuid;
        let html = null;
        const tail2 = marker ? `<p>[thymer:${marker}]</p>` : "";
        const describe2 = changed.description !== void 0 && changed.description !== cur.task.description;
        if (describe2) {
          const stored = withMarker(String(raw.description ?? ""), null);
          html = splice(
            stored,
            /** @type {string} */
            changed.description,
            force
          );
          if (html !== null && toRemote({ ...raw, description: html + tail2 }).task.description !== changed.description) html = force || allPlain(stored) ? textToHtml(
            /** @type {string} */
            changed.description
          ) : null;
        }
        if (html !== null) put2("description", html + tail2, "description");
        else if (marker !== cur.markerGuid || dropMarkerLabel) put2("description", withMarker(String(raw.description ?? ""), marker));
        const written = {};
        try {
          if (!same(body, raw)) {
            await request("POST", `/tasks/${id}`, { body });
            Object.assign(written, Object.fromEntries(sent.map((f) => [f, changed[
              /** @type {keyof Task} */
              f
            ]])));
          }
          const relabel = changed.labels !== void 0 && !same(changed.labels, cur.task.labels);
          if (relabel || dropMarkerLabel) {
            const keep = rawLabels.filter((l) => !(markerGuid !== void 0 && MARKER_LABEL.test(l.title)) && !(relabel && isLabel(l.title)));
            const ids = keep.map((l) => l.id);
            if (relabel) for (
              const l of
              /** @type {string[]} */
              changed.labels
            ) ids.push(await labelId(l));
            await setLabels2(id, ids);
            if (relabel) written.labels = changed.labels;
          }
          if (changed.parent !== void 0 && changed.parent !== cur.task.parent) {
            let left = pairParents(raw);
            for (const p of [...left]) if (p !== changed.parent) {
              await request("DELETE", `/tasks/${id}/relations/parenttask/${p}`);
              left = left.filter((x) => x !== p);
              written.parent = left.length ? Math.min(...left) : null;
            }
            if (changed.parent !== null && !left.includes(changed.parent)) {
              await addParent(id, changed.parent);
              written.parent = changed.parent;
            }
          }
        } catch (e) {
          throw landed(e, written);
        }
        return describe2 && html === null ? "refused" : "done";
      },
      async park(id, kind, projectId) {
        let raw;
        try {
          raw = await getRaw(id);
        } catch (e) {
          if (isTyped(e) && /** @type {RemoteError} */
          e.class === "missing") return "done";
          throw e;
        }
        if (!raw || outside(raw, projectId)) return "stale";
        const rawLabels = (
          /** @type {Array<{ id: number, title: string }>} */
          raw.labels ?? []
        );
        const name = kind === null ? null : `thymer-${kind}`;
        const keep = rawLabels.filter((l) => kind === null ? !RESERVED_LABEL.has(l.title.toLowerCase()) : !MARKER_LABEL.test(l.title));
        const ids = keep.map((l) => l.id);
        if (name !== null && !rawLabels.some((l) => l.title.toLowerCase() === name)) ids.push(await labelId(name));
        const relabel = !same(ids, rawLabels.map((l) => l.id));
        if (relabel) await setLabels2(id, ids);
        if (kind !== null) {
          const description = withMarker(String(raw.description ?? ""), null);
          try {
            if (description !== String(raw.description ?? "")) await request("POST", `/tasks/${id}`, { body: { ...raw, description } });
          } catch (e) {
            throw landed(e, relabel ? { reserved: [.../* @__PURE__ */ new Set([...toRemote(raw).reserved, kind])] } : {});
          }
        }
        return "done";
      },
      async remove(id, projectId, expect) {
        if (projectId !== void 0) {
          let raw;
          try {
            raw = await getRaw(id);
          } catch (e) {
            if (isTyped(e) && /** @type {RemoteError} */
            e.class === "missing") return "done";
            throw e;
          }
          if (!raw || outside(raw, projectId)) return "stale";
          if (expect && !sameTask(comparable(toRemote(raw).task, expect), expect)) return "stale";
        }
        await request("DELETE", `/tasks/${id}`);
        return "done";
      },
      async download(taskId, fileId, projectId) {
        if (projectId !== void 0) {
          const raw = await getRaw(taskId);
          if (!raw || outside(raw, projectId)) return "stale";
        }
        return (await request("GET", `/tasks/${taskId}/attachments/${fileId}`, { binary: true })).body;
      },
      async attach(taskId, file, projectId) {
        const raw = await getRaw(taskId);
        if (!raw || outside(raw, projectId)) return "stale";
        const form = new FormData();
        form.append("files", new Blob([file.data], { type: file.mime || "application/octet-stream" }), file.name);
        const made = (await request("PUT", `/tasks/${taskId}/attachments`, { form, rateOnly: true })).body?.success?.[0];
        return typeof made?.id === "number" ? made.id : null;
      },
      async detach(taskId, fileId, projectId) {
        const raw = await getRaw(taskId);
        if (!raw || outside(raw, projectId)) return "stale";
        await request("DELETE", `/tasks/${taskId}/attachments/${fileId}`);
        return "done";
      },
      onRequest(fn) {
        hook = fn;
      }
    };
    return remote;
  }
  __name(createRemote, "createRemote");

  // plugin.js
  var INSTANCE_KEY = `${PLUGIN_ID}.instance`;
  var PANEL_ID = "settings";
  var ASK_MS = 12e4;
  var LOAD_DELAY_MS = 3e3;
  var MIGRATE_RETRY_MS = 12e4;
  var BUSY = "Another window runs this pair";
  var LEASED = "Another window or device runs this pair";
  var HALTS = (
    /** @type {Record<string, string>} */
    {
      lease: "lease held by another device",
      breaker: "deletion breaker: run Sync now to confirm",
      inactive: "pair is inactive: run Activate pair",
      "target-missing": "target record missing: run Activate pair",
      "plan-changed": "the plan changed",
      incomplete: "activation not finished",
      server: "the server of the linked tasks is not confirmed: run Activate pair to decide",
      cancelled: "stopped: the plugin was unloaded"
    }
  );
  var DEFAULTS = { baseUrl: "", intervalMinutes: 5, fullMinutes: 60, pairs: [] };
  var lastFullKey = /* @__PURE__ */ __name((id) => `${PLUGIN_ID}.lastFull.${id}`, "lastFullKey");
  function instanceId() {
    try {
      let id = localStorage.getItem(INSTANCE_KEY);
      if (!id) {
        id = globalThis.crypto.randomUUID();
        localStorage.setItem(INSTANCE_KEY, id);
      }
      return id;
    } catch {
      return globalThis.crypto.randomUUID();
    }
  }
  __name(instanceId, "instanceId");
  function readLastFull(id) {
    try {
      const n = Number(localStorage.getItem(lastFullKey(id)));
      return n > 0 ? n : null;
    } catch {
      return null;
    }
  }
  __name(readLastFull, "readLastFull");
  function readConfig(conf) {
    const c = conf?.custom ?? {};
    return {
      baseUrl: typeof c.baseUrl === "string" ? c.baseUrl : DEFAULTS.baseUrl,
      intervalMinutes: c.intervalMinutes ?? DEFAULTS.intervalMinutes,
      fullMinutes: c.fullMinutes ?? DEFAULTS.fullMinutes,
      pairs: Array.isArray(c.pairs) ? c.pairs : DEFAULTS.pairs
    };
  }
  __name(readConfig, "readConfig");
  function planText(plan) {
    const n = /* @__PURE__ */ new Map();
    for (const w of plan) {
      const k = `${w.op} in ${w.side === "thymer" ? "Thymer" : "Vikunja"}`;
      n.set(k, (n.get(k) ?? 0) + 1);
    }
    return plan.length ? [...n].map(([k, v]) => `${v} ${k}`).join(", ") : "nothing to write";
  }
  __name(planText, "planText");
  function planLines(plan) {
    const lines = plan.slice(0, 20).map((w) => `${w.op}${w.why ? ` (${w.why})` : ""} in ${w.side === "thymer" ? "Thymer" : "Vikunja"}: ${w.title}`);
    if (plan.length > 20) lines.push(`and ${plan.length - 20} more`);
    return lines.join("\n");
  }
  __name(planLines, "planLines");
  function describeReport(r) {
    const e = r.errors[0];
    if (e) return `Sync failed (${e.class}): ${e.message}`;
    if (r.halted === "config") return `Configuration problem: ${r.reason ?? "invalid"}`;
    if (r.halted) return `${HALTS[r.halted] ?? `halted: ${r.halted}`}${r.reason ? ` (${r.reason})` : ""}`;
    const counts = Object.entries(r.counts ?? {}).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(", ");
    const warn = r.cycles ? ` (warning: ${r.cycles} in parent cycles synced without the parent link)` : "";
    return `${r.audit ? "Audit" : r.mode === "dry" ? "Dry run" : "Synced"} ${(/* @__PURE__ */ new Date()).toTimeString().slice(0, 5)}${counts ? `: ${counts}` : ""}${warn}`;
  }
  __name(describeReport, "describeReport");
  var Plugin = class extends AppPlugin {
    static {
      __name(this, "Plugin");
    }
    /** @type {Config} */
    cfg = readConfig(null);
    instance = "";
    store = (
      /** @type {ThymerStore} */
      /** @type {unknown} */
      null
    );
    /** @type {Map<string, PairState>} */
    pairs = /* @__PURE__ */ new Map();
    /** @type {Map<string, Cache>} */
    caches = /* @__PURE__ */ new Map();
    /** Runs of all pairs go one after another. @type {Promise<unknown>} */
    chain = Promise.resolve();
    /** @type {Array<() => void>} */
    cleanup = [];
    /** @type {PluginStatusBarItem | null} */
    bar = null;
    /** Set by onUnload: runs queued on the chain must not start in the old instance. */
    unloaded = false;
    /** Set when the first connection check ends: automatic runs wait for it, so a rejected token is sent once (bj6.212). */
    checked = false;
    /** The token the server rejected last; the project picker does not send it again, also with no pair to halt (thymer-todo-vep). @type {string | undefined} */
    rejected;
    /** One request pace for every remote of this instance (bj6.213). @type {{ at?: number, noComposite?: string }} */
    pace = {};
    /** The lease confirmation wait of the server question; undefined: the engine's timer. @type {((ms: number) => Promise<void>) | undefined} */
    sleep;
    /** The settings actions that run, each with every button drawn for it: a redraw draws them disabled (bj6.332). @type {Map<string, HTMLButtonElement[]>} */
    busy = /* @__PURE__ */ new Map();
    lastText = "not synced yet";
    /** Each failed pair's status text, by pair ID, until it syncs (thymer-todo-b2s). @type {Map<string, string>} */
    failed = /* @__PURE__ */ new Map();
    warning = "";
    onLoad() {
      this.cfg = readConfig(this.getConfiguration());
      this.instance = instanceId();
      this.store = createTaskStore({ data: this.data, DateTime });
      this.bar = this.ui.addStatusBarItem({ label: "Vikunja", icon: "refresh", tooltip: "Vikunja Sync", onClick: /* @__PURE__ */ __name(() => this.guard(() => this.openSettings()), "onClick") });
      this.ui.registerCustomPanelType(PANEL_ID, (panel) => void this.guard(() => this.renderSettings(panel)));
      const commands = [
        ["Vikunja Sync: Sync now", "refresh", () => this.eachPair((p) => this.syncNow(p))],
        ["Vikunja Sync: Dry run", "eye", () => this.eachPair((p) => this.dryRun(p))],
        ["Vikunja Sync: Activate pair", "player-play", () => this.activate()],
        ["Vikunja Sync: Audit", "list-check", () => this.eachPair((p) => this.audit(p))],
        ["Vikunja Sync: Test connection", "plug", () => this.testConnection()],
        ["Vikunja Sync: Open conflict log", "alert-triangle", () => this.openSettings()],
        ["Vikunja Sync: Restore deleted task", "restore", () => this.openSettings()],
        ["Vikunja Sync: Settings", "settings", () => this.openSettings()]
      ];
      for (const [label, icon, fn] of commands) {
        const cmd = this.ui.addCommandPaletteCommand({ label, icon, onSelected: /* @__PURE__ */ __name(() => void this.guard(fn), "onSelected") });
        this.cleanup.push(() => cmd.remove());
      }
      const onVisibility = /* @__PURE__ */ __name(() => this.all({ type: document.visibilityState === "visible" ? "visible" : "hidden" }), "onVisibility");
      const onFocus = /* @__PURE__ */ __name(() => this.all({ type: "focus" }), "onFocus");
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", onFocus);
      this.cleanup.push(() => document.removeEventListener("visibilitychange", onVisibility), () => window.removeEventListener("focus", onFocus));
      const tick = setInterval(() => this.all({ type: "tick" }), Math.max(1, Number(this.cfg.intervalMinutes) || DEFAULTS.intervalMinutes) * 6e4);
      const load = setTimeout(() => void this.guard(() => this.checkVersion()).then(() => {
        this.checked = true;
        this.redrawSettings();
        void this.migrate();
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
      if (!s) this.pairs.set(id, s = { running: null, pending: null, authHalt: false, woke: null });
      return s;
    }
    /** @param {ScheduleEvent} ev */
    all(ev) {
      if (ev.type === "token") this.rejected = void 0;
      for (const pair of this.cfg.pairs) {
        const d = this.dispatch(pair, ev);
        if (d.run && this.checked) this.autoRun(pair, d.run);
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
      if (d.woke !== void 0) s.woke = d.woke;
      if (d.halt !== void 0) s.authHalt = d.halt === "auth";
      if (d.persist?.lastFull !== void 0) {
        try {
          localStorage.setItem(lastFullKey(pair.id), String(d.persist.lastFull));
        } catch {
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
        let report = null;
        let sent;
        try {
          report = s.authHalt && !loud || this.unloaded ? null : await this.locked(pair, loud, async () => {
            const made = this.makeRemote();
            if ("error" in made) {
              await this.setStatus(made.error, { pair, bad: true });
              if (loud) this.show(made.error);
              return null;
            }
            sent = made.auth.token;
            return body({ store: this.store, remote: made.remote, cache: this.cacheOf(pair.id), instance: this.instance, now: Date.now, sleep: this.sleep, config: this.cfg, authBaseUrl: made.auth.baseUrl, cancelled: /* @__PURE__ */ __name(() => this.unloaded, "cancelled") });
          });
        } catch (e) {
          await this.setStatus(describe(e), { pair, bad: true });
          if (loud) this.show(describe(e));
        } finally {
          s.running = null;
        }
        if (report) {
          if (report.halted !== "lease" && report.halted !== "cancelled") await this.setStatus(describeReport(report), report.mode === "apply" ? { pair, bad: report.errors.length > 0 || report.halted !== void 0 && report.halted !== "inactive" } : void 0);
          for (const w of report.warnings ?? []) this.show(w);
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
      const own = report && (report.halted === "breaker" || report.mode === "dry" && !report.halted && !report.errors.length);
      if (report && !own && (report.counts || report.errors.length)) this.show(describeReport(report));
      return report;
    }
    /** One lock per pair (Q15: navigator.locks ran); without Web Locks the run goes ahead (runs of one window are already chained). A held lock sets the status; a command (`loud`) also shows a toast. @template T @param {Pair} pair @param {boolean} loud @param {() => Promise<T | null>} fn @returns {Promise<T | null>} */
    async locked(pair, loud, fn) {
      const busy = /* @__PURE__ */ __name((text) => {
        this.setStatus(text);
        if (loud) this.show(text);
        return null;
      }, "busy");
      if (globalThis.navigator?.locks) {
        const r = await navigator.locks.request(`${PLUGIN_ID}:${pair.id}`, { ifAvailable: true }, async (lock) => lock ? fn() : "held");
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
        return { remote: createRemote({ baseUrl: auth.baseUrl, token: auth.token, fetch: /* @__PURE__ */ __name((input, init) => globalThis.fetch(input, init), "fetch"), origin: globalThis.location?.origin ?? "", pace: this.pace }), auth };
      } catch (e) {
        const fix = e && typeof e === "object" && "fix" in e ? ` ${String(e.fix)}` : "";
        return { error: `${describe(e)}${fix}` };
      }
    }
    /** @param {string} id */
    cacheOf(id) {
      let c = this.caches.get(id);
      if (!c) this.caches.set(id, c = newCache());
      return c;
    }
    // ---- commands ------------------------------------------------------------------
    /** The pair of the open collection or record, else every pair. @returns {Promise<Pair[]>} */
    async pairsFor() {
      const panel = this.ui.getActivePanel();
      const guid = panel?.getActiveCollection()?.getGuid() ?? await recordCollection(this.data, this.cfg.pairs.map((p) => p.collectionGuid), panel?.getActiveRecord()?.guid);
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
        if (await this.ask("Deletion breaker", `${(r.breaker ?? []).length} deletions or parks stopped this run:
${planLines(r.breaker ?? [])}`, "Confirm")) await this.syncNow(pair, r.plan ?? []);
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
          return (
            /** @type {RunReport} */
            { kind: "full", mode: "dry", audit: true, errors: [] }
          );
        } catch (e) {
          if (!isTyped(e)) throw e;
          return (
            /** @type {RunReport} */
            { kind: "full", mode: "dry", errors: [e] }
          );
        }
      }, true);
    }
    /** @param {string} [pairId] The pair of the settings button; the command takes the first pair of the open collection that is inactive or has lost its target record (bj6.94). */
    async activate(pairId, ...buttons) {
      let pair;
      let roles;
      try {
        for (const p2 of pairId ? this.cfg.pairs.filter((x) => x.id === pairId) : await this.pairsFor()) {
          if (!p2.active) {
            pair = p2;
            break;
          }
          roles = await this.store.roles(p2);
          if (!roles.target.length || await this.linkedElsewhere(p2, this.cfg.baseUrl, this.cfg.baseUrl)) {
            pair = p2;
            break;
          }
        }
        if (pair && !pair.active) roles = await this.store.roles(pair);
      } catch (e) {
        this.setStatus(describe(e));
        return this.show(describe(e));
      }
      if (!pair || !roles) return this.cfg.pairs.length ? this.show("Every pair is already active.") : void 0;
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
        if (!await this.ask("Activate pair", "Create the sync records? Each new task from Vikunja gets its own note.", "Create")) return;
        await this.store.ensureRecords(pair, { activate: true });
      }
      const dry = /* @__PURE__ */ __name(() => this.runCommand(pair, (deps) => sync(pair, deps, { mode: "dry", kind: "full", allowInitialMatch: true, confirmBreaker: false }), true), "dry");
      let r = await dry();
      if (r?.halted === "server") {
        if (!await this.moveServer([pair], this.cfg.baseUrl)) return;
        r = await dry();
      }
      const needsConfirm = /* @__PURE__ */ __name((x) => !!x && !x.errors.length && (x.halted === "plan-changed" || x.mode === "dry" && !x.halted), "needsConfirm");
      while (r && needsConfirm(r)) {
        const plan = r.plan ?? [];
        if (!await this.ask("Activate pair", `${planText(plan)}. Nothing is written before you confirm.
${planLines(plan)}`, "Confirm")) return;
        r = await this.runCommand(pair, (deps) => sync(pair, deps, { mode: "apply", kind: "full", allowInitialMatch: true, confirmBreaker: false, confirmedPlan: plan }));
      }
      if (!r || r.errors.length || r.halted || pair.active) return;
      await this.saveConfig({ ...this.cfg, pairs: this.cfg.pairs.map((p) => p.id === pair.id ? { ...p, active: true } : p) });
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
      const panel = await withTimeout(this.ui.createPanel(), "createPanel") ?? this.ui.getActivePanel();
      if (!panel) return this.show("Thymer made no panel.");
      panel.navigateToCustomType(PANEL_ID);
    }
    /** Settings panels this instance drew. @type {WeakSet<Element>} */
    drawn = /* @__PURE__ */ new WeakSet();
    /** Thymer keeps an open settings panel over a plugin reload but does not call the panel callback again, so it stays blank or holds the old instance's dead buttons (bj6.340). */
    redrawSettings() {
      const own = `-${this.getGuid()}-${PANEL_ID}`;
      for (const panel of this.ui.getPanels()) {
        const root = panel.getElement();
        if (root && !this.drawn.has(root) && panel.getNavigation()?.subId?.endsWith(own)) void this.guard(() => this.renderSettings(panel));
      }
    }
    /** The screen itself is src/settings.js. @param {PluginPanel} panel */
    renderSettings(panel) {
      return renderSettings(this, panel);
    }
    /** Project names for the pair picker: one request per opened panel. Without a usable server the list is empty and the panel asks for the number. @returns {Promise<Array<{ id: number, title: string }>>} */
    async loadProjects() {
      if (this.unloaded) return [];
      const made = this.makeRemote();
      if ("error" in made || made.auth.token === this.rejected) return [];
      try {
        return await made.remote.projects();
      } catch (e) {
        if (isTyped(e) && e.class === "auth" && made.auth.token === readAuth()?.token) this.haltAuth();
        return [];
      }
    }
    /** @param {Config} draft @param {string} typedToken @returns {Promise<boolean>} false when nothing was saved */
    async saveSettings(draft, typedToken) {
      const next = { ...draft };
      const token = typedToken.trim();
      const auth = readAuth();
      try {
        next.baseUrl = normalizeBaseUrl(draft.baseUrl.trim());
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
      if (rebind && auth && !await this.ask("Server address", `Send the token to ${next.baseUrl}?`, "Confirm")) return false;
      if (next.baseUrl !== this.cfg.baseUrl) {
        const linked = [];
        for (const p of this.cfg.pairs) if (next.pairs.some((q) => q.id === p.id) && await this.linkedElsewhere(p, next.baseUrl, this.cfg.baseUrl)) linked.push(p);
        if (linked.length && !await this.moveServer(linked, next.baseUrl)) return false;
      }
      const before = localStorage.getItem(AUTH_KEY);
      if (token) localStorage.setItem(AUTH_KEY, JSON.stringify({ baseUrl: next.baseUrl, token }));
      if (!same(next, this.cfg)) {
        if (await this.saveConfig(next)) return true;
        if (before === null) localStorage.removeItem(AUTH_KEY);
        else localStorage.setItem(AUTH_KEY, before);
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
      const { roles, lines } = await this.store.read(pair);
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
      const todo = [];
      const forgot = /* @__PURE__ */ new Set();
      let asked = false;
      for (const p of pairs) {
        const stored = await this.store.server(p);
        if (stored === FORGOTTEN) continue;
        todo.push(p);
        asked ||= stored !== FORGETTING;
      }
      const yes = asked ? await this.ask("Server address", `Are the linked tasks on the Vikunja server at this address? Address: ${url}. Same server: the links stay. Another server: the links are forgotten and no task is deleted; syncing stops until Activate pair matches tasks by title and due date.`, "Same server", "Another server") : true;
      if (yes === null) return null;
      const held = [];
      const read = /* @__PURE__ */ new Map();
      try {
        try {
          for (const p of todo) {
            await this.serial(p, async () => {
              held.push(p);
              const mine = await takeLease(p, this.leaseDeps());
              if (mine) return void read.set(p.id, mine.server);
              held.pop();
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
            this.pairState(p.id).pending = null;
            const stored = read.get(p.id);
            if (stored === FORGOTTEN) continue;
            const forget = !yes || stored === FORGETTING;
            await this.leasedWrite(p, () => {
              if (!forget) return this.store.setServer(p, url);
              forgot.add(p.id);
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
        if (this.unloaded || !(await this.store.roles(p)).target.length) return;
        const deps = this.leaseDeps();
        let renewed = null;
        let asked = false;
        try {
          await this.store.migrate(p, async () => {
            if (renewed !== null && deps.now() - renewed < LEASE_RENEW_MS) return;
            const step = renewed === null ? takeLease : renewLease;
            asked = true;
            if (!await step(p, deps)) throw new Error(LEASED);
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
        const stop = /* @__PURE__ */ __name(() => clearTimeout(retry), "stop");
        const retry = setTimeout(() => {
          this.cleanup = this.cleanup.filter((f) => f !== stop);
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
      const me = (
        /** @type {PluginGlobalPluginAPI} */
        this.data.getPluginByGuid(this.getGuid())
      );
      if (await withTimeout(me.saveConfiguration({ ...me.getConfiguration(), custom: next }), "saveConfiguration") !== false) {
        for (const id of [...this.failed.keys()]) if (!next.pairs.some((p) => p.id === id && p.active)) this.failed.delete(id);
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
      const shown2 = this.cfg.pairs.map((p) => this.failed.get(p.id)).find((t) => t !== void 0) ?? this.lastText;
      const label = this.warning ? `${shown2} (${this.warning})` : shown2;
      this.bar?.setLabel(`Vikunja: ${label}`);
      this.bar?.setTooltip(label);
    }
    /** The token never reaches a message. @param {string} text */
    show(text) {
      this.ui.addToaster({ title: "Vikunja Sync", message: redactText(text), dismissible: true, autoDestroyTime: 1e4 });
    }
    /** @param {string} title @param {string} message @param {string} primaryLabel @param {string} [cancelLabel] @returns {Promise<boolean | null>} null: no answer in 120 s */
    ask(title, message, primaryLabel, cancelLabel = "Cancel") {
      if (this.unloaded) return Promise.resolve(null);
      return new Promise((resolve) => {
        let toaster;
        let ended = false;
        const unload = /* @__PURE__ */ __name(() => end(null), "unload");
        const end = /* @__PURE__ */ __name((v) => {
          if (ended) return;
          ended = true;
          clearTimeout(giveUp);
          this.cleanup = this.cleanup.filter((f) => f !== unload);
          toaster?.destroy();
          resolve(v);
        }, "end");
        const giveUp = setTimeout(() => end(null), ASK_MS);
        this.cleanup.push(unload);
        toaster = this.ui.addToaster({ title, message: redactText(message), dismissible: false, primaryLabel, cancelLabel, onPrimary: /* @__PURE__ */ __name(() => end(true), "onPrimary"), onCancel: /* @__PURE__ */ __name(() => end(false), "onCancel") });
      });
    }
    /** @param {() => Promise<unknown>} fn */
    async guard(fn) {
      if (this.unloaded) return;
      try {
        await fn();
      } catch (e) {
        this.show(describe(e));
      }
    }
  };
  return __toCommonJS(plugin_exports);
})();
