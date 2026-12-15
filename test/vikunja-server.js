// @ts-check
// The one in-memory Vikunja behind `fetch`, for the adapter tests and the engine tests over the real adapter
// (thymer-todo-pzr).

/**
 * @typedef {{ id: number, title: string }} Label
 * @typedef {{ method: string, path: string, search: URLSearchParams, headers: Headers, init: RequestInit, body: any, url: string }} Entry
 * @typedef {{ pageSize?: number, composite?: boolean, tick?: number, version?: string, noHeaders?: boolean,
 *   latency?: boolean, onRequest?: (e: Entry, n: number) => Response | undefined | Promise<Response | undefined> }} ServerOpts
 */

export const ZERO = "0001-01-01T00:00:00Z";

/** @param {number} s epoch seconds @returns {string} second precision with a +02:00 offset, as the server writes it */
export const fmt = (s) => new Date((s + 7200) * 1000).toISOString().replace(/\.\d+Z$/, "+02:00");

/** @param {unknown} body @param {number} [status] @param {Record<string, string>} [headers] */
export const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** An in-memory Vikunja, reached only through `fetch`. @param {ServerOpts} [o] */
export function fakeServer(o = {}) {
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
    // assignees: null, as Vikunja answers for a task without assignees
    const t = { id: nextId++, project_id: projectId, ...defaults(), labels: null, assignees: null, attachments: null, related_tasks: {}, updated: "", ...rest };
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
      // the other task must exist too (Vikunja task_relation.go: lockTasks)
      if (!t || !tasks.get(body.other_task_id)) return json({ message: "no" }, 404);
      (t.related_tasks[body.relation_kind] ??= []).push({ id: body.other_task_id, project_id: tasks.get(body.other_task_id).project_id });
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
    /** Another user deletes the task. @param {number} id */ remove: (id) => void tasks.delete(id),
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
