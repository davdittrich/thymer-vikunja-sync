// @ts-check
// Adapter tests of the Vikunja task remote (design file 13). The adapter runs
// against an injected fetch: a small in-memory Vikunja that models the behavior
// recorded in Milestone 0 (a title-only update resets omitted fields, 50 per page,
// `updated` with second precision and an offset, no `/tasks/all`, 404 on deleted).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ENTITY, MIN_GAP_MS, createRemote, htmlToText, normalizeBaseUrl, textToHtml } from "../src/vikunja.js";
import * as engine from "../src/engine.js";
import { RETRY_AFTER_CAP_MS, RETRY_MAX_MS, TIMEOUT_MS, newCache, normalize, sync } from "../src/engine.js";
import { remoteContract } from "./contract.js";
import { fakeStore, task, task as taskOf } from "./fakes.js";

/**
 * @typedef {import("../src/engine.js").Task} Task
 * @typedef {{ id: number, title: string }} Label
 * @typedef {{ method: string, path: string, search: URLSearchParams, headers: Headers, init: RequestInit, body: any, url: string }} Entry
 * @typedef {{ pageSize?: number, composite?: boolean, tick?: number, version?: string, noHeaders?: boolean,
 *   latency?: boolean, onRequest?: (e: Entry, n: number) => Response | undefined | Promise<Response | undefined> }} ServerOpts
 */

/** @type {typeof assert.strictEqual} */
const eq = assert.equal;
/** @type {typeof assert.deepStrictEqual} */
const deep = assert.deepEqual;
const TOKEN = "tk_SECRET_0123456789";
const BASE = "http://localhost:3456";
const ORIGIN = "https://app.thymer.example";
const ZERO = "0001-01-01T00:00:00Z";

/** @param {number} s epoch seconds @returns {string} second precision with a +02:00 offset, as the server writes it */
const fmt = (s) => new Date((s + 7200) * 1000).toISOString().replace(/\.\d+Z$/, "+02:00");

/** @param {unknown} body @param {number} [status] @param {Record<string, string>} [headers] */
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** An in-memory Vikunja, reached only through `fetch`. @param {ServerOpts} [o] */
function fakeServer(o = {}) {
  const pageSize = o.pageSize ?? 50;
  const composite = o.composite ?? true;
  const tick = o.tick ?? 1;
  let clock = 1_800_000_000;
  let nextId = 1;
  let nextLabel = 1;
  let nextFile = 1;
  /** @type {Map<number, Blob>} */ const blobs = new Map();
  let inflight = 0;
  let maxInflight = 0;
  /** @type {Map<number, any>} */ const tasks = new Map();
  /** @type {Map<number, Label>} */ const labels = new Map();
  /** @type {Entry[]} */ const log = [];

  const stamp = () => {
    const s = clock;
    clock += tick;
    return fmt(s);
  };
  /** @param {string} title */
  const label = (title) => {
    for (const l of labels.values()) if (l.title === title) return l;
    const l = { id: nextLabel++, title };
    labels.set(l.id, l);
    return l;
  };
  /** @param {any} t */ const bump = (t) => void (t.updated = stamp());
  const defaults = () => ({ title: "", description: "", done: false, due_date: ZERO, start_date: ZERO, priority: 0, hex_color: "", percent_done: 0 });
  /** @param {number} projectId @param {any} [over] */
  function blank(projectId, over = {}) {
    const { labels: ls, parent, ...rest } = over;
    const t = { id: nextId++, project_id: projectId, ...defaults(), labels: null, attachments: null, related_tasks: {}, updated: "", ...rest };
    if (ls?.length) t.labels = ls.map((/** @type {string} */ x) => label(x));
    if (parent) t.related_tasks = { parenttask: [{ id: parent, project_id: tasks.get(parent)?.project_id ?? projectId }] };
    bump(t);
    tasks.set(t.id, t);
    return t;
  }
  /** @param {string} u */ const ms = (u) => Date.parse(u) / 1000;

  /** @param {Entry} e */
  function listTasks(e) {
    const f = e.search.get("filter") ?? "";
    const m = /^project = (\d+)(?: && (.+))?$/.exec(f);
    if (!m) return json({ message: "invalid filter" }, 400);
    let rows = [...tasks.values()].filter((t) => t.project_id === Number(m[1]));
    const rest = m[2];
    if (rest) {
      const ge = /^updated >= '(.+)'$/.exec(rest);
      const co = /^\(updated > '(.+)' \|\| \(updated = '(.+)' && id > (\d+)\)\)$/.exec(rest);
      if (ge) rows = rows.filter((t) => ms(t.updated) >= ms(/** @type {string} */ (ge[1])));
      else if (co) {
        if (!composite) return json({ message: "invalid filter" }, 400);
        const u = ms(/** @type {string} */ (co[1]));
        rows = rows.filter((t) => ms(t.updated) > u || (ms(t.updated) === u && t.id > Number(co[3])));
      } else return json({ message: "invalid filter" }, 400);
    }
    const byUpdated = e.search.getAll("sort_by").includes("updated");
    rows.sort((a, b) => (byUpdated ? ms(a.updated) - ms(b.updated) : 0) || a.id - b.id);
    const per = Math.min(Number(e.search.get("per_page") ?? pageSize), pageSize);
    const page = Number(e.search.get("page") ?? 1);
    const total = Math.max(1, Math.ceil(rows.length / per));
    return json(rows.slice((page - 1) * per, page * per), 200, o.noHeaders ? {} : { "x-pagination-total-pages": String(total), "x-pagination-result-count": String(rows.length) });
  }

  /** @param {Entry} e */
  function route(e) {
    const { method, path, body } = e;
    /** @type {RegExpExecArray | null} */ let m;
    if (method === "GET" && path === "/info") return json({ version: o.version ?? "v2.8.0" });
    if (method === "GET" && path === "/projects") return json([{ id: 1, title: "P" }, { id: -2, title: "Upcoming" }, { id: 3, title: "Old", is_archived: true }, { id: 2, title: "A" }]);
    if (method === "GET" && path === "/tasks") return listTasks(e);
    if (method === "GET" && path === "/labels") {
      const all = [...labels.values()];
      const page = Number(e.search.get("page") ?? 1);
      return json(all.slice((page - 1) * pageSize, page * pageSize), 200, o.noHeaders ? {} : { "x-pagination-total-pages": String(Math.max(1, Math.ceil(all.length / pageSize))) });
    }
    if (method === "PUT" && path === "/labels") return json(label(body.title), 201);
    if ((m = /^\/projects\/(\d+)\/tasks$/.exec(path)) && method === "PUT") return json(blank(Number(m[1]), body), 201);
    if ((m = /^\/tasks\/(\d+)$/.exec(path))) {
      const t = tasks.get(Number(m[1]));
      if (!t) return json({ message: "The task does not exist." }, 404);
      if (method === "GET") return json(t);
      if (method === "DELETE") {
        tasks.delete(t.id);
        return json({ message: "ok" });
      }
      if (method === "POST") {
        Object.assign(t, defaults());
        for (const k of Object.keys(defaults())) if (k in body) t[k] = body[k];
        bump(t);
        return json(t);
      }
    }
    if ((m = /^\/tasks\/(\d+)\/attachments(?:\/(\d+))?$/.exec(path))) {
      const t = tasks.get(Number(m[1]));
      if (!t) return json({ message: "no" }, 404);
      const aid = Number(m[2]);
      const one = (t.attachments ?? []).find((/** @type {any} */ a) => a.id === aid);
      if (method === "PUT" && !m[2]) {
        const success = /** @type {FormData} */ (e.init.body).getAll("files").map((f) => {
          const file = /** @type {File} */ (f);
          const a = { id: nextFile++, task_id: t.id, file: { name: file.name, mime: file.type, size: file.size } };
          blobs.set(a.id, file);
          (t.attachments ??= []).push(a);
          return a;
        });
        return json({ success, errors: null });
      }
      if (!one) return json({ message: "no" }, 404);
      if (method === "GET") return new Response(blobs.get(aid));
      if (method === "DELETE") {
        t.attachments = t.attachments.filter((/** @type {any} */ a) => a !== one);
        return json({ message: "ok" });
      }
    }
    if ((m = /^\/tasks\/(\d+)\/labels\/bulk$/.exec(path)) && method === "POST") {
      const t = tasks.get(Number(m[1]));
      if (!t) return json({ message: "no" }, 404);
      t.labels = body.labels.map((/** @type {{ id: number }} */ x) => labels.get(x.id)).filter(Boolean);
      if (!t.labels.length) t.labels = null;
      bump(t);
      return json({ labels: t.labels ?? [] });
    }
    if ((m = /^\/tasks\/(\d+)\/relations$/.exec(path)) && method === "PUT") {
      const t = tasks.get(Number(m[1]));
      if (!t) return json({ message: "no" }, 404);
      (t.related_tasks[body.relation_kind] ??= []).push({ id: body.other_task_id, project_id: tasks.get(body.other_task_id)?.project_id });
      bump(t);
      return json({ ok: true }, 201);
    }
    if ((m = /^\/tasks\/(\d+)\/relations\/(\w+)\/(\d+)$/.exec(path)) && method === "DELETE") {
      const t = tasks.get(Number(m[1]));
      if (!t) return json({ message: "no" }, 404);
      const [kind, other] = [/** @type {string} */ (m[2]), Number(m[3])];
      const list = (t.related_tasks[kind] ?? []).filter((/** @type {{ id: number }} */ x) => x.id !== other);
      if (list.length) t.related_tasks[kind] = list;
      else delete t.related_tasks[kind];
      bump(t);
      return json({ ok: true });
    }
    return json({ message: "not found" }, path.startsWith("/tasks/all") ? 400 : 404);
  }

  /** @param {string | URL | Request} input @param {RequestInit} [init] */
  async function fetchImpl(input, init = {}) {
    const u = new URL(String(input));
    const entry = {
      method: init.method ?? "GET",
      path: u.pathname.replace(/^.*\/api\/v1/, ""),
      search: u.searchParams,
      headers: new Headers(init.headers),
      init,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      url: u.href,
    };
    log.push(entry);
    if (o.latency) {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 2));
      inflight--;
    }
    const custom = await o.onRequest?.(entry, log.length);
    return custom ?? route(entry);
  }

  return {
    fetch: fetchImpl,
    log,
    get maxInflight() { return maxInflight; },
    /** @param {number} projectId @param {any} [over] */ seed: (projectId, over = {}) => blank(projectId, over).id,
    /** @param {number} id @param {any} patch */ edit(id, patch) {
      const t = tasks.get(id);
      Object.assign(t, patch);
      bump(t);
    },
    /** @param {number} id */ raw: (id) => tasks.get(id),
    /** @param {number} id @param {number} projectId */ move(id, projectId) {
      const t = tasks.get(id);
      t.project_id = projectId;
      bump(t);
    },
    /** @param {string} method @param {RegExp} re */ calls: (method, re) => log.filter((e) => e.method === method && re.test(e.path)),
    /** @param {number} id */ labelTitles: (id) => (tasks.get(id)?.labels ?? []).map((/** @type {Label} */ l) => l.title).sort(),
    labelCount: () => labels.size,
  };
}

/** @param {ReturnType<typeof fakeServer>} server @param {{ baseUrl?: string, extra?: any, fetch?: typeof fetch }} [o] */
function make(server, o = {}) {
  const clock = { t: 0, sleeps: /** @type {number[]} */ ([]), at: /** @type {number[]} */ ([]) };
  const remote = createRemote({
    baseUrl: o.baseUrl ?? BASE,
    token: TOKEN,
    origin: ORIGIN,
    fetch: /** @type {typeof fetch} */ ((u, i) => {
      clock.at.push(clock.t);
      return (o.fetch ?? server.fetch)(u, i);
    }),
    sleep: async (/** @type {number} */ ms) => {
      clock.sleeps.push(ms);
      clock.t += ms;
    },
    now: () => clock.t,
    random: () => 1,
    ...o.extra,
  });
  return { remote, clock };
}

/** @param {number} n @param {number} projectId @param {ReturnType<typeof fakeServer>} s */
const seedMany = (n, projectId, s) => Array.from({ length: n }, (_, i) => s.seed(projectId, { title: `t${i}`, done: i % 5 === 0 }));

/** An `onRequest` hook that answers one path with a fixed status. */
const statusOn = (/** @type {string} */ path, /** @type {number} */ status, /** @type {Record<string, string>} */ headers = {}, /** @type {string} */ message = "x") => (/** @type {{ path: string }} */ e) =>
  e.path === path ? new Response(JSON.stringify({ message }), { status, headers }) : undefined;

// ---------------------------------------------------------------- G6

describe("Vikunja adapter: check", () => {
  it("G6: ok reads /info without the token, then the project list with it", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    const c = await remote.check();
    eq(c.result, "ok");
    eq(c.version, "v2.8.0");
    eq(c.warning, undefined);
    eq(c.origin, ORIGIN);
    deep(s.log.map((e) => e.path), ["/info", "/projects"]);
    eq(s.log[0]?.headers.get("authorization"), null);
    eq(s.log[1]?.headers.get("authorization"), `Bearer ${TOKEN}`);
  });

  it("G6: an older server adds a warning and still reports ok; a newer one adds none", async () => {
    const old = await make(fakeServer({ version: "v2.7.3" })).remote.check();
    eq(old.result, "ok");
    assert.match(old.warning ?? "", /v2\.7\.3/);
    eq((await make(fakeServer({ version: "v2.8.0" })).remote.check()).warning, undefined);
    eq((await make(fakeServer({ version: "v2.10.0" })).remote.check()).warning, undefined);
  });

  /** @type {Array<[string, number, string, number]>} */
  const cases = [
    ["401 is auth", 401, "auth", 1],
    ["403 is auth", 403, "auth", 1],
    ["404 on the project list is missing", 404, "missing", 1],
    ["429 is rate, after the retries", 429, "rate", 4],
    ["500 is server, after the retries", 500, "server", 4],
  ];
  for (const [name, status, result, requests] of cases) {
    it(`G6: ${name}, with a fix text`, async () => {
      const s = fakeServer({ onRequest: statusOn("/projects", status) });
      const c = await make(s).remote.check();
      eq(c.result, result);
      eq(c.origin, ORIGIN);
      assert.ok((c.fix ?? "").length > 10);
      eq(s.log.filter((e) => e.path === "/projects").length, requests);
    });
  }

  it("projects() lists real, open projects by title, for the settings picker (bj6.10)", async () => {
    const r = /** @type {any} */ (make(fakeServer()).remote);
    deep(await r.projects(), [{ id: 2, title: "A" }, { id: 1, title: "P" }]);
  });

  it("G6: the auth fix names every token permission group the sync uses (bj6.8)", async () => {
    const c = await make(fakeServer({ onRequest: statusOn("/projects", 401) })).remote.check();
    for (const group of ["projects", "tasks", "labels", "tasks_labels", "tasks_relations"]) assert.match(c.fix ?? "", new RegExp(`\\b${group}\\b`));
  });

  it("G6: a 404 on /info is missing", async () => {
    const s = fakeServer({ onRequest: statusOn("/info", 404) });
    eq((await make(s).remote.check()).result, "missing");
    eq(s.log.length, 1);
  });

  it("G6: a network error is network, with the origin and the CORS fixes, and no retry", async () => {
    const s = fakeServer({ onRequest: () => { throw new TypeError("Failed to fetch"); } });
    const c = await make(s).remote.check();
    eq(c.result, "network");
    assert.ok(c.fix?.includes(ORIGIN));
    assert.match(c.fix ?? "", /CORS/);
    // Vikunja's keys are cors.enable and cors.origins (VIKUNJA_CORS_*), not service.cors.*.
    assert.match(c.fix ?? "", /cors\.enable/);
    assert.doesNotMatch(c.fix ?? "", /service\.cors/);
    eq(s.log.length, 1);
  });

  it("G6: every non-ok outcome has its own fix text", async () => {
    /** @type {string[]} */ const fixes = [];
    for (const status of [401, 404, 429, 500]) fixes.push((await make(fakeServer({ onRequest: statusOn("/projects", status) })).remote.check()).fix ?? "");
    fixes.push((await make(fakeServer({ onRequest: () => { throw new TypeError("x"); } })).remote.check()).fix ?? "");
    eq(new Set(fixes).size, 5);
  });
});

// ---------------------------------------------------------------- G7

describe("Vikunja adapter: token and origin", () => {
  it("G7: 401 and 403 cause exactly one request", async () => {
    for (const status of [401, 403]) {
      const s = fakeServer({ onRequest: statusOn("/projects", status) });
      await assert.rejects(make(s).remote.projects(), (/** @type {any} */ e) => e.class === "auth" && e.status === status);
      eq(s.log.length, 1);
    }
    const s = fakeServer({ onRequest: statusOn("/tasks/1", 401) });
    await assert.rejects(make(s).remote.get(1), (/** @type {any} */ e) => e.class === "auth" && e.status === 401);
    eq(s.log.length, 1);
  });

  it("bj6.144: a 403 on a per-task read is a task this token cannot see: moved, never auth, one request each", async () => {
    const s = fakeServer({ onRequest: statusOn("/tasks/1", 403) });
    const { remote } = make(s);
    const t = await remote.get(1);
    eq(t.id, 1);
    assert.notEqual(t.projectId, 1); // the engine reads another project as moved
    eq(await remote.update(1, { title: "x" }, task()), "stale");
    eq(await remote.park(1, "moved"), "stale");
    deep(s.log.map((e) => `${e.method} ${e.path}`), Array(3).fill("GET /tasks/1"));
  });

  it("dr1: a 403 on a task write is forbidden, not auth; a 403 on a read stays auth", async () => {
    const s = fakeServer({ onRequest: (/** @type {{ path: string, method: string }} */ e) => (e.path === "/tasks/1" && e.method === "POST") || e.path === "/projects" ? new Response(JSON.stringify({ message: "x" }), { status: 403 }) : undefined });
    const { remote } = make(s);
    s.seed(1, { title: "a" });
    await assert.rejects(remote.update(1, { title: "x" }, task({ title: "a" })), (/** @type {any} */ e) => e.class === "forbidden" && e.status === 403);
    await assert.rejects(remote.projects(), (/** @type {any} */ e) => e.class === "auth" && e.status === 403);
  });

  it("jdj: a marker write alone ignores a field edit, and is stale on a parked task", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    const id = s.seed(1, { title: "a" });
    eq(await remote.update(id, {}, task({ title: "old" }), "g1", 1), "done");
    eq((await remote.get(id)).markerGuid, "g1");
    await remote.park(id, "deleted", 1);
    eq(await remote.update(id, {}, task({ title: "a" }), "g2", 1), "stale");
  });

  it("bj6.110: an empty token leaves the error text readable", async () => {
    const s = fakeServer({ onRequest: statusOn("/projects", 401, {}, "bad token") });
    await assert.rejects(make(s, { extra: { token: "" } }).remote.projects(), (/** @type {any} */ e) => e.message === "GET /projects: HTTP 401: bad token");
  });

  it("G7: the token is in no error text", async () => {
    /** @type {unknown[]} */ const errors = [];
    const fetches = [
      () => { throw new TypeError(`request to ${BASE} failed, header Bearer ${TOKEN}`); },
      () => new Response(JSON.stringify({ message: `bad token ${TOKEN}` }), { status: 401 }),
      () => new Response(JSON.stringify({ message: `bad ${TOKEN}` }), { status: 500 }),
      () => new Response(JSON.stringify({ message: `bad ${TOKEN}` }), { status: 404 }),
      () => new Response(`not json ${TOKEN}`, { status: 200 }),
    ];
    for (const f of fetches) {
      const s = fakeServer({ onRequest: f });
      try {
        await make(s).remote.get(1);
      } catch (e) {
        errors.push(e);
      }
      const c = await make(fakeServer({ onRequest: f })).remote.check();
      errors.push(c);
    }
    assert.ok(errors.length >= 10);
    for (const e of errors) {
      assert.ok(!JSON.stringify(e).includes(TOKEN), JSON.stringify(e));
      assert.ok(!String(/** @type {any} */ (e)?.message ?? "").includes(TOKEN));
    }
  });

  it("G7: no redirect is followed: every request says redirect error, and a redirect fails as network", async () => {
    const s = fakeServer();
    await make(s).remote.check();
    await make(s).remote.list(1, {});
    for (const e of s.log) eq(e.init.redirect, "error");
    // a real fetch with redirect "error" rejects with a TypeError; the fake does the same on a 302
    /** @type {string[]} */ const seen = [];
    const redirecting = /** @type {typeof fetch} */ (async (u, i) => {
      seen.push(String(u));
      if (i?.redirect === "error") throw new TypeError("redirect mode is set to error");
      return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
    });
    const { remote } = make(fakeServer(), { fetch: redirecting });
    await assert.rejects(remote.get(1), (/** @type {any} */ e) => e.class === "network");
    eq(seen.length, 1);
    assert.ok(seen.every((u) => u.startsWith(BASE)));
  });

  it("G7: a response from another origin is refused as network", async () => {
    const s = fakeServer({ onRequest: () => Object.defineProperty(new Response("{}", { status: 200 }), "url", { value: "https://evil.example/api/v1/tasks/1" }) });
    await assert.rejects(make(s).remote.get(1), (/** @type {any} */ e) => e.class === "network" && !JSON.stringify(e).includes(TOKEN));
  });

  it("G7: /api/v1/info carries no token; every other request does", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    await remote.check();
    await remote.list(1, {});
    for (const e of s.log) eq(e.headers.get("authorization"), e.path === "/info" ? null : `Bearer ${TOKEN}`);
  });

  it("G7: a plain-HTTP address that is not loopback throws insecure and sends zero requests", () => {
    for (const baseUrl of ["http://vikunja.example.com", "http://192.168.1.5:3456", "http://10.0.0.1", "http://localhost.evil.example", "http://127.0.0.1.evil.example", "ftp://x.example", "not a url"]) {
      const s = fakeServer();
      assert.throws(() => make(s, { baseUrl }), (/** @type {any} */ e) => e.class === "insecure" && typeof e.fix === "string" && !JSON.stringify(e).includes(TOKEN), baseUrl);
      eq(s.log.length, 0);
    }
  });

  it("G7: https and loopback http are accepted", () => {
    for (const baseUrl of ["https://vikunja.example.com", "http://localhost:3456", "http://127.0.0.1:3456", "http://127.5.5.5", "http://[::1]:3456"]) {
      assert.doesNotThrow(() => make(fakeServer(), { baseUrl }), baseUrl);
    }
  });

  it("G7: the address is normalized once: no trailing slash, a path prefix is kept", async () => {
    const s = fakeServer();
    await make(s, { baseUrl: "https://v.example/sub/" }).remote.check();
    deep(s.log.map((e) => e.url), ["https://v.example/sub/api/v1/info", "https://v.example/sub/api/v1/projects"]);
  });
});

// ---------------------------------------------------------------- transport

describe("Vikunja adapter: transport", () => {
  it("every request carries an abort signal; a request that hangs fails as server timeout, never retried for create", async () => {
    const s = fakeServer();
    await make(s).remote.get(s.seed(1, {}));
    assert.ok(s.log.every((e) => e.init.signal instanceof AbortSignal));
    /** @type {string[]} */ const seen = [];
    const hang = /** @type {typeof fetch} */ ((u, i) => {
      seen.push(`${i?.method} ${u}`);
      return new Promise((_, rej) => i?.signal?.addEventListener("abort", () => rej(i.signal?.reason)));
    });
    const { remote } = make(s, { fetch: hang, extra: { timeoutMs: 20 } });
    await assert.rejects(remote.create(1, task(), null), (/** @type {any} */ e) => e.class === "server" && /timeout/i.test(e.message));
    eq(seen.length, 1);
  });

  it("reads retry 5xx up to 3 times with the backoff ceilings, then fail", async () => {
    const s = fakeServer({ onRequest: statusOn("/tasks/1", 503) });
    const { remote, clock } = make(s);
    await assert.rejects(remote.get(1), (/** @type {any} */ e) => e.class === "server" && e.status === 503);
    eq(s.log.length, 4);
    deep(clock.sleeps, RETRY_MAX_MS);
  });

  it("full jitter: the delay is random() times the ceiling", async () => {
    const s = fakeServer({ onRequest: statusOn("/tasks/1", 500) });
    const { remote, clock } = make(s, { extra: { random: () => 0.5 } });
    await assert.rejects(remote.get(1));
    deep(clock.sleeps, RETRY_MAX_MS.map((m) => m * 0.5));
  });

  it("a read recovers when a retry succeeds", async () => {
    const s = fakeServer({ onRequest: (e, n) => (n === 1 ? new Response("{}", { status: 502 }) : undefined) });
    const id = s.seed(1, { title: "a" });
    eq((await make(s).remote.get(id)).task.title, "a");
    eq(s.log.length, 2);
  });

  it("bj6.150: the request hook runs before every attempt, retries included, and after the answer; its throw sends nothing or drops the answer; null removes it", async () => {
    const s = fakeServer({ onRequest: (e, n) => (n === 1 ? new Response("{}", { status: 502 }) : undefined) });
    const id = s.seed(1, { title: "a" });
    const { remote } = make(s);
    let calls = 0;
    remote.onRequest(async () => void calls++);
    await remote.get(id);
    eq(calls, 3); // and once after the answer (thymer-todo-hlx)
    eq(s.log.length, 2);
    const stop = new Error("lease lost");
    remote.onRequest(async () => {
      if (++calls === 5) throw stop; // the answer came after the lease was lost: it is not used
    });
    await assert.rejects(remote.get(id), (/** @type {unknown} */ e) => e === stop);
    eq(s.log.length, 3);
    remote.onRequest(async () => {
      throw stop;
    });
    await assert.rejects(remote.get(id), (/** @type {unknown} */ e) => e === stop);
    eq(s.log.length, 3);
    remote.onRequest(null);
    await remote.get(id);
    eq(s.log.length, 4);
  });

  it("update and remove retry server errors", async () => {
    const id = 1;
    let s = fakeServer({ onRequest: (e, n) => (e.method === "POST" && n < 4 ? new Response("{}", { status: 500 }) : undefined) });
    s.seed(1, { title: "a" });
    const { remote } = make(s);
    const r = await remote.get(id);
    eq(await remote.update(id, { title: "b" }, r.task), "done");
    eq(s.calls("POST", /^\/tasks\/1$/).length > 1, true);
    s = fakeServer({ onRequest: (e, n) => (e.method === "DELETE" && n < 3 ? new Response("{}", { status: 503 }) : undefined) });
    s.seed(1, {});
    await make(s).remote.remove(1);
    eq(s.calls("DELETE", /^\/tasks\/1$/).length, 3);
  });

  it("create is not retried on a server error, but is retried on a rate error", async () => {
    let s = fakeServer({ onRequest: (e) => (e.method === "PUT" ? new Response("{}", { status: 500 }) : undefined) });
    await assert.rejects(make(s).remote.create(1, task(), null), (/** @type {any} */ e) => e.class === "server");
    eq(s.log.length, 1);
    s = fakeServer({ onRequest: (e, n) => (n <= 2 ? new Response("{}", { status: 429 }) : undefined) });
    const id = await make(s).remote.create(1, task({ title: "x" }), null);
    eq(s.calls("PUT", /\/tasks$/).length, 3);
    eq(s.raw(id).title, "x");
  });

  it("Retry-After sets the delay and is capped", async () => {
    let s = fakeServer({ onRequest: (e, n) => (n === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "3" } }) : undefined) });
    let h = make(s);
    await h.remote.check();
    deep(h.clock.sleeps.slice(0, 1), [3000]);
    s = fakeServer({ onRequest: (e, n) => (n === 1 ? new Response("{}", { status: 503, headers: { "retry-after": "9999" } }) : undefined) });
    h = make(s);
    await h.remote.check();
    deep(h.clock.sleeps.slice(0, 1), [RETRY_AFTER_CAP_MS]);
  });

  it("requests go one at a time and are paced", async () => {
    const s = fakeServer({ latency: true });
    const a = s.seed(1, {});
    const b = s.seed(1, {});
    const { remote, clock } = make(s);
    await Promise.all([remote.get(a), remote.get(b), remote.get(a)]);
    eq(s.maxInflight, 1);
    eq(clock.at.length, 3);
    for (let i = 1; i < clock.at.length; i++) assert.ok(/** @type {number} */ (clock.at[i]) - /** @type {number} */ (clock.at[i - 1]) >= MIN_GAP_MS);
  });
});

// ---------------------------------------------------------------- listing

describe("Vikunja adapter: list", () => {
  it("full listing: the project filter, all pages, done tasks included, never /tasks/all", async () => {
    const s = fakeServer();
    const ids = seedMany(120, 1, s);
    s.seed(2, { title: "other project" });
    const l = await make(s).remote.list(1, {});
    deep(l.tasks.map((t) => t.id).sort((a, b) => a - b), ids);
    eq(l.tasks.filter((t) => t.task.done).length, 24);
    eq(l.onePage, false);
    eq(l.needsFull, false);
    const reqs = s.calls("GET", /^\/tasks$/);
    eq(reqs.length, 3);
    for (const r of reqs) eq(r.search.get("filter"), "project = 1");
    assert.ok(!s.log.some((e) => e.path.startsWith("/tasks/all")));
    eq(l.maxUpdated, l.tasks.map((t) => t.updated).sort((a, b) => Date.parse(a) - Date.parse(b)).pop());
  });

  it("full listing follows the page count when the server caps pages below 50, and without the pagination header", async () => {
    const s = fakeServer({ pageSize: 20 });
    const ids = seedMany(55, 1, s);
    eq((await make(s).remote.list(1, {})).tasks.length, 55);
    const s2 = fakeServer({ noHeaders: true });
    seedMany(120, 1, s2);
    eq((await make(s2).remote.list(1, {})).tasks.length, 120);
    eq(ids.length, 55);
  });

  it("one page: a short listing sets onePage, an empty project has no maxUpdated", async () => {
    const s = fakeServer();
    seedMany(3, 1, s);
    eq((await make(s).remote.list(1, {})).onePage, true);
    eq((await make(s).remote.list(1, { since: fmt(1_800_000_000) })).onePage, true);
    const e = await make(fakeServer()).remote.list(1, {});
    deep(e, { tasks: [], maxUpdated: null, onePage: true, needsFull: false });
  });

  it("incremental: sorted by updated then id, filter updated >= since, only changed tasks", async () => {
    const s = fakeServer();
    const ids = seedMany(5, 1, s);
    const since = /** @type {string} */ (s.raw(/** @type {number} */ (ids[2])).updated);
    const l = await make(s).remote.list(1, { since });
    deep(l.tasks.map((t) => t.id), ids.slice(2));
    const r = s.calls("GET", /^\/tasks$/)[0];
    eq(r?.search.get("filter"), `project = 1 && updated >= '${since}'`);
    deep(r?.search.getAll("sort_by"), ["updated", "id"]);
    deep(r?.search.getAll("order_by"), ["asc", "asc"]);
    eq(r?.search.get("per_page"), "50");
    eq(l.maxUpdated, s.raw(/** @type {number} */ (ids[4])).updated);
  });

  it("keyset paging: tasks changing between pages are listed once, with the newest state", async () => {
    const s = fakeServer({ onRequest: (e, n) => { if (e.path === "/tasks" && n === 2) s.edit(1, { title: "changed" }); return undefined; } });
    const ids = seedMany(120, 1, s);
    const since = /** @type {string} */ (s.raw(1).updated);
    const l = await make(s).remote.list(1, { since });
    eq(l.tasks.length, 120);
    deep(l.tasks.map((t) => t.id).sort((a, b) => a - b), ids);
    eq(l.tasks.find((t) => t.id === 1)?.task.title, "changed");
    eq(l.onePage, false);
  });

  it("ties: more tied tasks than a page are paged by (updated, id)", async () => {
    const s = fakeServer({ tick: 0 });
    const ids = seedMany(130, 1, s);
    const since = /** @type {string} */ (s.raw(1).updated);
    const l = await make(s).remote.list(1, { since });
    deep(l.tasks.map((t) => t.id).sort((a, b) => a - b), ids);
    eq(l.needsFull, false);
    const filters = s.calls("GET", /^\/tasks$/).map((e) => e.search.get("filter"));
    eq(filters.length, 3);
    eq(filters[1], `project = 1 && (updated > '${s.raw(50).updated}' || (updated = '${s.raw(50).updated}' && id > 50))`);
  });

  it("needsFull: ties beyond a page when the composite filter is unavailable", async () => {
    const s = fakeServer({ tick: 0, composite: false });
    seedMany(130, 1, s);
    const l = await make(s).remote.list(1, { since: /** @type {string} */ (s.raw(1).updated) });
    eq(l.needsFull, true);
  });

  it("without the composite filter, distinct timestamps still page completely", async () => {
    const s = fakeServer({ composite: false });
    const ids = seedMany(60, 1, s);
    const l = await make(s).remote.list(1, { since: /** @type {string} */ (s.raw(1).updated) });
    eq(l.needsFull, false);
    deep(l.tasks.map((t) => t.id).sort((a, b) => a - b), ids);
  });
});

// ---------------------------------------------------------------- get, update

describe("Vikunja adapter: get, update", () => {
  it("get: 404 is missing; a moved task shows the other project", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "a" });
    const { remote } = make(s);
    await assert.rejects(remote.get(999), (/** @type {any} */ e) => e.class === "missing" && e.status === 404);
    s.move(id, 2);
    eq((await remote.get(id)).projectId, 2);
  });

  it("update: an outdated expectation is stale and nothing is written", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "a" });
    const { remote } = make(s);
    const r = await remote.get(id);
    s.edit(id, { title: "changed elsewhere" });
    eq(await remote.update(id, { title: "mine" }, r.task), "stale");
    eq(s.calls("POST", /./).length, 0);
    eq(s.raw(id).title, "changed elsewhere");
    s.edit(id, { done: true });
    const r2 = await remote.get(id);
    s.edit(id, { done: false });
    eq(await remote.update(id, { title: "mine" }, r2.task), "stale");
  });

  it("update: a missing task rejects missing", async () => {
    await assert.rejects(make(fakeServer()).remote.update(5, { title: "x" }, task()), (/** @type {any} */ e) => e.class === "missing");
  });

  it("update: the full task is sent, so Vikunja-only fields, the rich description and the date survive a title change", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "a", priority: 3, hex_color: "ff0000", percent_done: 0.5, description: "<p>Hello <strong>bold</strong></p>", due_date: "2026-07-15T14:00:00+02:00" });
    const { remote } = make(s);
    const r = await remote.get(id);
    eq(await remote.update(id, { title: "new" }, r.task), "done");
    const t = s.raw(id);
    eq(t.title, "new");
    eq(t.priority, 3);
    eq(t.hex_color, "ff0000");
    eq(t.percent_done, 0.5);
    eq(t.description, "<p>Hello <strong>bold</strong></p>");
    eq(t.due_date, "2026-07-15T14:00:00+02:00");
    const body = s.calls("POST", /^\/tasks\/1$/)[0]?.body;
    for (const k of ["priority", "hex_color", "description", "due_date", "start_date", "done", "title", "percent_done"]) assert.ok(k in body, k);
  });

  it("update: only the changed fields are rewritten", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "a", description: "<p>x</p>" });
    const { remote } = make(s);
    const r = await remote.get(id);
    await remote.update(id, { done: true, due: "2026-08-01", start: "2026-08-01T09:30:00Z", description: "x\ny" }, r.task);
    const t = s.raw(id);
    eq(t.done, true);
    eq(t.due_date, "2026-08-01T12:00:00Z");
    eq(t.start_date, "2026-08-01T09:30:00Z");
    eq(t.description, "<p>x</p><p>y</p>");
    const r2 = await remote.get(id);
    await remote.update(id, { due: null }, r2.task);
    eq(s.raw(id).due_date, ZERO);
  });

  it("update: a labels-only change sends no task update, one bulk call, and keeps non-hashtag labels", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "a", labels: ["work", "a b", "a.b"] });
    const { remote } = make(s);
    const r = await remote.get(id);
    deep(r.task.labels, ["work"]);
    eq(await remote.update(id, { labels: ["home", "work"] }, r.task), "done");
    eq(s.calls("POST", /^\/tasks\/1$/).length, 0);
    eq(s.calls("POST", /labels\/bulk$/).length, 1);
    deep(s.labelTitles(id), ["a b", "a.b", "home", "work"]);
    const r2 = await remote.get(id);
    await remote.update(id, { labels: [] }, r2.task);
    deep(s.labelTitles(id), ["a b", "a.b"]);
  });

  it("bj6.36: Thymer's reserved names are no labels in any case, and a relabel keeps them", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "a", labels: ["work", "Vikunja-Deleted", "vikunja-unmatched"] });
    const { remote } = make(s);
    const r = await remote.get(id);
    deep(r.task.labels, ["work"]);
    deep(r.reserved, []);
    eq(await remote.update(id, { labels: ["home"] }, r.task), "done");
    deep(s.labelTitles(id), ["home", "Vikunja-Deleted", "vikunja-unmatched"].sort());
  });

  it("labels: one lookup per run, one create per new label, matched case-insensitively", async () => {
    const s = fakeServer();
    s.seed(1, { title: "keep", labels: ["Work"] });
    const a = s.seed(1, { title: "a" });
    const b = s.seed(1, { title: "b" });
    const { remote } = make(s);
    await remote.update(a, { labels: ["work", "new"] }, (await remote.get(a)).task);
    await remote.update(b, { labels: ["new"] }, (await remote.get(b)).task);
    eq(s.calls("GET", /^\/labels$/).length, 1);
    eq(s.calls("PUT", /^\/labels$/).length, 1);
    deep(s.calls("PUT", /^\/labels$/)[0]?.body, { title: "new" });
    deep(s.labelTitles(a), ["Work", "new"]);
    const next = make(s).remote;
    await next.update(b, { labels: ["new", "work"] }, (await next.get(b)).task);
    eq(s.calls("GET", /^\/labels$/).length, 2);
  });

  it("parent: the old relation is removed before the new one is added", async () => {
    const s = fakeServer();
    const p1 = s.seed(1, {});
    const p2 = s.seed(1, {});
    const c = s.seed(1, { parent: p1 });
    const { remote } = make(s);
    let r = await remote.get(c);
    eq(r.task.parent, p1);
    await remote.update(c, { parent: p2 }, r.task);
    const rel = s.log.filter((e) => /relations/.test(e.path));
    deep(rel.map((e) => `${e.method} ${e.path}`), [`DELETE /tasks/${c}/relations/parenttask/${p1}`, `PUT /tasks/${c}/relations`]);
    deep(rel[1]?.body, { other_task_id: p2, relation_kind: "parenttask" });
    eq((await remote.get(c)).task.parent, p2);
    r = await remote.get(c);
    s.log.length = 0;
    await remote.update(c, { parent: null }, r.task);
    deep(s.log.filter((e) => /relations/.test(e.path)).map((e) => e.method), ["DELETE"]);
    eq((await remote.get(c)).task.parent, null);
    s.log.length = 0;
    await remote.update(c, { parent: p1 }, await remote.get(c).then((x) => x.task));
    deep(s.log.filter((e) => /relations/.test(e.path)).map((e) => e.method), ["PUT"]);
  });

  it("update order: read, task update, labels, parent", async () => {
    const s = fakeServer();
    const p = s.seed(1, {});
    const id = s.seed(1, { title: "a" });
    const { remote } = make(s);
    const r = await remote.get(id);
    s.log.length = 0;
    await remote.update(id, { title: "b", labels: ["x"], parent: p }, r.task);
    deep(s.log.map((e) => `${e.method} ${e.path}`), [
      `GET /tasks/${id}`, `POST /tasks/${id}`, "GET /labels", "PUT /labels", `POST /tasks/${id}/labels/bulk`, `PUT /tasks/${id}/relations`,
    ]);
  });

  it("create: the task first, then labels, then the parent; the marker is in the task call", async () => {
    const s = fakeServer();
    const p = s.seed(1, {});
    s.log.length = 0;
    const id = await make(s).remote.create(1, task({ title: "n", labels: ["x"], parent: p, due: "2026-03-01", description: "d" }), "G1");
    deep(s.log.map((e) => `${e.method} ${e.path}`), [
      "PUT /projects/1/tasks", "GET /labels", "PUT /labels", `POST /tasks/${id}/labels/bulk`, `PUT /tasks/${id}/relations`,
    ]);
    const body = s.log[0]?.body;
    eq(body.title, "n");
    eq(body.due_date, "2026-03-01T12:00:00Z");
    eq(body.description, "<p>d</p><p>[thymer:G1]</p>");
    eq(s.log.length, 5);
  });

  it("create without labels or parent is one request", async () => {
    const s = fakeServer();
    await make(s).remote.create(1, task(), null);
    eq(s.log.length, 1);
    eq(s.log[0]?.body.description, "");
  });

  it("priority: read from the task, sent on create only when set, put on update only when changed", async () => {
    const s = fakeServer();
    const id = s.seed(1, { priority: 3 });
    const { remote } = make(s);
    eq((await remote.get(id)).task.priority, 3);
    s.log.length = 0;
    await remote.create(1, task(), null);
    eq("priority" in s.log[0]?.body, false);
    s.log.length = 0;
    await remote.create(1, task({ priority: 2 }), null);
    eq(s.log[0]?.body.priority, 2);
    const cur = (await remote.get(id)).task;
    eq(await remote.update(id, { title: "B" }, cur), "done");
    eq(s.raw(id).priority, 3);
    eq(await remote.update(id, { priority: 5 }, (await remote.get(id)).task), "done");
    eq(s.raw(id).priority, 5);
    s.raw(id).priority = 1;
    eq(await remote.update(id, { title: "C" }, { ...cur, title: "B", priority: 5 }), "stale");
    // a base from an older build holds no priority: it is not compared
    const { priority, ...old } = (await remote.get(id)).task;
    eq(await remote.update(id, { title: "C" }, old), "done");
    eq(s.raw(id).priority, 1);
  });

  it("assignees: names, else usernames, sorted and comma separated; an update keeps them and never sends the text", async () => {
    const s = fakeServer();
    const people = [{ id: 1, username: "zed", name: "" }, { id: 2, username: "u2", name: "Ann" }];
    const id = s.seed(1, { assignees: people });
    const none = s.seed(1, { assignees: null });
    const { remote } = make(s);
    const got = (await remote.get(id)).task;
    eq(got.assignees, "Ann, zed");
    eq((await remote.get(none)).task.assignees, "");
    s.log.length = 0;
    eq(await remote.update(id, { title: "B" }, got), "done");
    deep(s.log.find((e) => e.method === "POST")?.body.assignees, people);
    const { assignees, ...old } = (await remote.get(id)).task;
    eq(await remote.update(id, { title: "C" }, old), "done");
  });
});

describe("Vikunja adapter: attachments", () => {
  const bytes = () => new TextEncoder().encode("abc").buffer;
  const file = () => ({ name: "f.txt", mime: "text/plain", data: bytes() });

  it("attach sends multipart field files; a row without the key says nothing about attachments", async () => {
    const s = fakeServer();
    const id = s.seed(1, {});
    const { remote } = make(s);
    s.log.length = 0;
    eq(await remote.attach(id, file(), 1), 1);
    const sent = /** @type {Entry} */ (s.log.find((e) => e.method === "PUT"));
    eq(`${sent.method} ${sent.path}`, `PUT /tasks/${id}/attachments`);
    eq(sent.headers.get("content-type"), null); // fetch sets it with the boundary
    deep(/** @type {FormData} */ (sent.init.body).getAll("files").map((f) => /** @type {File} */ (f).name), ["f.txt"]);
    delete s.raw(id).attachments;
    eq((await remote.get(id)).attachments, undefined);
  });

  it("thymer-todo-x56: no attachment is added to or deleted from a task moved out of the pair's project", async () => {
    const s = fakeServer();
    const id = s.seed(1, {});
    const { remote } = make(s);
    const made = /** @type {number} */ (await remote.attach(id, file(), 1));
    s.move(id, 2);
    s.log.length = 0;
    deep([await remote.detach(id, made, 1), await remote.attach(id, file(), 1), await remote.download(id, made, 1)], ["stale", "stale", "stale"]);
    deep([s.raw(id).attachments.map((/** @type {any} */ a) => a.id), s.log.map((e) => e.method + e.path)], [[made], ["GET/tasks/1", "GET/tasks/1", "GET/tasks/1"]]); // thymer-todo-7y1: no file is read
  });

  it("an upload the server does not take answers null", async () => {
    const s = fakeServer({ onRequest: (e) => (e.method === "PUT" ? json({ success: null, errors: [{ message: "too large" }] }) : undefined) });
    eq(await make(s).remote.attach(s.seed(1, {}), file(), 1), null);
  });

  it("an upload is retried only on a rate limit", async () => {
    for (const [status, puts] of /** @type {const} */ ([[500, 1], [429, 4]])) {
      const s = fakeServer({ onRequest: statusOn("/tasks/1/attachments", status) });
      s.seed(1, {});
      await assert.rejects(make(s).remote.attach(1, file(), 1));
      eq(s.log.filter((e) => e.method === "PUT").length, puts, `${status}`);
    }
  });

  it("a transfer has a longer timeout than a request, under the 90 s step budget", async () => {
    const transfer = /** @type {any} */ (engine).TRANSFER_TIMEOUT_MS;
    assert.ok(transfer > TIMEOUT_MS && transfer < 90_000);
    const s = fakeServer();
    const id = s.seed(1, {});
    await make(s).remote.attach(id, file(), 1);
    /** @type {typeof fetch} */
    const slow = (u, init) => new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(s.fetch(u, init)), 60);
      init?.signal?.addEventListener("abort", () => (clearTimeout(t), reject(init.signal?.reason)));
    });
    const { remote } = make(s, { fetch: slow, extra: { timeoutMs: 5, transferTimeoutMs: 5000 } });
    eq(new TextDecoder().decode(/** @type {ArrayBuffer} */ (await remote.download(id, 1))), "abc");
    await assert.rejects(remote.get(id), (/** @type {any} */ e) => /timeout/.test(e.message));
  });

  it("thymer-todo-dow: a download stops past 20 MB, whatever size the task row states, and answers null", async () => {
    const MB = 1024 * 1024;
    let pulled = 0;
    /** @param {Record<string, string>} headers */
    const big = (headers) => new Response(new ReadableStream({ pull(c) { if (++pulled > 40) c.close(); else c.enqueue(new Uint8Array(MB)); } }), { headers });
    for (const headers of /** @type {Record<string, string>[]} */ ([{}, { "content-length": String(40 * MB) }])) {
      pulled = 0;
      const s = fakeServer({ onRequest: (e) => (e.method === "GET" && /\/attachments\/\d+$/.test(e.path) ? big(headers) : undefined) });
      const id = s.seed(1, {});
      eq(await make(s).remote.download(id, 1), null);
      assert.ok(pulled < 30, `${pulled} MB read, headers ${JSON.stringify(headers)}`); // the stream reads a little ahead
    }
  });

  it("the token help names the attachment rights", async () => {
    const s = fakeServer({ onRequest: statusOn("/projects", 401) });
    assert.match((await make(s).remote.check()).fix ?? "", /tasks_attachments: read one, create, delete/);
  });
});

// ---------------------------------------------------------------- marker, reserved labels, park

describe("Vikunja adapter: marker, reserved labels", () => {
  it("each marker form is read and stripped: hidden comment, last-line token, label", async () => {
    const s = fakeServer();
    const a = s.seed(1, { description: "<p>hi</p><!-- thymer-sync:GA -->" });
    const b = s.seed(1, { description: "<p>hi</p><p>[thymer:GB]</p>" });
    const c = s.seed(1, { description: "<p>hi</p>", labels: ["thymer-sync:GC", "x"] });
    const d = s.seed(1, { description: "<p>hi</p>" });
    const { remote } = make(s);
    const got = await Promise.all([a, b, c, d].map((i) => remote.get(i)));
    deep(got.map((g) => g.markerGuid), ["GA", "GB", "GC", null]);
    for (const g of got) eq(g.task.description, "hi");
    deep(got[2]?.task.labels, ["x"]);
    deep(got[2]?.reserved, []);
  });

  it("the marker is written as the last line, kept when undefined, replaced and removed", async () => {
    const s = fakeServer();
    const id = s.seed(1, { description: "<p>a</p><p>b</p>" });
    const { remote } = make(s);
    let r = await remote.get(id);
    await remote.update(id, {}, r.task, "G9");
    eq(s.raw(id).description, "<p>a</p><p>b</p><p>[thymer:G9]</p>");
    r = await remote.get(id);
    eq(r.markerGuid, "G9");
    eq(r.task.description, "a\nb");
    await remote.update(id, { description: "z" }, r.task);
    eq(s.raw(id).description, "<p>z</p><p>[thymer:G9]</p>");
    r = await remote.get(id);
    await remote.update(id, {}, r.task, "G10");
    eq(s.raw(id).description, "<p>z</p><p>[thymer:G10]</p>");
    r = await remote.get(id);
    await remote.update(id, {}, r.task, null);
    eq(s.raw(id).description, "<p>z</p>");
    eq((await remote.get(id)).markerGuid, null);
    s.log.length = 0;
    await remote.update(id, {}, (await remote.get(id)).task, null);
    eq(s.calls("POST", /./).length, 0);
  });

  it("removing the marker also removes a marker label and keeps the other labels", async () => {
    const s = fakeServer();
    const id = s.seed(1, { labels: ["thymer-sync:GC", "x", "a b"] });
    const { remote } = make(s);
    await remote.update(id, {}, (await remote.get(id)).task, null);
    deep(s.labelTitles(id), ["a b", "x"]);
  });

  it("reserved labels go to reserved, never to the task labels; park adds one and drops the marker; null un-parks", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "T", priority: 2, due_date: "2026-07-15T14:00:00+02:00", description: "<p>d</p><p>[thymer:G1]</p>", labels: ["x", "a b", "thymer-moved"] });
    const { remote } = make(s);
    let r = await remote.get(id);
    deep(r.reserved, ["moved"]);
    deep(r.task.labels, ["x"]);
    await remote.park(id, "deleted");
    eq(s.raw(id).title, "T");
    eq(s.raw(id).priority, 2);
    eq(s.raw(id).due_date, "2026-07-15T14:00:00+02:00");
    r = await remote.get(id);
    deep([...r.reserved].sort(), ["deleted", "moved"]);
    eq(r.markerGuid, null);
    eq(r.task.description, "d");
    await remote.park(id, null);
    r = await remote.get(id);
    deep(r.reserved, []);
    deep(s.labelTitles(id), ["a b", "x"]);
    eq(s.raw(id).description, "<p>d</p>");
    await assert.rejects(remote.park(999, "deleted"), (/** @type {any} */ e) => e.class === "missing");
  });

  it("bj6.92: a disconnect during park's bulk-label request leaves the marker or the reserved label, never neither", async () => {
    let failed = false;
    const s = fakeServer({
      onRequest: (e) => {
        if (!failed && e.method === "POST" && e.path === "/tasks/1/labels/bulk") {
          failed = true;
          throw new TypeError("fetch failed");
        }
        return undefined;
      },
    });
    const id = s.seed(1, { description: "<p>[thymer:g]</p>" });
    eq(id, 1);
    const { remote } = make(s);
    await assert.rejects(remote.park(id, "deleted"), (/** @type {any} */ e) => e.class === "network");
    const t = (await remote.list(1)).tasks[0];
    assert.ok(t, "the parked task vanished");
    assert.ok(t.markerGuid !== null || t.reserved.length > 0, "the parked task kept neither marker nor reserved label");
  });

  it("remove deletes the task", async () => {
    const s = fakeServer();
    const id = s.seed(1, {});
    await make(s).remote.remove(id);
    eq(s.raw(id), undefined);
    await make(s).remote.remove(id); // bj6.149: a 404 on DELETE is done
  });

  it("bj6.149: a DELETE answered 404 is done (a retry after a lost answer), for the task and for a parent relation", async () => {
    const s = fakeServer();
    const p = s.seed(1, {});
    const id = s.seed(1, { parent: p });
    const r = await make(s).remote.get(id);
    let deletes = 0;
    /** @type {typeof fetch} */
    const fetch404 = (u, i) => (i?.method === "DELETE" ? (deletes++, Promise.resolve(new Response(JSON.stringify({ message: "x" }), { status: 404 }))) : s.fetch(u, i));
    const { remote } = make(s, { fetch: fetch404 });
    eq(await remote.update(id, { parent: null }, r.task), "done");
    await remote.remove(id);
    eq(deletes, 2); // one each, no retry
  });
});

// ---------------------------------------------------------------- conversions

describe("Vikunja adapter: conversions", () => {
  it("dates: the zero date is none, 12:00 UTC is a date, other times stay UTC date-times; writes mirror that", async () => {
    const s = fakeServer();
    const a = s.seed(1, { due_date: ZERO, start_date: "2026-07-15T14:00:00+02:00" });
    const b = s.seed(1, { due_date: "2026-07-15T15:30:00+02:00", start_date: "2026-07-15T12:00:00Z" });
    const { remote } = make(s);
    const ra = await remote.get(a);
    eq(ra.task.due, null);
    eq(ra.task.start, "2026-07-15");
    const rb = await remote.get(b);
    eq(rb.task.due, "2026-07-15T13:30:00Z");
    eq(rb.task.start, "2026-07-15");
    const id = await remote.create(1, task({ due: "2026-03-01", start: "2026-03-01T08:15:00Z" }), null);
    eq(s.raw(id).due_date, "2026-03-01T12:00:00Z");
    eq(s.raw(id).start_date, "2026-03-01T08:15:00Z");
    const id2 = await remote.create(1, task(), null);
    eq(s.raw(id2).due_date, ZERO);
    eq(s.raw(id2).start_date, ZERO);
  });

  it("task: title and labels in normal form, done, parent", async () => {
    const s = fakeServer();
    const id = s.seed(1, { title: "  A   b ", done: true, labels: ["Zed", "alpha", "a/b", "été", "a_b", "x:y"] });
    const t = (await make(s).remote.get(id)).task;
    eq(t.title, "A b");
    eq(t.done, true);
    deep(t.labels, ["a/b", "alpha", "zed", "été"]);
  });

  it("html to text: paragraphs, breaks, lists, inline marks, links, code, entities", () => {
    const html = '<p>Hello <strong>bold</strong> <em>it</em> <code>x</code> <a href="https://e.example/?a=1&amp;b=2">link</a> &lt;t&gt; &amp;amp; &quot;q&quot; &#39;s&#39; &#x41;</p><ul><li><p>one</p></li><li>two</li></ul><p>a<br>b</p><p></p><p>end</p>';
    eq(htmlToText(html), 'Hello bold it x link <t> &amp; "q" \'s\' A\n- one\n- two\na\nb\n\nend');
    eq(htmlToText(""), "");
    eq(htmlToText("plain text\nsecond"), "plain text\nsecond");
  });

  it("text to html escapes and keeps blank lines", () => {
    eq(textToHtml(""), "");
    eq(textToHtml("a & b <c>\n\nd"), "<p>a &amp; b &lt;c&gt;</p><p></p><p>d</p>");
  });

  it("html round trip is stable over two round trips", () => {
    const samples = [
      "a & b <c> &amp;",
      "line one\n\nline three\n- item\n- item two",
      '<p>Hi <strong>x</strong></p><ul><li>one</li></ul><p>a<br>b</p>',
      "ünï é ✓ 'q' \"d\"",
    ];
    for (const sample of samples) {
      const once = htmlToText(sample.startsWith("<") ? sample : textToHtml(sample));
      const twice = htmlToText(textToHtml(once));
      const thrice = htmlToText(textToHtml(twice));
      eq(twice, once);
      eq(thrice, once);
    }
  });

  it("a description round trip through the server is stable over two updates", async () => {
    const s = fakeServer();
    const id = s.seed(1, { description: "<p>a &amp; b</p><ul><li>x</li></ul>" });
    const { remote } = make(s);
    const first = (await remote.get(id)).task;
    await remote.update(id, { description: first.description }, first);
    const second = (await remote.get(id)).task;
    await remote.update(id, { description: second.description }, second);
    eq((await remote.get(id)).task.description, first.description);
  });
});

// ---------------------------------------------------------------- audit fixes (bj6.31, .35, .39, .40, .24, .26)

describe("Vikunja adapter: audit fixes", () => {
  /** @param {() => unknown} f @returns {number} ms */
  const timed = (f) => {
    const t = performance.now();
    f();
    return performance.now() - t;
  };
  // wide for a loaded machine, still far below a quadratic scan of 160k characters (seconds)
  const LIMIT_MS = 1000;

  it("bj6.31: hostile 160 KB strings convert in linear time (comment, tag)", () => {
    for (const hostile of ["<!--".repeat(40000), "<a".repeat(80000), "<!--" + "a".repeat(160000)]) {
      const ms = timed(() => htmlToText(hostile));
      assert.ok(ms < LIMIT_MS, `htmlToText took ${ms} ms on ${hostile.slice(0, 8)}...`);
    }
  });

  it("bj6.98: a preformatted block keeps its lines, blank lines and indentation", () => {
    eq(htmlToText("<pre><code>a\nb</code></pre>"), "a\nb");
    eq(htmlToText("<p>x</p><pre>a\n  b</pre>"), "x\na\n  b");
    eq(htmlToText('<pre><code class="language-js">a\n  b\n\nc</code></pre>'), "a\n  b\n\nc");
    eq(htmlToText("<pre>a\r\nb\rc</pre>"), "a\nb\nc");
    // bj6.191: a text in normal form survives the round trip unchanged; Thymer drops a tab, so normal form holds a space for it.
    for (const raw of ["a", "a\nb", "a\n\nb", "- x\n  y", "a < b & c", "a\tb", "\tb", " b", "a\n\tb", "a\n b", "a-\v\t-", "a\fb", "a b", "a\x01b\x7f", "a  b"]) {
      const t = normalize({ description: raw }).description;
      assert.ok(!/[\t\f\v \x00-\x08\x0e-\x1f\x7f]/.test(t), JSON.stringify(raw));
      eq(htmlToText(textToHtml(t)), t, JSON.stringify(raw));
    }
    eq(textToHtml("a b\n c"), "<p>a b</p><p> c</p>", "no entity: none is needed");
  });

  it("bj6.98: hostile preformatted input converts in linear time", () => {
    for (const hostile of ["<pre>".repeat(40000) + "\n", "<code>a\n".repeat(80000), "<pre><", "<pre>" + "a\n".repeat(80000), "<pre>" + "\n".repeat(160000),
      "<pre>" + "\t".repeat(160000), "<pre>" + "\ta\n".repeat(60000), "<pre>\n".repeat(30000), "<pre>\r\n".repeat(25000) + "</pre>\n".repeat(20000), "<pre><code>" + "\n\t".repeat(80000)]) {
      const ms = timed(() => htmlToText(hostile));
      assert.ok(ms < LIMIT_MS, `htmlToText took ${ms} ms on ${hostile.slice(0, 8)}...`);
    }
  });

  it("bj6.101: a preformatted block keeps its tabs and the indent of its first line; other text is trimmed as before", () => {
    eq(htmlToText("<pre><code>\tif (x)\n\t\ty();</code></pre>"), "\tif (x)\n\t\ty();");
    eq(htmlToText("<pre>  a\nb</pre>"), "  a\nb");
    eq(htmlToText("<p>x</p><pre>\ta\n\tb</pre><p>y</p>"), "x\n\ta\n\tb\ny");
    eq(htmlToText("<p></p><p> a </p><p></p>"), "a");
    eq(htmlToText("<p>a\tb</p>"), "a b");
    eq(htmlToText(" \t a\n\t"), "a");
  });

  it("bj6.102: the newline right after <pre> is dropped once, as HTML does", () => {
    eq(htmlToText("<p>x</p><pre><code>\na\nb\n</code></pre><p>y</p>"), "x\na\nb\ny");
    eq(htmlToText("<p>x</p><pre>\r\na\nb</pre>"), "x\na\nb");
    eq(htmlToText("<p>x</p><pre>\n\na</pre>"), "x\n\na"); // a double drop gives "x\na"
    eq(htmlToText("<pre>\n\na</pre>"), "a"); // bj6.312: edge blank lines are trimmed, as normalize does
    eq(normalize({ description: htmlToText("<pre>  a\nb</pre>") }).description, "a\nb");
    eq(htmlToText("<pre><code>a\n\nb</code></pre>"), "a\n\nb");
  });

  it("bj6.31: hostile markers are read and rewritten in linear time (COMMENT, TOKEN_TAIL)", async () => {
    const s = fakeServer();
    const hostile = ["<!--thymer-sync:".repeat(10000), "<!-- thymer-sync:" + "a".repeat(160000), "<!-- thymer-sync:" + "- ".repeat(80000), "[thymer:".repeat(20000)];
    const { remote } = make(s);
    for (const description of hostile) {
      const id = s.seed(1, { description });
      let ms = performance.now();
      const r = await remote.get(id);
      ms = performance.now() - ms;
      assert.ok(ms < LIMIT_MS, `get took ${ms} ms on ${description.slice(0, 16)}...`);
      ms = performance.now();
      await remote.update(id, {}, r.task, "G");
      ms = performance.now() - ms;
      assert.ok(ms < LIMIT_MS, `update took ${ms} ms on ${description.slice(0, 16)}...`);
    }
  });

  it("bj6.31: valid markers still parse, a guid may hold a dash", async () => {
    const s = fakeServer();
    const a = s.seed(1, { description: "<p>hi</p><!--thymer-sync:G-1-->" });
    const b = s.seed(1, { description: "<p>hi</p><!-- thymer-sync:G-2 -->" });
    const c = s.seed(1, { description: "<p>hi</p><p>[thymer:G-3]</p>" });
    const { remote } = make(s);
    deep((await Promise.all([a, b, c].map((i) => remote.get(i)))).map((g) => g.markerGuid), ["G-1", "G-2", "G-3"]);
    eq(htmlToText("<p>a</p><!-- c --><p>b</p><!-- open"), "a\nb");
  });

  it("bj6.35: runs of spaces in a note line survive a round trip, tabs and newlines become one space", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    eq(htmlToText(textToHtml("a\n    return x")), "a\n    return x");
    const id = await remote.create(1, { title: "T", done: false, due: null, start: null, labels: [], description: "a\n    return  x", parent: null }, null);
    eq((await remote.get(id)).task.description, "a\n    return  x");
    eq(htmlToText("<p>a\t\n b  </p>"), "a  b");
  });

  it("bj6.39: a server that repeats one full page, with no page header, ends each listing after 2 requests", async () => {
    const rows = (/** @type {(i: number) => any} */ f) => Array.from({ length: 50 }, (_, i) => f(i + 1));
    const task = (/** @type {number} */ id) => ({ id, project_id: 1, title: `t${id}`, description: "", done: false, due_date: ZERO, start_date: ZERO, labels: null, related_tasks: {}, updated: fmt(1_800_000_000 + id) });
    const sent = new Map();
    // After 10 requests to one path the server answers empty, so a missing stop fails the count, not the heap.
    const onRequest = (/** @type {Entry} */ e) => {
      if (e.method !== "GET") return undefined;
      sent.set(e.path, (sent.get(e.path) ?? 0) + 1);
      if (sent.get(e.path) > 10) return json([]);
      return e.path === "/labels" ? json(rows((id) => ({ id, title: `l${id}` })))
        : e.path === "/projects" ? json(rows((id) => ({ id, title: `p${id}` })))
          : e.path === "/tasks" ? json(rows(task)) : undefined;
    };
    const s = fakeServer({ onRequest });
    const { remote } = make(s);
    eq((await remote.projects()).length, 50);
    eq(s.calls("GET", /^\/projects$/).length, 2);
    eq((await remote.list(1)).tasks.length, 50);
    eq(s.calls("GET", /^\/tasks$/).length, 2);
    await remote.create(1, { title: "T", done: false, due: null, start: null, labels: ["x"], description: "", parent: null }, null);
    eq(s.calls("GET", /^\/labels$/).length, 2);
  });

  it("bj6.40: parking a task that already has the label sends no label request", async () => {
    const s = fakeServer();
    const id = s.seed(1, { description: "<p>d</p>", labels: ["x", "thymer-deleted"] });
    s.log.length = 0;
    await make(s).remote.park(id, "deleted");
    eq(s.calls("POST", /labels\/bulk/).length, 0);
    deep(s.labelTitles(id), ["thymer-deleted", "x"]);
  });

  it("bj6.40: parking a task sends each label id once", async () => {
    const s = fakeServer();
    const id = s.seed(1, { description: "<p>d</p>", labels: ["x"] });
    await make(s).remote.park(id, "moved");
    const bulk = s.calls("POST", /labels\/bulk/);
    eq(bulk.length, 1);
    eq(new Set(bulk[0]?.body.labels.map((/** @type {{ id: number }} */ l) => l.id)).size, 2);
  });

  it("bj6.24: the network fix names the exact origin line and points to the README for a proxy", async () => {
    const s = fakeServer({ onRequest: () => { throw new TypeError("Failed to fetch"); } });
    const c = await make(s).remote.check();
    assert.ok(c.fix?.includes(`VIKUNJA_CORS_ORIGINS=${ORIGIN}`));
    assert.match(c.fix ?? "", /README/);
    // bj6.182: and a proxy-header snippet with the origin, the headers, the methods and the OPTIONS answer
    assert.ok(c.fix?.includes(`Access-Control-Allow-Origin: ${ORIGIN}`));
    assert.match(c.fix ?? "", /Access-Control-Allow-Headers: Authorization, Content-Type, Accept/);
    assert.match(c.fix ?? "", /Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS/);
    assert.match(c.fix ?? "", /Access-Control-Expose-Headers: X-Pagination-Total-Pages, Retry-After/);
    assert.match(c.fix ?? "", /OPTIONS with 204/);
  });

  it("bj6.26: the parent is the lowest parenttask id", async () => {
    const s = fakeServer();
    const id = s.seed(1, {});
    s.edit(id, { related_tasks: { parenttask: [{ id: 9, project_id: 1 }, { id: 5, project_id: 1 }, { id: 7, project_id: 1 }] } });
    eq((await make(s).remote.get(id)).task.parent, 5);
  });

  it("bj6.50: only parents in the sync pair count; an unpaired parenttask is neither read nor deleted", async () => {
    const s = fakeServer();
    const p5 = s.seed(1, {});
    const other = s.seed(2, {});
    const id = s.seed(1, {});
    s.edit(id, { related_tasks: { parenttask: [{ id: other, project_id: 2 }] } });
    const { remote } = make(s);
    const r = await remote.get(id);
    eq(r.task.parent, null);
    s.log.length = 0;
    eq(await remote.update(id, { parent: p5 }, r.task), "done");
    deep(s.calls("DELETE", /relations/), []);
    deep(s.raw(id).related_tasks.parenttask, [{ id: other, project_id: 2 }, { id: p5, project_id: 1 }]);
    const r2 = await remote.get(id);
    eq(r2.task.parent, p5);
    s.log.length = 0;
    await remote.update(id, { parent: null }, r2.task);
    deep(s.calls("DELETE", /relations/).map((e) => e.path), [`/tasks/${id}/relations/parenttask/${p5}`]);
    deep(s.raw(id).related_tasks.parenttask, [{ id: other, project_id: 2 }]);
  });

  it("bj6.50: two paired parents are both read, the new parent replaces both, null removes both, an existing one is not added again", async () => {
    const s = fakeServer();
    const [a, b, c] = [s.seed(1, {}), s.seed(1, {}), s.seed(1, {})];
    const id = s.seed(1, {});
    s.edit(id, { related_tasks: { parenttask: [{ id: b, project_id: 1 }, { id: a, project_id: 1 }] } });
    const { remote } = make(s);
    let r = await remote.get(id);
    eq(r.task.parent, a);
    s.log.length = 0;
    await remote.update(id, { parent: b }, r.task);
    deep(s.calls("DELETE", /relations/).map((e) => e.path), [`/tasks/${id}/relations/parenttask/${a}`]);
    eq(s.calls("PUT", /relations/).length, 0);
    deep(s.raw(id).related_tasks.parenttask, [{ id: b, project_id: 1 }]);
    s.edit(id, { related_tasks: { parenttask: [{ id: b, project_id: 1 }, { id: a, project_id: 1 }] } });
    r = await remote.get(id);
    s.log.length = 0;
    await remote.update(id, { parent: null }, r.task);
    deep(s.calls("DELETE", /relations/).map((e) => e.path).sort(), [`/tasks/${id}/relations/parenttask/${a}`, `/tasks/${id}/relations/parenttask/${b}`]);
    eq(s.raw(id).related_tasks.parenttask, undefined);
    r = await remote.get(id);
    s.log.length = 0;
    await remote.update(id, { parent: c }, r.task);
    deep(s.calls("DELETE", /relations/), []);
    deep(s.calls("PUT", /relations/).map((e) => e.body.other_task_id), [c]);
  });

  it("bj6.50: a relation entry without project_id counts as in the pair (fail open)", async () => {
    const s = fakeServer();
    const [a, b] = [s.seed(1, {}), s.seed(1, {})];
    const id = s.seed(1, {});
    s.edit(id, { related_tasks: { parenttask: [{ id: a }] } });
    const { remote } = make(s);
    const r = await remote.get(id);
    eq(r.task.parent, a);
    s.log.length = 0;
    await remote.update(id, { parent: b }, r.task);
    deep(s.calls("DELETE", /relations/).map((e) => e.path), [`/tasks/${id}/relations/parenttask/${a}`]);
    deep(s.calls("PUT", /relations/).map((e) => e.body.other_task_id), [b]);
  });

  it("bj6.51: a token followed by empty paragraphs or breaks is read and removed by park and update(null)", async () => {
    for (const tail of ["</p><p></p>", "<br></p>", "</p><br>", "</p><p> </p><br/><p></p>"]) {
      const s = fakeServer();
      const id = s.seed(1, { description: `<p>hi</p><p>[thymer:G1]${tail}` });
      const { remote } = make(s);
      const r = await remote.get(id);
      eq(r.markerGuid, "G1", tail);
      eq(r.task.description, "hi", tail);
      await remote.update(id, {}, r.task, null);
      eq(s.raw(id).description, "<p>hi</p>", tail);
      s.edit(id, { description: `<p>hi</p><p>[thymer:G1]${tail}` });
      await remote.park(id, "deleted");
      eq(s.raw(id).description, "<p>hi</p>", tail);
    }
  });

  it("bj6.56: a description whose last line reads like a token round-trips and takes a real marker after it", async () => {
    for (const description of ["see\n[thymer:note]", "[thymer:x]", "a [thymer:y] b\n[thymer:z]"]) {
      const s = fakeServer();
      const { remote } = make(s);
      const id = await remote.create(1, task({ title: "n", description }), null);
      const r = await remote.get(id);
      eq(r.markerGuid, null, description);
      eq(r.task.description, description.trim(), description);
      eq(await remote.update(id, {}, r.task, "G1"), "done", description);
      assert.ok(!/\[thymer:(?!G1)/.test(String(s.raw(id).description)), "user text never looks like a marker on the server");
      const after = await remote.get(id);
      eq(after.markerGuid, "G1", description);
      eq(after.task.description, description.trim(), description);
      eq(await remote.update(id, { description: `${description}\n[thymer:q]` }, after.task), "done");
      const last = await remote.get(id);
      eq(last.markerGuid, "G1");
      eq(last.task.description, `${description}\n[thymer:q]`.trim());
    }
  });

  it("bj6.89: a token that does not start a block is text, a token that starts one is a marker", async () => {
    for (const description of ["<p>see [thymer:abc]</p>", "see [thymer:abc]", "<p>a [thymer:y] b</p>", "a [thymer:y] b", "<p>a [thymer:y]</p>", "<p>a &#91;thymer:y]</p>"]) {
      const s = fakeServer();
      const id = s.seed(1, { description });
      const r = await make(s).remote.get(id);
      eq(r.markerGuid, null, description);
      eq(r.task.description, htmlToText(description), description);
    }
    // a user paragraph that is exactly a token, as the writer escapes it, round-trips
    const s = fakeServer();
    const { remote } = make(s);
    const id = await remote.create(1, task({ title: "n", description: "[thymer:x]" }), null);
    const r = await remote.get(id);
    eq(r.markerGuid, null);
    eq(r.task.description, "[thymer:x]");
    for (const [description, guid] of [["<p>hi</p><p>[thymer:G1]</p>", "G1"], ["<p>hi</p><p>[thymer:G1]</p><p></p>", "G1"], ["<p>hi</p><p> [thymer:G1]</p>", "G1"], ["<p>hi<br>[thymer:G1]</p>", "G1"], ["hi<br/>[thymer:G1]", "G1"], ["[thymer:G1]", "G1"]]) {
      const t = s.seed(1, { description });
      const m = await remote.get(t);
      eq(m.markerGuid, guid, description);
      eq(m.task.description, description === "[thymer:G1]" ? "" : "hi", description);
    }
  });

  it("bj6.57: a list answer that is no array is a typed server error, null is an empty list", async () => {
    /** @param {unknown} e @param {RegExp} path */
    const server = (e, path) => (/** @type {Entry} */ x) => (x.method === "GET" && path.test(x.path) ? json(e) : undefined);
    const typed = (/** @type {any} */ e) => e.class === "server" && /not a list/.test(e.message);
    for (const bad of [{}, { items: [] }, "x", 7]) {
      let s = fakeServer({ onRequest: server(bad, /^\/projects$/) });
      await assert.rejects(make(s).remote.projects(), typed, JSON.stringify(bad));
      s = fakeServer({ onRequest: server(bad, /^\/tasks$/) });
      await assert.rejects(make(s).remote.list(1), typed, JSON.stringify(bad));
      await assert.rejects(make(s).remote.list(1, { since: fmt(1_800_000_000) }), typed, JSON.stringify(bad));
      s = fakeServer({ onRequest: server(bad, /^\/labels$/) });
      await assert.rejects(make(s).remote.create(1, task({ labels: ["x"] }), null), typed, JSON.stringify(bad));
    }
    const s = fakeServer({ onRequest: server(null, /^\/(projects|tasks)$/) });
    deep(await make(s).remote.projects(), []);
    deep((await make(s).remote.list(1)).tasks, []);
    deep((await make(s).remote.list(1, { since: fmt(1_800_000_000) })).tasks, []);
  });

  it("bj6.52: a server page of 20 with no total-pages header still lists everything", async () => {
    const projects = Array.from({ length: 35 }, (_, i) => ({ id: i + 1, title: `p${i + 1}` }));
    const onRequest = (/** @type {Entry} */ e) => (e.method === "GET" && e.path === "/projects" ? json(projects.slice((Number(e.search.get("page") ?? 1) - 1) * 20, Number(e.search.get("page") ?? 1) * 20)) : undefined);
    const s = fakeServer({ pageSize: 20, noHeaders: true, onRequest });
    seedMany(35, 1, s);
    const titles = Array.from({ length: 35 }, (_, i) => `l${i}`);
    s.seed(2, { labels: titles });
    const { remote } = make(s);
    eq((await remote.projects()).length, 35);
    const all = await remote.list(1);
    eq(all.tasks.length, 35);
    eq(all.onePage, false);
    eq((await remote.list(1, { since: fmt(1_700_000_000) })).tasks.length, 35);
    s.log.length = 0;
    await remote.create(1, task({ labels: [titles[34] ?? ""] }), null);
    eq(s.calls("PUT", /^\/labels$/).length, 0);
    eq(s.labelCount(), 35);
  });

  it("bj6.52: with the header present a short page is the last page, no extra request", async () => {
    const s = fakeServer({ pageSize: 20 });
    seedMany(5, 1, s);
    s.log.length = 0;
    const r = await make(s).remote.list(1);
    eq(r.tasks.length, 5);
    eq(r.onePage, true);
    eq(s.calls("GET", /^\/tasks$/).length, 1);
    s.log.length = 0;
    eq((await make(s).remote.list(1, { since: fmt(1_700_000_000) })).tasks.length, 5);
    eq(s.calls("GET", /^\/tasks$/).length, 1);
  });

  it("bj6.90: no total-pages header and a server that rejects the composite filter: a short incremental page ends the listing", async () => {
    const s = fakeServer({ noHeaders: true, composite: false });
    seedMany(3, 1, s);
    s.log.length = 0;
    const r = await make(s).remote.list(1, { since: fmt(1_700_000_000) });
    eq(r.tasks.length, 3);
    eq(r.needsFull, false);
    // HEAD sent 1 (count >= PAGE ended it); bj6.52 needs the next page (the server may clamp per_page): page, rejected composite, repeat; no full listing follows
    eq(s.calls("GET", /^\/tasks$/).length, 3);
  });

  it("bj6.117: one task, no header, composite filter rejected: needsFull is false", async () => {
    const s = fakeServer({ noHeaders: true, composite: false });
    seedMany(1, 1, s);
    const r = await make(s).remote.list(1, { since: fmt(1_700_000_000) });
    eq(r.tasks.length, 1);
    eq(r.needsFull, false);
  });

  it("bj6.117: a server that clamps pages to 20 with 25 tasks tied in one second: needsFull stays true, a repeating page still stops", async () => {
    const s = fakeServer({ pageSize: 20, noHeaders: true, composite: false, tick: 0 });
    seedMany(25, 1, s);
    s.log.length = 0;
    const r = await make(s).remote.list(1, { since: /** @type {string} */ (s.raw(1).updated) });
    eq(r.tasks.length, 20);
    eq(r.needsFull, true); // the 5 tasks past the clamp are unseen: only a full listing finds them
    eq(s.calls("GET", /^\/tasks$/).length, 3);
  });

  it("bj6.88: a task, create or label answer that is no object with an id is a typed server error", async () => {
    const typed = (/** @type {any} */ e) => e.class === "server" && typeof e.message === "string" && /not a /.test(e.message);
    /** @param {string} method @param {RegExp} path @param {unknown} body */
    const answer = (method, path, body) => (/** @type {Entry} */ x) => (x.method === method && path.test(x.path) ? json(body) : undefined);
    for (const bad of [{}, null, "s", [], { id: "7" }]) {
      const label = JSON.stringify(bad);
      let s = fakeServer({ onRequest: answer("GET", /^\/tasks\/1$/, bad) });
      const id = s.seed(1, { title: "a" });
      await assert.rejects(make(s).remote.get(id), typed, `get ${label}`);
      await assert.rejects(make(s).remote.update(id, { title: "b" }, task({ title: "a" })), typed, `update ${label}`);
      await assert.rejects(make(s).remote.park(id, "deleted"), typed, `park ${label}`);
      s = fakeServer({ onRequest: answer("PUT", /^\/projects\/1\/tasks$/, bad) });
      await assert.rejects(make(s).remote.create(1, task({ title: "n" }), null), typed, `create ${label}`);
      s = fakeServer({ onRequest: answer("PUT", /^\/labels$/, bad) });
      await assert.rejects(make(s).remote.create(1, task({ title: "n", labels: ["x"] }), null), typed, `labelId ${label}`);
    }
  });

  it("bj6.51: hostile tails after a token are read and rewritten in linear time", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    const hostile = ["<p>[thymer:a]" + "<p></p>".repeat(23000), "<p>[thymer:a]" + "<br>".repeat(40000), "[thymer:a]</p>".repeat(11000), "<p>[thymer:a]</p>" + " ".repeat(160000) + "x", "<p>[thymer:x]</p>".repeat(9000), "<p>&#91;thymer:x]</p>".repeat(7000), "<p>[thymer:x</p>".repeat(10000), "<p>" + " ".repeat(160000) + "x", "<br> ".repeat(30000) + "[thymer:a", "a [thymer:a]".repeat(13000), "<p>".repeat(50000) + "[thymer:a]x"];
    for (const description of hostile) {
      const id = s.seed(1, { description });
      let ms = performance.now();
      const r = await remote.get(id);
      ms = performance.now() - ms;
      assert.ok(ms < LIMIT_MS, `get took ${ms} ms on ${description.slice(0, 16)}...`);
      ms = performance.now();
      await remote.update(id, {}, r.task, "G");
      ms = performance.now() - ms;
      assert.ok(ms < LIMIT_MS, `update took ${ms} ms on ${description.slice(0, 16)}...`);
      ms = performance.now();
      await remote.park(id, "deleted");
      ms = performance.now() - ms;
      assert.ok(ms < LIMIT_MS, `park took ${ms} ms on ${description.slice(0, 16)}...`);
    }
  });
});

// ---------------------------------------------------------------- round F

describe("Vikunja adapter: round F", () => {
  it("bj6.201: update and park given the pair's project write nothing to a task of another project", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    const id = s.seed(1, { title: "a", labels: ["x"] });
    const r = await remote.get(id);
    s.move(id, 2);
    s.log.length = 0;
    eq(await remote.update(id, { title: "b" }, r.task, undefined, 1), "stale");
    eq(await remote.update(id, {}, r.task, "G1", 1), "stale");
    await remote.park(id, "deleted", 1);
    await remote.park(id, null, 1);
    deep(s.log.map((e) => e.method), ["GET", "GET", "GET", "GET"]);
    eq(await remote.update(id, { title: "b" }, r.task, undefined, 2), "done");
    await remote.park(id, "moved", 2);
    deep(s.labelTitles(id), ["thymer-moved", "x"]);
  });

  it("bj6.239: remove given the pair's project deletes no task of another project, at the cost of one GET", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    const id = s.seed(1, {});
    s.move(id, 2);
    s.log.length = 0;
    eq(await remote.remove(id, 1), "stale");
    deep(s.log.map((e) => e.method), ["GET"]);
    assert.ok(s.raw(id), "the other project's task is still there");
    s.log.length = 0;
    eq(await remote.remove(id, 2), "done");
    deep(s.log.map((e) => e.method), ["GET", "DELETE"]);
    eq(s.raw(id), undefined);
    eq(await remote.remove(id, 2), "done", "bj6.149: a task already gone is done");
  });

  it("bj6.207: a page that repeats while the header promises more is an incomplete-listing error", async () => {
    const task = { id: 1, project_id: 1, title: "t", updated: fmt(1_800_000_000) };
    const onRequest = (/** @type {Entry} */ e) => (e.method === "GET" && ["/tasks", "/projects", "/labels"].includes(e.path)
      ? json([e.path === "/tasks" ? task : { id: 1, title: "one" }], 200, { "x-pagination-total-pages": "2" }) : undefined);
    const { remote } = make(fakeServer({ onRequest }));
    const incomplete = (/** @type {any} */ e) => e.class === "server" && /incomplete/.test(e.message);
    await assert.rejects(remote.projects(), incomplete);
    await assert.rejects(remote.list(1), incomplete);
    await assert.rejects(remote.create(1, taskOf({ title: "n", labels: ["x"] }), null), incomplete);
    eq((await remote.list(1, { since: fmt(1_700_000_000) })).needsFull, true); // the engine's full listing then throws
  });

  it("bj6.208: a list entry that is no object with a numeric id is a typed server error", async () => {
    for (const bad of [null, 7, "x", [], {}, { id: "7" }]) {
      const onRequest = (/** @type {Entry} */ e) => (e.method === "GET" && ["/tasks", "/projects", "/labels"].includes(e.path) ? json([bad]) : undefined);
      const { remote } = make(fakeServer({ onRequest }));
      const typed = (/** @type {any} */ e) => e.class === "server" && /not a list/.test(e.message);
      const label = JSON.stringify(bad);
      await assert.rejects(remote.projects(), typed, `projects ${label}`);
      await assert.rejects(remote.list(1), typed, `list ${label}`);
      await assert.rejects(remote.list(1, { since: fmt(1_700_000_000) }), typed, `since ${label}`);
      await assert.rejects(remote.create(1, taskOf({ title: "n", labels: ["x"] }), null), typed, `labels ${label}`);
    }
  });

  it("bj6.238: a label or project row with no title is a typed server error", async () => {
    for (const bad of [{ id: 1 }, { id: 1, title: null }, { id: 1, title: 7 }]) {
      const onRequest = (/** @type {Entry} */ e) => (e.method === "GET" && ["/projects", "/labels"].includes(e.path) ? json([bad, { id: 2, title: "b" }]) : undefined);
      const { remote } = make(fakeServer({ onRequest }));
      const typed = (/** @type {any} */ e) => e.class === "server" && /not a list/.test(e.message);
      await assert.rejects(remote.projects(), typed, `projects ${JSON.stringify(bad)}`);
      await assert.rejects(remote.create(1, taskOf({ title: "n", labels: ["x"] }), null), typed, `labels ${JSON.stringify(bad)}`);
    }
  });

  it("bj6.238: a malformed label or parent nested in a task is a typed server error, listed or read alone", async () => {
    const parents = (/** @type {unknown} */ x) => ({ related_tasks: { parenttask: x } });
    for (const over of [{ labels: [null] }, { labels: [{ id: 1 }] }, { labels: [{ title: "x" }] }, { labels: "x" }, parents([null]), parents([{}]), parents("x")]) {
      const bad = { id: 1, project_id: 1, title: "t", updated: fmt(1_800_000_000), ...over };
      const onRequest = (/** @type {Entry} */ e) => (e.method !== "GET" ? undefined : e.path === "/tasks" ? json([bad]) : e.path === "/tasks/1" ? json(bad) : undefined);
      const { remote } = make(fakeServer({ onRequest }));
      const typed = (/** @type {any} */ e) => e.class === "server" && /not a /.test(e.message);
      const label = JSON.stringify(over);
      await assert.rejects(remote.list(1), typed, `list ${label}`);
      await assert.rejects(remote.list(1, { since: fmt(1_700_000_000) }), typed, `since ${label}`);
      await assert.rejects(remote.get(1), typed, `get ${label}`);
      await assert.rejects(remote.update(1, { title: "b" }, task({ title: "t" })), typed, `update ${label}`);
      await assert.rejects(remote.park(1, "moved"), typed, `park ${label}`);
    }
  });

  it("bj6.213: remotes that share a pace object start their requests 334 ms apart, overlapping ones too", async () => {
    const s = fakeServer();
    let t = 0;
    /** @type {number[]} */ const at = [];
    const pace = {};
    const open = () => createRemote({
      baseUrl: BASE, token: TOKEN, pace, now: () => t,
      sleep: (ms) => {
        const end = t + ms;
        return new Promise((r) => setTimeout(() => r(void (t = Math.max(t, end))), ms / 100)); // real timers keep the wake order
      },
      fetch: /** @type {typeof fetch} */ ((u, i) => (at.push(t), s.fetch(u, i))),
    });
    await Promise.all([open().projects(), open().projects(), open().projects()]);
    deep(at, Array.from({ length: 6 }, (_, i) => i * MIN_GAP_MS)); // 2 pages each: this server sends no page count for /projects
  });
});

// ---------------------------------------------------------------- round G

describe("Vikunja adapter: round G", () => {
  it("bj6.276: a label marker moves to the description before the label goes", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    const id = s.seed(1, { description: "<p>hi</p>", labels: ["thymer-sync:GC", "x"] });
    await remote.update(id, {}, (await remote.get(id)).task, "GC");
    eq((await remote.get(id)).markerGuid, "GC");
    eq(s.raw(id).description, "<p>hi</p><p>[thymer:GC]</p>");
    deep(s.labelTitles(id), ["x"]);
    const there = s.seed(1, { description: "<p>hi</p><p>[thymer:GD]</p>", labels: ["thymer-sync:GD"] });
    s.log.length = 0;
    await remote.update(there, {}, (await remote.get(there)).task, "GD");
    eq(s.calls("POST", /^\/tasks\/\d+$/).length, 0, "a token already there is not written again");
  });

  it("bj6.283: a label with combining marks is a label", async () => {
    const s = fakeServer();
    const id = s.seed(1, { labels: ["हि"] });
    deep((await make(s).remote.get(id)).task.labels, ["हि"]);
  });

  it("bj6.335: parking rewrites the old marker escape, so a later editor save makes no marker", async () => {
    for (const old of ["&#91;thymer:x]", "&#0091;thymer:x]", "&#91;THYMER:x]"]) {
      const s = fakeServer();
      const { remote } = make(s);
      const id = s.seed(1, { description: `<p>${old}</p><p>[thymer:G]</p>` });
      eq(await remote.park(id, "deleted"), "done");
      assert.ok(!/&#0*91;/.test(String(s.raw(id).description)), old);
      s.raw(id).description = String(s.raw(id).description).replace(/&#0*91;/g, "["); // the web editor decodes on save
      eq((await remote.get(id)).markerGuid, null, old);
    }
  });

  it("bj6.293: an empty page with more promised asks for a full listing", async () => {
    const s = fakeServer({ onRequest: (e) => (e.path === "/tasks" ? json([], 200, { "x-pagination-total-pages": "2" }) : undefined) });
    eq((await make(s).remote.list(1, { since: fmt(1_700_000_000) })).needsFull, true);
  });

  it("bj6.298: an address in angle brackets stays", () => {
    eq(htmlToText("<p>write to <bob@example.com> now</p>"), "write to <bob@example.com> now");
    eq(htmlToText("to <bob@example.com>,\n\tnow"), "to <bob@example.com>,\n\tnow", "no tag: plain text");
    eq(htmlToText("<p>see <https://x.org/x> now</p>"), "see <https://x.org/x> now");
    eq(htmlToText("see <https://x.org/x>,\n\tnow"), "see <https://x.org/x>,\n\tnow", "no tag: plain text");
  });

  describe("7gj: a Thymer description edit keeps what plain text cannot hold", () => {
    const RICH = '<h2>Plan</h2><p>See <a href="https://x.example/doc">the doc</a></p><ul data-type="taskList"><li data-checked="true" data-type="taskItem"><label><input type="checkbox" checked></label><div><p>buy milk</p></div></li></ul><p><img src="https://x.example/i.png"></p>';
    /** @param {string} html @param {(text: string) => string} edit @param {{ force?: boolean, extra?: Partial<Task>, marker?: string }} [o] */
    const write = async (html, edit, o = {}) => {
      const s = fakeServer();
      const { remote } = make(s);
      const id = s.seed(1, { title: "T", description: html });
      const before = await remote.get(id);
      const text = edit(before.task.description);
      const res = await remote.update(id, { description: text, ...o.extra }, before.task, o.marker, 1, o.force);
      const after = await remote.get(id);
      return { res, html: String(s.raw(id).description), after, text, posts: s.calls("POST", /^\/tasks\/\d+$/).length };
    };

    it("a line added after the rich blocks keeps every block byte for byte", async () => {
      const r = await write(RICH, (t) => `${t}\nnew line`);
      const at = RICH.indexOf("<p><img"); // next to the last line's block: past the image it would read as a blank line
      deep([r.res, r.html, r.after.task.description], ["done", `${RICH.slice(0, at)}<p>new line</p>${RICH.slice(at)}`, r.text]);
    });

    it("an edit of a plain paragraph between rich blocks rewrites that paragraph only", async () => {
      const html = `<h2>Plan</h2><p>old</p>\n<p>keep</p><ul><li><p><a href="u">x</a></p></li></ul>`;
      const r = await write(html, (t) => t.replace("old", "new & <b>"));
      deep([r.res, r.html, r.after.task.description], ["done", `<h2>Plan</h2><p>new &amp; &lt;b&gt;</p>\n<p>keep</p><ul><li><p><a href="u">x</a></p></li></ul>`, r.text]);
    });

    it("an edit inside a rich block is refused: the description stays, every other field is written", async () => {
      const r = await write(RICH, (t) => t.replace("the doc", "a doc"), { extra: { title: "T2" } });
      deep([r.res, r.html, r.after.task.title], ["refused", RICH, "T2"]);
    });

    it("forced (the user picked Thymer), only the edited block loses its markup", async () => {
      const r = await write(RICH, (t) => t.replace("the doc", "a doc"), { force: true });
      eq(r.res, "done");
      eq(r.html, RICH.replace('<p>See <a href="https://x.example/doc">the doc</a></p>', "<p>See a doc</p>"));
      eq(r.after.task.description, r.text);
    });

    it("a stored text with no tag is written anew", async () => {
      const r = await write("plain\nlines", (t) => `${t}\nmore`);
      deep([r.res, r.html], ["done", "<p>plain</p><p>lines</p><p>more</p>"]);
    });

    it("no-break spaces, CRLF, entities, an empty paragraph and the marker paragraph", async () => {
      const html = `<h1>H</h1>\r\n<p>a&nbsp;b &amp; c</p><p></p><p>x</p><p>[thymer:g1]</p>`;
      const r = await write(html, (t) => t.replace("x", "y"));
      deep([r.res, r.after.task.description, r.after.markerGuid], ["done", r.text, "g1"]);
      assert.ok(r.html.startsWith(`<h1>H</h1>\r\n<p>a&nbsp;b &amp; c</p><p></p><p>y</p>`), r.html);
      const blank = await write(html, (t) => t.replace("\n\nx", "\n\n\nx")); // one more blank line
      deep([blank.res, blank.after.task.description], ["done", blank.text]);
      assert.ok(blank.html.startsWith("<h1>H</h1>\r\n"), blank.html);
    });

    it("the next read equals the written text: an idle run writes nothing", async () => {
      for (const [html, edit] of /** @type {Array<[string, (t: string) => string]>} */ ([[RICH, (t) => `${t}\nz`], ["<p>a</p><blockquote><p>q</p></blockquote>", (t) => `b\n${t}`]])) {
        const r = await write(html, edit);
        eq(r.res, "done");
        eq(r.after.task.description, r.text);
      }
    });

    it("property: an unchanged text never writes the description, and a rich block never goes without force", async () => {
      const rich = ['<h3>H</h3>', '<p>x <a href="l">link</a></p>', '<ul data-type="taskList"><li data-checked="false"><p>t</p></li></ul>', '<p><img src="i"></p>', "<pre><code>c  d</code></pre>", "<blockquote><p>q</p></blockquote>", "<hr>"];
      let seed = 7;
      const rnd = (/** @type {number} */ n) => ((seed ^= seed << 13), (seed ^= seed >>> 17), (seed ^= seed << 5), (seed >>> 0) % n); // xorshift32
      const seen = { same: 0, refused: 0, done: 0 };
      for (let k = 0; k < 300; k++) {
        const blocks = Array.from({ length: 1 + rnd(6) }, () => (rnd(2) ? /** @type {string} */ (rich[rnd(rich.length)]) : `<p>${["a", "b &amp; c", "", "d&nbsp;e"][rnd(4)]}</p>`));
        const html = blocks.join(rnd(3) ? "" : "\n");
        const s = fakeServer();
        const { remote } = make(s);
        const id = s.seed(1, { title: "T", description: html });
        const before = await remote.get(id);
        const lines = before.task.description ? before.task.description.split("\n") : [];
        const edits = [(/** @type {string[]} */ l) => l, (/** @type {string[]} */ l) => [...l, "n"], (/** @type {string[]} */ l) => ["n", ...l], (/** @type {string[]} */ l) => l.map((x, i) => (i === rnd(l.length) ? `${x}!` : x)), (/** @type {string[]} */ l) => l.filter((_, i) => i !== rnd(l.length))];
        const text = normalize({ description: (/** @type {(l: string[]) => string[]} */ (edits[rnd(edits.length)]))(lines).join("\n") }).description;
        const res = await remote.update(id, { description: text }, before.task, undefined, 1);
        const after = String(s.raw(id).description);
        seen[text === before.task.description ? "same" : res === "refused" ? "refused" : "done"]++;
        if (text === before.task.description) eq(after, html, `unchanged text, html ${html}`);
        else if (res === "refused") eq(after, html, `refused, html ${html}`);
        else {
          eq((await remote.get(id)).task.description, text, `read back, html ${html}`);
          for (const b of blocks) if (!/^<p>[^<]*<\/p>$/.test(b)) assert.ok(after.includes(b), `rich block ${b} kept, html ${html} -> ${after}`);
        }
      }
      assert.ok(seen.same > 20 && seen.refused > 20 && seen.done > 20, JSON.stringify(seen)); // each outcome is tried
    });
  });

  it("mc5: a text with no tag decodes its entities, as one with tags does", () => {
    eq(htmlToText("Tom &amp; Jerry"), "Tom & Jerry");
    eq(htmlToText("<p>Tom &amp; Jerry</p>"), "Tom & Jerry");
    eq(htmlToText("a &lt; b\r\n&#169; c"), "a < b\n© c");
  });

  it("bj6.298: table cells stay apart", () => {
    eq(htmlToText("<table><tr><th>a</th><td>b</td></tr></table>"), "a\nb");
  });

  it("bj6.298: removing a br marker keeps the paragraph closed", async () => {
    const s = fakeServer();
    const { remote } = make(s);
    const id = s.seed(1, { description: "<p>hi<br>[thymer:G]</p>" });
    await remote.update(id, {}, (await remote.get(id)).task, null);
    eq(s.raw(id).description, "<p>hi</p>");
  });

  it("bj6.301: normalizeBaseUrl gives the one normal form of an address", () => {
    eq(normalizeBaseUrl("HTTPS://Example.COM/v/?q=1#h"), "https://example.com/v");
    assert.throws(() => normalizeBaseUrl("http://example.com"), (/** @type {any} */ e) => e.class === "insecure");
  });

  it("bj6.313: remotes that share pace ask the composite filter once", async () => {
    const s = fakeServer({ composite: false });
    seedMany(60, 1, s);
    const pace = {};
    const asked = () => s.log.filter((e) => e.search.get("filter")?.includes("||")).length;
    const list = (/** @type {string} */ baseUrl) => make(s, { baseUrl, extra: { pace } }).remote.list(1, { since: fmt(1_700_000_000) });
    eq((await list(BASE)).tasks.length, 60);
    eq((await list(BASE)).tasks.length, 60);
    eq(asked(), 1);
    await list("http://127.0.0.1:3456");
    eq(asked(), 2, "another address is asked again");
  });

  it("bj6.324: HTML 4 named entities decode, case-sensitive, unknown ones stay", () => {
    eq(ENTITY.size, 253);
    eq(htmlToText("<p>&mdash; &eacute; &Eacute; &hellip; &euro; &NBSP; &check;</p>"), "— é É … €   &check;");
  });

  it("bj6.324: a user line [thymer:x] survives an editor save and is no marker", async () => {
    const s = fakeServer();
    // The editor is a DOM: every entity decodes on load, only & < > are escaped on save.
    const saved = textToHtml("a\n[thymer:x]")
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const r = await make(s).remote.get(s.seed(1, { description: saved }));
    eq(r.markerGuid, null);
    eq(r.task.description, "a\n[thymer:x]");
  });
});

// ---------------------------------------------------------------- the request budget

describe("G10: request counts match each row of the budget table", () => {
  /** A linked pair of `n` tasks over the real adapter. `requests` runs one sync on a new remote (one per run, as in the plugin)
   * and returns the number of `fetch` calls it made. @param {number} n @param {ServerOpts} [o] */
  async function linked(n, o = {}, /** @type {"flag" | "delete"} */ deleteMode = "flag") {
    const s = fakeServer({ pageSize: 5, ...o });
    const store = fakeStore();
    /** @type {import("../src/engine.js").Pair} */
    const pair = { id: "p1", collectionGuid: "C1", projectId: 1, deleteMode, prefer: "none", active: true };
    await store.ensureRecords(pair, { activate: true });
    await store.clearRebuild(pair);
    await store.setServer(pair, BASE);
    const target = store.addRecord("C1");
    const guids = Array.from({ length: n }, (_, i) => {
      const t = task({ title: `T${i}`, labels: ["known"] });
      const guid = store.seed(target, t);
      const id = s.seed(1, { title: t.title, labels: t.labels, description: `<p>[thymer:${guid}]</p>` });
      store.pokeMeta(guid, { v: 1, vikunjaId: id, base: t });
      return guid;
    });
    const config = { baseUrl: BASE, intervalMinutes: 5, fullMinutes: 60, pairs: [pair] };
    const deps = { store, cache: newCache(), instance: "A", now: () => 1_800_000_000_000, sleep: async () => {}, config, authBaseUrl: BASE };
    /** @param {"full" | "incremental"} kind */
    const requests = async (kind) => {
      const { remote, clock } = make(s);
      const r = await sync(pair, { ...deps, remote }, { mode: "apply", kind, allowInitialMatch: false, confirmBreaker: false });
      eq(r.halted, undefined);
      return clock.at.length;
    };
    await requests("full");
    return { s, store, target, guids, requests };
  }

  it("G10: idle runs, update rows and create rows, counted at fetch", async () => {
    const { store, target, guids, requests } = await linked(12);
    eq(await requests("full"), 3); // ceil(12 / 5)
    eq(await requests("incremental"), 1);
    const [a = "", b = "", c = "", d = ""] = guids;
    store.edit(a, { title: "x" });
    // each write to an assumed task (not listed since the watermark) also reads it once (bj6.38)
    eq(await requests("incremental"), 1 + 1 + 2); // list + 1 read of the task + 1 update (read, POST)
    store.edit(b, { labels: ["known", "z"] });
    eq(await requests("incremental"), 1 + 1 + 1 + 1 + 1 + 1); // list + read of the task + the update's read (labels only: no POST) + label list + 1 new label + bulk labels
    store.edit(b, { labels: ["known"] });
    await requests("incremental");
    store.reparent(c, a);
    eq(await requests("incremental"), 1 + 1 + 1 + 1); // list + read of the task + the update's read + parent (no old parent)
    store.reparent(c, b);
    eq(await requests("incremental"), 1 + 1 + 2); // list + the update's read + remove the old parent + add the new one (c is listed)
    store.seed(target, task({ title: "new" }));
    eq(await requests("incremental"), 1 + 1); // list + create
    store.seed(target, task({ title: "new2", labels: ["known"] }), { parentGuid: d });
    eq(await requests("incremental"), 1 + 1 + 1 + 1 + 1); // list + create + label list + bulk labels + parent
    await requests("full");
    store.resetCounters();
    eq(await requests("full"), 3); // settled again: ceil(14 / 5) lists, no write
    eq(store.writes, 0);
  });

  it("G10: delete row - 1 read + 1 delete, + 1 lookup when the run did not list the task (bj6.259)", async () => {
    const { s, store, guids, requests } = await linked(12, {}, "delete");
    store.deleteLine(/** @type {string} */ (guids[0]));
    s.log.length = 0;
    eq(await requests("incremental"), 1 + 1 + 1 + 1); // list + lookup + read + delete
    deep(s.log.map((e) => e.method), ["GET", "GET", "GET", "DELETE"]);
  });

  it("G10: with no total-pages header (CORS hides it) each listing costs one more, empty, page", async () => {
    const { requests } = await linked(1, { noHeaders: true });
    eq(await requests("full"), 1 + 1);
    eq(await requests("incremental"), 1 + 1);
  });
});

// ---------------------------------------------------------------- the shared contract

remoteContract("Vikunja adapter", async () => ({ remote: make(fakeServer()).remote, projectId: 1 }));
