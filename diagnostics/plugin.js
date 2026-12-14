/**
 * Vikunja Sync diagnostics (Milestone 0). Plain JavaScript, no import/export:
 * paste into Thymer's Custom Code field. All output goes as lines into the
 * record titled VS-Diag in the test collection (mobile has no console).
 *
 * Probe tasks fill PROBES (keyed by question ID) and CLEANERS (keyed by object
 * kind). A probe is { auto: boolean, run(ctx), steps: [{ say, check(ctx) }] }.
 * run() returns { outcome: "pass"|"fail"|"untested", observed: string }.
 */

// Records expose guid as a property; collections and plugins use getGuid().
const gid = (x) => (typeof x.getGuid === "function" ? x.getGuid() : x.guid);
const DIAG_TITLE = "VS-Diag";
const STORE_KEY = "davdittrich.vikunja-sync.diag";
const STATE_PREFIX = "VS-STATE ";
const QUESTIONS = ["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q10", "Q11", "Q12", "Q13", "Q14", "Q15"];

// Most Vikunja requests each probe may send (measured 2026-12-12 with pacing at 3 per second, plus margin).
// "start" refuses to run until custom.maxRequests covers the sum: the author approves the load by setting it.
const BUDGET = { Q1: 5, Q5: 12, Q6: 10, Q7: 230, Q8: 14, Q10: 45, Q11: 14, Q12: 8, fixtures: 120 };
const plannedRequests = (qs) => qs.reduce((n, q) => n + (BUDGET[q] || 0), 0);
function checkBudget(need, approved) {
	if (!(approved >= need)) throw new Error("Refused: this needs up to " + need + " Vikunja requests. Set custom.maxRequests to " + need + " or more to approve it.");
}
function checkRequestCap(count, cap) {
	if (cap && count > cap) throw new Error("Request cap " + cap + " reached: stopped before request " + count + ".");
}

// Filled by M0-2 (Vikunja), M0-3 (Thymer) and M0-4 (fixtures).
const PROBES = {};
const FIXTURES = {};

// Object kinds recorded in state.objects as { kind, id, ... }. Each cleaner
// deletes one object and answers whether a lookup still finds it.
const CLEANERS = {
	"vikunja-task": {
		del: (ctx, o) => ctx.vk("DELETE", "/api/v1/tasks/" + o.id),
		exists: async (ctx, o) => (await ctx.vk("GET", "/api/v1/tasks/" + o.id)).status !== 404,
	},
	"vikunja-project": {
		del: (ctx, o) => ctx.vk("DELETE", "/api/v1/projects/" + o.id),
		exists: async (ctx, o) => (await ctx.vk("GET", "/api/v1/projects/" + o.id)).status !== 404,
	},
	"vikunja-label": {
		del: (ctx, o) => ctx.vk("DELETE", "/api/v1/labels/" + o.id),
		// Vikunja answers 403, not 404, for a deleted label: look it up in the label list.
		exists: async (ctx, o) => {
			for (let page = 1; page <= 10; page++) {
				const r = await ctx.vk("GET", "/api/v1/labels?per_page=50&page=" + page);
				if (!r.ok) throw new Error("label lookup -> HTTP " + r.status);
				if (!Array.isArray(r.json)) throw new Error("label lookup -> body is no list");
				if (!r.json.length) return false;
				if (r.json.some((l) => l.id === o.id)) return true;
				if (r.json.length < 50) return false;
			}
			throw new Error("label lookup -> not found in 10 pages; the label stays tracked");
		},
	},
	"thymer-record": {
		del: async (ctx, o) => {
			const r = await ctx.findRecord(o.id);
			if (r) r.trash();
		},
		exists: async (ctx, o) => !!(await ctx.findRecord(o.id)),
	},
	"thymer-line": {
		del: async (ctx, o) => {
			const l = await ctx.findLine(o.recordGuid, o.id);
			if (l) await l.delete();
		},
		exists: async (ctx, o) => !!(await ctx.findLine(o.recordGuid, o.id)),
	},
};

// ---- Vikunja probes (M0-2) ------------------------------------------------
// Each tried endpoint and its status code is written to VS-Diag. Nothing about
// endpoint semantics is assumed: every answer below is an observation.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function must(r, what) {
	if (!r.ok) throw new Error(what + " -> HTTP " + r.status + (r.json && r.json.message ? " " + r.json.message : ""));
	return r;
}

async function logged(ctx, method, path, body) {
	const r = await ctx.vk(method, path, body);
	await ctx.writeLine("HTTP " + method + " " + path + " -> " + r.status);
	return r;
}

async function ensureProject(ctx, title) {
	const st = ctx.state();
	const key = "project." + title;
	if (st.notes[key]) return st.notes[key];
	const r = await must(await logged(ctx, "PUT", "/api/v1/projects", { title }), "create project " + title);
	ctx.trackQuiet({ kind: "vikunja-project", id: r.json.id });
	st.notes[key] = r.json.id;
	await ctx.saveState(st);
	return r.json.id;
}

// Labels are global, so no project delete removes a lost one: persist each as soon as it exists (bj6.217).
async function makeLabel(ctx, title) {
	const r = await must(await ctx.vk("PUT", "/api/v1/labels", { title }), "create label");
	ctx.trackQuiet({ kind: "vikunja-label", id: r.json.id });
	await ctx.saveState(ctx.state());
	return r.json.id;
}

async function makeTask(ctx, projectId, fields) {
	const r = await must(await ctx.vk("PUT", "/api/v1/projects/" + projectId + "/tasks", fields), "create task");
	ctx.trackQuiet({ kind: "vikunja-task", id: r.json.id });
	return r.json;
}

const getTask = async (ctx, id) => (await must(await ctx.vk("GET", "/api/v1/tasks/" + id), "get task " + id)).json;
const setTask = async (ctx, id, fields) =>
	(await must(await ctx.vk("POST", "/api/v1/tasks/" + id, fields), "update task " + id)).json;
const SMALL = "VS-Diag-S"; // project for the small probes; Q7 has its own A and B

// Q1: plain fetch reaches Vikunja; control: an unrelated public endpoint.
PROBES.Q1 = {
	auto: true,
	async run(ctx) {
		const where = "origin " + location.origin + "; " + navigator.userAgent;
		let control = false;
		try {
			control = (await fetch("https://api.github.com/zen", { signal: AbortSignal.timeout(20_000) })).ok;
		} catch (_) {}
		let info = null;
		let infoErr = "";
		try {
			info = await ctx.vk("GET", "/api/v1/info");
			if (info.json && info.json.version) ctx.state().notes.testedVersion = info.json.version;
		} catch (e) {
			infoErr = String(e && e.message ? e.message : e);
		}
		let projects = null;
		try {
			projects = await ctx.vk("GET", "/api/v1/projects");
		} catch (e) {
			infoErr += " projects: " + (e && e.message ? e.message : e);
		}
		const ok = info && info.ok && projects && projects.ok;
		const text = "control " + (control ? "ok" : "failed") + "; /info " + (info ? info.status : "network error") +
			" version " + (info && info.json ? info.json.version : "?") + "; project list " +
			(projects ? projects.status : "network error") + "; " + where + (infoErr ? "; " + infoErr : "");
		if (ok) return { outcome: "pass", observed: text };
		return { outcome: control ? "fail" : "untested", observed: text + (control ? " (platform unsupported)" : " (control failed: no network?)") };
	},
};

// Q5: does an update that sends only the title reset the other fields?
PROBES.Q5 = {
	auto: true,
	async run(ctx) {
		const pid = await ensureProject(ctx, SMALL);
		try {
			const t = await makeTask(ctx, pid, { title: "vs5", priority: 3, description: "<p>keep</p>", due_date: "2026-07-15T12:00:00Z", done: false });
			const before = await getTask(ctx, t.id);
			if (before.priority !== 3) return { outcome: "untested", observed: "control failed: priority before update is " + before.priority };
			const upd = (await must(await logged(ctx, "POST", "/api/v1/tasks/" + t.id, { title: "vs5-renamed" }), "title-only update")).json;
			const after = await getTask(ctx, t.id);
			const fields = ["priority", "description", "due_date", "done"];
			const reset = fields.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
			return {
				outcome: after.title === "vs5-renamed" ? "pass" : "fail",
				observed: "priority before 3, after " + after.priority + "; reset by title-only update: " + (reset.length ? reset.join(",") : "none") +
					"; response priority " + upd.priority,
			};
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
};

// Q6: marker forms against the Vikunja web editor (manual edit, then check).
const MARK = { comment: "<!-- vs:link-q6a -->", token: "vs:link-q6b" };
PROBES.Q6 = {
	auto: true,
	async run(ctx) {
		const pid = await ensureProject(ctx, SMALL);
		try {
			const a = await makeTask(ctx, pid, { title: "vs6-comment", description: "<p>text</p>" + MARK.comment });
			const b = await makeTask(ctx, pid, { title: "vs6-token", description: "<p>text</p><p>" + MARK.token + "</p>" });
			const ra = await getTask(ctx, a.id);
			const rb = await getTask(ctx, b.id);
			const st = ctx.state();
			st.notes.Q6 = { a: a.id, b: b.id };
			return {
				outcome: ra.description.includes(MARK.comment) && rb.description.includes(MARK.token) ? "pass" : "untested",
				observed: "setup: both markers read back before the edit = " + (ra.description.includes(MARK.comment) && rb.description.includes(MARK.token)) + "; manual edit pending",
			};
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
	steps: [
		{
			say: "In the Vikunja web UI open the tasks vs6-comment and vs6-token, add a word to each description, and save each.",
			async check(ctx) {
				const n = ctx.state().notes.Q6;
				const ra = await getTask(ctx, n.a);
				const rb = await getTask(ctx, n.b);
				const c = ra.description.includes("vs:link-q6a");
				const t = rb.description.includes(MARK.token);
				const first = c ? "hidden comment" : t ? "last-line token" : "label";
				return { outcome: "pass", observed: "survives the editor: comment " + c + ", token " + t + "; first surviving form: " + first };
			},
		},
	],
};

const PAD = (n) => String(n).padStart(3, "0");
async function listAll(ctx, base) {
	const sep = base.includes("?") ? "&" : "?";
	let tasks = [];
	let first = null;
	let status = 0;
	let pages = "";
	for (let page = 1; page <= 20; page++) {
		const r = await ctx.vk("GET", base + sep + "per_page=50&page=" + page);
		status = r.status;
		if (!r.ok || !Array.isArray(r.json)) break;
		if (page === 1) {
			first = r.json.length;
			pages = r.headers.get("x-pagination-total-pages") || "";
		}
		if (!r.json.length) break;
		tasks = tasks.concat(r.json);
		if (r.json.length < first) break;
	}
	return { tasks, status, firstLen: first, totalPages: pages };
}

// Q7: endpoints, view lookup, paging, sorting, filters, parity, moved/deleted tasks.
PROBES.Q7 = {
	auto: true,
	async run(ctx) {
		const out = [];
		try {
			const A = await ensureProject(ctx, "VS-Diag-A");
			const B = await ensureProject(ctx, "VS-Diag-B");
			const labels = [];
			for (let i = 1; i <= 5; i++) labels.push(await makeLabel(ctx, "vs7-label-" + i));
			const ids = [];
			for (let i = 0; i < 60; i++) ids.push((await makeTask(ctx, A, { title: "vs7-" + PAD(i) })).id);
			await ctx.saveState(ctx.state());
			for (let i = 0; i < 10; i++) await setTask(ctx, ids[i], { title: "vs7-" + PAD(i), done: true });
			for (let i = 0; i < 5; i++) await must(await ctx.vk("PUT", "/api/v1/tasks/" + ids[10 + i] + "/labels", { label_id: labels[i] }), "label task");
			for (const k of [20, 22]) {
				await must(await ctx.vk("PUT", "/api/v1/tasks/" + ids[k] + "/relations", { other_task_id: ids[k + 1], relation_kind: "subtask" }), "relation");
			}
			// The bulk call may overload the server: it runs only when the author sets custom.allowBulk to true in plugin.json.
			const BULK_APPROVED = ctx.inputs.allowBulk === true;
			if (BULK_APPROVED) {
				const bulk = await logged(ctx, "POST", "/api/v1/tasks/bulk", { task_ids: ids.slice(30, 58), fields: ["priority"], values: { priority: 2 } });
				out.push("bulk update " + bulk.status);
			} else out.push("bulk update skipped (not approved): no forced same-second tie group");
			const moved = ids[58];
			const gone = ids[59];
			await setTask(ctx, moved, { title: "vs7-" + PAD(58), project_id: B });
			await must(await ctx.vk("DELETE", "/api/v1/tasks/" + gone), "delete task");
			const expected = 58;

			const views = await logged(ctx, "GET", "/api/v1/projects/" + A + "/views");
			const view = views.ok && Array.isArray(views.json) ? views.json.find((v) => v.view_kind === "list") || views.json[0] : null;
			out.push("view " + (view ? view.id + " (" + view.view_kind + ")" : "not found"));
			const enc = encodeURIComponent;
			const mkPath = (root, withProject) => (extra, sort) => {
				const parts = (withProject ? ["project = " + A] : []).concat(extra ? [extra] : []);
				const qs = [];
				if (parts.length) qs.push("filter=" + enc(parts.join(" && ")));
				if (sort) qs.push("sort_by=updated", "order_by=asc");
				return root + (qs.length ? "?" + qs.join("&") : "");
			};
			const cands = [];
			if (view) cands.push(mkPath("/api/v1/projects/" + A + "/views/" + view.id + "/tasks", false));
			cands.push(mkPath("/api/v1/tasks/all", true), mkPath("/api/v1/tasks", true));
			let best = null;
			for (const mk of cands) {
				const l = await listAll(ctx, mk());
				const mine = l.tasks.filter((t) => String(t.title).startsWith("vs7-"));
				await ctx.writeLine("Q7 listing " + mk() + " -> status " + l.status + ", " + mine.length + "/" + expected + " tasks, first page " + l.firstLen + ", total pages " + l.totalPages);
				if (!best && mine.length === expected) best = { mk, path: mk(), tasks: mine, firstLen: l.firstLen };
			}
			if (!best) return { outcome: "fail", observed: out.concat("no listing candidate returned " + expected + " tasks; fix the endpoint or stay with full listings").join("; ") };

			const fieldsDiff = {};
			for (const t of best.tasks) {
				const g = await getTask(ctx, t.id);
				for (const k of ["title", "done", "priority", "due_date", "description", "updated"]) {
					if (JSON.stringify(t[k]) !== JSON.stringify(g[k])) fieldsDiff[k] = (fieldsDiff[k] || 0) + 1;
				}
				const lab = (x) => (x.labels || []).map((y) => y.id).sort().join();
				const rel = (x) => Object.entries(x.related_tasks || {}).map(([kind, ts]) => kind + " " + (ts || []).map((y) => y.id + "@" + y.project_id).sort().join()).sort().join(";");
				if (lab(t) !== lab(g)) fieldsDiff.labels = (fieldsDiff.labels || 0) + 1;
				if (rel(t) !== rel(g)) fieldsDiff.related_tasks = (fieldsDiff.related_tasks || 0) + 1;
			}
			const diffs = Object.keys(fieldsDiff).length;
			out.push("endpoint " + best.path, "page size " + best.firstLen, "updated sample " + best.tasks[0].updated, "parity differences: " + (diffs ? JSON.stringify(fieldsDiff) : "none"));

			const sl = await listAll(ctx, best.mk("", true));
			const us = sl.tasks.map((t) => t.updated);
			out.push("sort by updated asc over " + us.length + " tasks: " + (us.length && us.every((u, i) => i === 0 || us[i - 1] <= u) ? "works" : "not confirmed (status " + sl.status + ")"));

			const mine7 = (l) => l.tasks.filter((t) => String(t.title).startsWith("vs7-"));
			const ups = best.tasks.map((t) => t.updated).sort();
			const mid = ups[Math.floor(ups.length / 2)];
			const l1 = await listAll(ctx, best.mk("updated >= '" + mid + "'"));
			const want1 = best.tasks.filter((t) => t.updated >= mid).length;
			out.push("filter updated >= : " + (mine7(l1).length === want1 ? "works" : "differs (got " + mine7(l1).length + ", want " + want1 + ", status " + l1.status + ")"));

			const tally = {};
			for (const t of best.tasks) tally[t.updated] = (tally[t.updated] || 0) + 1;
			const tie = Object.keys(tally).sort((a, b) => tally[b] - tally[a])[0];
			const grp = best.tasks.filter((t) => t.updated === tie).map((t) => t.id).sort((a, b) => a - b);
			const cut = grp[Math.floor(grp.length / 2)];
			const l2 = await listAll(ctx, best.mk("updated = '" + tie + "' && id > " + cut));
			const want2 = grp.filter((i) => i > cut).length;
			out.push("tie group " + grp.length + " tasks share one updated; composite tie filter: " + (mine7(l2).length === want2 ? "works" : "does not work (got " + mine7(l2).length + ", want " + want2 + ", status " + l2.status + ")"));

			const gm = await ctx.vk("GET", "/api/v1/tasks/" + moved);
			const gd = await ctx.vk("GET", "/api/v1/tasks/" + gone);
			const elsewhere = gm.ok && gm.json.project_id === B;
			out.push("moved task GET " + gm.status + (elsewhere ? " elsewhere" : " same project?"), "deleted task GET " + gd.status + (gd.status === 404 ? " gone" : ""));
			const pass = !diffs && elsewhere && gd.status === 404;
			return { outcome: pass ? "pass" : "fail", observed: out.join("; ") };
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
};

// Q8: Vikunja keeps this HTML over two round trips. The control is plain input. Neither the editor nor the
// plugin's converter runs here (this file cannot import src/): the converter's gate is its unit tests (bj6.220).
PROBES.Q8 = {
	auto: true,
	async run(ctx) {
		const pid = await ensureProject(ctx, SMALL);
		try {
			const plain = "<p>plain text</p>";
			const rich = "<p>a &amp; b &lt;c&gt; <a href=\"https://example.org/x?y=1&amp;z=2\">link</a><br>next line</p><ul><li>one</li><li>two</li></ul><pre><code>x = 1;</code></pre><p><strong>b</strong> <em>i</em></p>";
			const t = await makeTask(ctx, pid, { title: "vs8", description: plain });
			const control = (await getTask(ctx, t.id)).description === plain;
			await setTask(ctx, t.id, { title: "vs8", description: rich });
			const r1 = (await getTask(ctx, t.id)).description;
			await setTask(ctx, t.id, { title: "vs8", description: r1 });
			const r2 = (await getTask(ctx, t.id)).description;
			await setTask(ctx, t.id, { title: "vs8", description: r2 });
			const r3 = (await getTask(ctx, t.id)).description;
			const stable = r1 === r2 && r2 === r3;
			return {
				outcome: control && stable ? "pass" : control ? "fail" : "untested",
				observed: "Vikunja keeps this HTML (the plugin's converter is not run): plain input identical: " + control + "; sent equals first read: " + (rich === r1) + "; two round trips stable: " + stable + "; first read: " + JSON.stringify(r1).slice(0, 400),
			};
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
};

// Q10: does each synced change raise updated? Control: a plain GET leaves it alone.
PROBES.Q10 = {
	auto: true,
	async run(ctx) {
		const pid = await ensureProject(ctx, SMALL);
		try {
			const label = await makeLabel(ctx, "vs10-label");
			const other = await makeTask(ctx, pid, { title: "vs10-other" });
			const t = await makeTask(ctx, pid, { title: "vs10" });
			const u0 = (await getTask(ctx, t.id)).updated;
			await sleep(1100);
			const control = (await getTask(ctx, t.id)).updated === u0;
			const changes = {
				title: () => setTask(ctx, t.id, { title: "vs10b" }),
				description: () => setTask(ctx, t.id, { title: "vs10b", description: "<p>d</p>" }),
				done: () => setTask(ctx, t.id, { title: "vs10b", done: true }),
				priority: () => setTask(ctx, t.id, { title: "vs10b", priority: 4 }),
				due_date: () => setTask(ctx, t.id, { title: "vs10b", due_date: "2026-07-16T12:00:00Z" }),
				label: async () => must(await ctx.vk("PUT", "/api/v1/tasks/" + t.id + "/labels", { label_id: label }), "label"),
				relation: async () => must(await ctx.vk("PUT", "/api/v1/tasks/" + t.id + "/relations", { other_task_id: other.id, relation_kind: "subtask" }), "relation"),
			};
			let last = (await getTask(ctx, t.id)).updated;
			const moved = [];
			const stuck = [];
			for (const k of Object.keys(changes)) {
				await sleep(1100);
				await changes[k]();
				const now = (await getTask(ctx, t.id)).updated;
				(now !== last ? moved : stuck).push(k);
				last = now;
			}
			return {
				outcome: !control ? "untested" : stuck.length ? "fail" : "pass",
				observed: "GET leaves updated unchanged: " + control + "; moved: " + moved.join(",") + "; did not move: " + (stuck.join(",") || "none"),
			};
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
};

// Q11: is an update carrying an outdated updated value refused?
PROBES.Q11 = {
	auto: true,
	async run(ctx) {
		const pid = await ensureProject(ctx, SMALL);
		try {
			const t = await makeTask(ctx, pid, { title: "vs11" });
			const u0 = (await getTask(ctx, t.id)).updated;
			await sleep(1100);
			await setTask(ctx, t.id, { title: "vs11-b" });
			const u1 = (await getTask(ctx, t.id)).updated;
			await sleep(1100);
			const old = await logged(ctx, "POST", "/api/v1/tasks/" + t.id, { title: "vs11-old", updated: u0 });
			const afterOld = (await getTask(ctx, t.id)).title;
			const cur = await logged(ctx, "POST", "/api/v1/tasks/" + t.id, { title: "vs11-cur", updated: (await getTask(ctx, t.id)).updated });
			const afterCur = (await getTask(ctx, t.id)).title;
			const controlOk = cur.ok && afterCur === "vs11-cur";
			const refused = !old.ok || afterOld !== "vs11-old";
			return {
				outcome: !controlOk ? "untested" : refused ? "pass" : "fail",
				observed: "u0 " + u0 + " u1 " + u1 + "; old value status " + old.status + ", title after " + afterOld + "; current value status " + cur.status + ", title after " + afterCur,
			};
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
};

// Q12: due date at 12:00 UTC; the author reads the day in the UI and types it into VS-Diag.
PROBES.Q12 = {
	auto: true,
	async run(ctx) {
		const pid = await ensureProject(ctx, SMALL);
		try {
			const t = await makeTask(ctx, pid, { title: "vs12", due_date: "2026-07-15T12:00:00Z" });
			ctx.state().notes.Q12 = t.id;
			const g = await getTask(ctx, t.id);
			return { outcome: "untested", observed: "setup: due_date stored as " + g.due_date + "; UI check pending" };
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
	steps: [
		{
			say: "Open the task vs12 in the Vikunja web UI. Add a line to VS-Diag in the form: Q12 answer: <day of month shown>  (expected 15).",
			async check(ctx) {
				const a = await readAnswer(ctx, "Q12");
				if (!/^\d/.test(a || "")) return { outcome: "untested", observed: "no \"Q12 answer:\" line found" };
				const day = parseInt(a, 10);
				return { outcome: day === 15 ? "pass" : "fail", observed: "UI showed day " + day + " for 2026-07-15T12:00:00Z" };
			},
		},
	],
};

// ---- Thymer probes (M0-3) -------------------------------------------------
// Every SDK call is observed, never assumed. Where the SDK shows no way to do a
// thing, the probe tries the candidates it can name and writes which worked.

// One random ID per device (localStorage): lets a "second device" step refuse to run on the first device.
const deviceId = () => {
	let d = localStorage.getItem(STORE_KEY + ".device");
	if (!d) {
		d = Math.random().toString(36).slice(2);
		localStorage.setItem(STORE_KEY + ".device", d);
	}
	return d;
};

const META_KEY = "davdittrich.vikunja-sync.diag-test";

async function testRecord(ctx, name) {
	const col = await ctx.collection();
	const guid = col.createRecord(name);
	if (!guid) throw new Error("createRecord returned null for " + name);
	let rec = null;
	for (let i = 0; i < 20 && !rec; i++) {
		rec = await ctx.findRecord(guid);
		if (!rec) await sleep(250);
	}
	if (!rec) throw new Error("record " + name + " not visible after creation");
	ctx.trackQuiet({ kind: "thymer-record", id: guid });
	await ctx.saveState(ctx.state()); // its lines go with the record, so this one save covers them (bj6.217)
	return rec;
}

async function testLine(ctx, rec, after, text, type, props, parent) {
	const segments = Array.isArray(text) ? text : [{ type: "text", text }];
	const line = await rec.createLineItem(parent || null, after || null, type || "text", segments, props || null);
	if (!line) throw new Error("createLineItem returned null for " + segments[0].text);
	ctx.trackQuiet({ kind: "thymer-line", id: line.guid, recordGuid: gid(rec) });
	return line;
}

// How a line's meta property is read is itself Q2: try each candidate, say which answered.
function readMeta(obj, key) {
	if (!obj) return { value: undefined, via: "no object" };
	/** @type {Array<[string, () => any]>} */
	const tries = [
		["props", () => (obj.props ? obj.props[key] : undefined)],
		["props.__mp", () => (obj.props && obj.props.__mp ? obj.props.__mp[key] : undefined)],
		["metaProperties", () => (obj.metaProperties ? obj.metaProperties[key] : undefined)],
		["meta", () => (obj.meta ? obj.meta[key] : undefined)],
		["getMetaProperty()", () => (typeof obj.getMetaProperty === "function" ? obj.getMetaProperty(key) : undefined)],
		["getMetaProperties()", () => (typeof obj.getMetaProperties === "function" ? (obj.getMetaProperties() || {})[key] : undefined)],
	];
	for (const [via, f] of tries) {
		try {
			const v = f();
			if (v !== undefined && v !== null) return { value: v, via };
		} catch (_) {}
	}
	return { value: undefined, via: "none of " + tries.map((t) => t[0]).join(", ") };
}

const freshLine = (ctx, guid) => ctx.plugin.data.getLineItem(guid);

function aggregate(ctx, q, upTo, ok, observed) {
	const res = ctx.state().results;
	const bad = [];
	for (let i = 1; i < upTo; i++) if (res[q + "." + i] === "fail") bad.push(q + "." + i);
	return { outcome: ok && !bad.length ? "pass" : "fail", observed: observed + (bad.length ? "; failed steps: " + bad.join(",") : "; earlier steps all recorded without failure") };
}

async function readAnswer(ctx, tag) {
	const rec = await ctx.diagRecord();
	const lines = (await rec.getLineItems(false)).map((l) => (l.segments || []).map((s) => s.text || "").join(""));
	// Only an answer written after the step's last prompt counts: an earlier run's answer must not close this step (bj6.271).
	const from = lines.findLastIndex((x) => x.startsWith(tag + " step "));
	const hit = lines.slice(from + 1).reverse().find((x) => x.startsWith(tag + " answer:"));
	return hit ? hit.slice((tag + " answer:").length).trim() : null;
}

// Q2: meta survives reload, move, indent, copy, second device? Record meta? Size? Sync delay?
PROBES.Q2 = {
	auto: true,
	async run(ctx) {
		try {
			const rec = await testRecord(ctx, "vs2");
			const line = await testLine(ctx, rec, null, "vs2 line");
			const set = await line.setMetaProperty(META_KEY, "v1");
			const r = readMeta(line, META_KEY);
			const f = readMeta(await freshLine(ctx, line.guid), META_KEY);
			const out = ["setMetaProperty returned " + set, "read at once on the same object: " + r.value + " via " + r.via, "read on a fresh object: " + f.value + " via " + f.via];
			const via = r.value !== undefined ? r.via : f.via;
			ctx.state().notes.metaRead = via;
			let recMeta = "record meta: unsupported (no setMetaProperty on records)";
			if (typeof rec.setMetaProperty === "function") {
				try {
					const ok = await rec.setMetaProperty(META_KEY, "r1");
					const rr = readMeta(rec, META_KEY);
					recMeta = "record meta: set " + ok + ", read " + rr.value + " via " + rr.via;
				} catch (e) {
					recMeta = "record meta: error " + (e && e.message ? e.message : e);
				}
			}
			out.push(recMeta);
			let largest = 0;
			for (const kb of [1, 4, 16, 64]) {
				const big = "x".repeat(kb * 1024);
				try {
					await line.setMetaProperty(META_KEY, big);
					const back = readMeta(await freshLine(ctx, line.guid), META_KEY).value;
					if (back === big) largest = kb;
					else break;
				} catch (_) {
					break;
				}
			}
			out.push("largest value that round-trips: " + largest + " KB (tried 1,4,16,64)");
			await line.setMetaProperty(META_KEY, "v1");
			ctx.state().notes.Q2 = { rec: gid(rec), line: line.guid, t0: Date.now(), via };
			return { outcome: r.value === "v1" || f.value === "v1" ? "untested" : "fail", observed: out.join("; ") + "; manual steps pending" };
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
	steps: [
		{
			say: "Reload Thymer (the whole page or app).",
			async check(ctx) {
				const n = ctx.state().notes.Q2;
				const v = readMeta(await freshLine(ctx, n.line), META_KEY);
				return { outcome: v.value === "v1" ? "pass" : "fail", observed: "after reload meta = " + v.value + " via " + v.via };
			},
		},
		{
			say: "Open record vs2. Move the line \"vs2 line\" up or down, then indent it with Tab (add a line above it first if needed).",
			async check(ctx) {
				const n = ctx.state().notes.Q2;
				const l = await freshLine(ctx, n.line);
				const v = readMeta(l, META_KEY);
				return { outcome: v.value === "v1" ? "pass" : "fail", observed: "after move and indent meta = " + v.value + "; parent_guid " + (l ? l.parent_guid : "line missing") };
			},
		},
		{
			say: "Copy the line \"vs2 line\" and paste it below as a new line.",
			async check(ctx) {
				const n = ctx.state().notes.Q2;
				const rec = await ctx.findRecord(n.rec);
				const lines = await rec.getLineItems(false);
				const copy = lines.find((l) => l.guid !== n.line && (l.segments || []).map((s) => s.text || "").join("") === "vs2 line");
				const orig = await freshLine(ctx, n.line);
				await orig.setMetaProperty(META_KEY, "v2");
				n.t1 = Date.now();
				n.dev = deviceId();
				await ctx.saveState(ctx.state());
				if (!copy) return { outcome: "untested", observed: "no pasted copy found in the record" };
				const v = readMeta(copy, META_KEY);
				return { outcome: "pass", observed: "copy behavior: pasted copy has meta = " + (v.value !== undefined) + " (value " + v.value + "); copy guid " + (copy.guid !== n.line ? "differs" : "same") + "; meta now set to v2 for the second device" };
			},
		},
		{
			say: "On a SECOND device or browser, open this workspace, wait 30 seconds, then run \"Diagnostics: continue\" there (not here). With no second device, add a line to VS-Diag: Q2 answer: skip.",
			async check(ctx) {
				const n = ctx.state().notes.Q2;
				if (n.dev === deviceId()) {
					const skip = (await readAnswer(ctx, "Q2")) === "skip";
					const observed = "this is the same device as step 3 (device " + n.dev + "): no second device was used, so sync and delay are not measured";
					// a skip closes the step, but must not hide a failed earlier step
					return { outcome: skip && aggregate(ctx, "Q2", 4, true, "").outcome === "fail" ? "fail" : "untested", skip, observed };
				}
				const v = readMeta(await freshLine(ctx, n.line), META_KEY);
				const secs = Math.round((Date.now() - n.t1) / 1000);
				return aggregate(ctx, "Q2", 4, v.value === "v2", "second device: meta = " + v.value + " (expected v2), upper bound for sync delay " + secs + " s since it was set; read path " + n.via + (v.value === "v2" ? "" : " - meta did not arrive"));
			},
		},
	],
};

// Q3: GUID stays the same across move, indent and an undone delete.
PROBES.Q3 = {
	auto: true,
	async run(ctx) {
		try {
			const rec = await testRecord(ctx, "vs3");
			const a = await testLine(ctx, rec, null, "vs3 a");
			const b = await testLine(ctx, rec, a, "vs3 b");
			const c = await testLine(ctx, rec, b, "vs3 c");
			ctx.state().notes.Q3 = { rec: gid(rec), a: a.guid, b: b.guid, c: c.guid };
			return { outcome: "untested", observed: "setup: lines a,b,c with guids " + [a.guid, b.guid, c.guid].join(",") + "; manual steps pending" };
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
	steps: [
		{
			say: "Open record vs3. Move line \"vs3 b\" above \"vs3 a\", then indent \"vs3 c\" under \"vs3 b\" with Tab.",
			async check(ctx) {
				const n = ctx.state().notes.Q3;
				const got = await Promise.all([n.a, n.b, n.c].map((g) => freshLine(ctx, g)));
				const same = got.every((l) => l && !!l.guid);
				return { outcome: same ? "pass" : "fail", observed: "guids found by their old ids after move and indent: " + got.map((l) => !!l).join(",") + "; parent_guid of c " + (got[2] ? got[2].parent_guid : "?") };
			},
		},
		{
			say: "Delete the line \"vs3 b\" (with its child), then undo (Ctrl+Z / Cmd+Z) until it returns. Then add a line to VS-Diag: Q3 answer: undone",
			async check(ctx) {
				if (!(await readAnswer(ctx, "Q3"))) return { outcome: "untested", observed: "delete and undo were not performed (no \"Q3 answer:\" line)" };
				const n = ctx.state().notes.Q3;
				const b = await freshLine(ctx, n.b);
				return aggregate(ctx, "Q3", 2, !!b, "after undone delete, line b found under its old guid: " + !!b);
			},
		},
	],
};

// Q4: does createLineItem set meta and status in the creating call? Control: meta set later on another line.
PROBES.Q4 = {
	auto: true,
	async run(ctx) {
		try {
			const rec = await testRecord(ctx, "vs4");
			const later = await testLine(ctx, rec, null, "vs4 later");
			await later.setMetaProperty(META_KEY, "m");
			const control = readMeta(await freshLine(ctx, later.guid), META_KEY).value === "m"; // a cached object does not show a later set
			const variants = {
				"properties {key}": { [META_KEY]: "m" },
				"properties {__mp:{key}}": { __mp: { [META_KEY]: "m" } },
				"properties {__mp:{key,done}} on a task": { __mp: { [META_KEY]: "m", done: "started" } },
			};
			const seen = [];
			let after = later;
			let hit = null;
			for (const [name, props] of Object.entries(variants)) {
				try {
					const l = await testLine(ctx, rec, after, "vs4 " + name, name.includes("task") ? "task" : "text", props);
					after = l;
					const r = readMeta(l, META_KEY);
					const fl = await freshLine(ctx, l.guid);
					const fr = readMeta(fl, META_KEY);
					const st = fl && typeof fl.getTaskStatus === "function" ? fl.getTaskStatus() : "n/a";
					seen.push(name + ": returned object meta " + r.value + " via " + r.via + "; fresh object meta " + fr.value + " via " + fr.via + ", status " + st);
					if (fr.value === "m" && !hit) hit = name;
				} catch (e) {
					seen.push(name + ": error " + (e && e.message ? e.message : e));
				}
			}
			return {
				outcome: !control ? "untested" : hit ? "pass" : "fail",
				observed: "control (meta set later) readable: " + control + "; " + seen.join(" | ") + (hit ? "" : "; the sync plugin cannot link lines"),
			};
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
};

// Q13: SDK calls the plugin UI needs. The author confirms the icon by eye.
PROBES.Q13 = {
	auto: true,
	async run(ctx) {
		const p = ctx.plugin;
		const out = [];
		// Each UI call gets 15 s; a call that never answers is recorded and cannot stall the run.
		const t = async (/** @type {string} */ name, /** @type {() => any} */ f) => {
			try {
				const v = await Promise.race([Promise.resolve().then(f), sleep(15000).then(() => { throw new Error("no answer in 15 s"); })]);
				out.push(name + ": " + (v === false ? "returned false" : "ok"));
				return v !== false;
			} catch (e) {
				out.push(name + ": error " + (e && e.message ? e.message : e));
				return false;
			}
		};
		const oks = [];
		oks.push(await t("command (this run)", () => true));
		oks.push(await t("status bar item with icon refresh", () => { p._q13item = p.ui.addStatusBarItem({ label: "VS-Diag test", icon: "refresh", tooltip: "Q13 test item" }); }));
		oks.push(await t("custom panel type", () => p.ui.registerCustomPanelType("vs-diag-q13", () => {})));
		oks.push(await t("create panel and open a record in it", async () => {
			const panel = await p.ui.createPanel();
			if (!panel) return false;
			const rec = await ctx.diagRecord();
			await panel.navigateTo({ type: "edit_panel", rootId: gid(rec), subId: null, workspaceGuid: p.getWorkspaceGuid() });
			await sleep(500);
			p.ui.closePanel(panel);
		}));
		out.push("save configuration: run last, after all other probes (it may reload this plugin)");
		const names = Object.getOwnPropertyNames(Object.getPrototypeOf(p.ui)).filter((n) => /prompt|dialog|input|confirm|ask/i.test(n));
		out.push("prompt-like functions on ui: " + (names.length ? names.join(",") : "none (fallback: custom fields in plugin.json)"));
		return { outcome: oks.every(Boolean) ? "untested" : "fail", observed: out.join("; ") + (oks.every(Boolean) ? "; icon check pending" : "") };
	},
	async last(ctx) {
		const p = ctx.plugin;
		const st = ctx.state();
		// Before the flag: a flag left pending makes the next onLoad report a pass.
		const me = await p.data.getPluginByGuid(p.getGuid());
		if (!me) throw new Error("Q13.cfg not run: getPluginByGuid returned nothing");
		st.notes.q13cfg = "pending";
		await ctx.saveState(st);
		await ctx.writeLine("Q13.cfg: saving the unchanged configuration now; if the plugin reloads it reports after the reload");
		const ret = await Promise.race([me.saveConfiguration(me.getConfiguration()), sleep(15000).then(() => "no answer in 15 s")])
			.catch((e) => "error " + (e && e.message ? e.message : e));
		await sleep(8000);
		st.notes.q13cfg = "done";
		await ctx.saveState(st);
		await ctx.writeLine("Q13.cfg " + (ret === true ? "pass" : "fail") + " — saveConfiguration returned " + ret + "; plugin was not reloaded within 8 s");
	},
	steps: [
		{
			say: "Look at the status bar. Add a line to VS-Diag in the form: Q13 answer: yes (a \"VS-Diag test\" item with a refresh icon is shown) or Q13 answer: no.",
			async check(ctx) {
				const a = await readAnswer(ctx, "Q13");
				if (!a) return { outcome: "untested", observed: "no \"Q13 answer:\" line found" }; // the item stays: the step is still open
				try {
					if (ctx.plugin._q13item && ctx.plugin._q13item.remove) ctx.plugin._q13item.remove();
				} catch (_) {}
				return { outcome: /^yes/i.test(a) ? "pass" : "fail", observed: "icon refresh visible: " + a };
			},
		},
	],
};

// Q14: does line delete() remove children? Which characters may a hashtag hold?
PROBES.Q14 = {
	auto: true,
	async run(ctx) {
		try {
			const rec = await testRecord(ctx, "vs14");
			const parent = await testLine(ctx, rec, null, "vs14 parent");
			const c1 = await rec.createLineItem(parent, null, "text", [{ type: "text", text: "vs14 c1" }], null);
			const c2 = await rec.createLineItem(parent, c1, "text", [{ type: "text", text: "vs14 c2" }], null);
			for (const c of [c1, c2]) ctx.trackQuiet({ kind: "thymer-line", id: c.guid, recordGuid: gid(rec) });
			const before = (await rec.getLineItems(false)).filter((l) => l.parent_guid === parent.guid).length; // getChildren() is not a function in this build
			const ok = await parent.delete();
			const kids = await Promise.all([c1, c2].map((c) => freshLine(ctx, c.guid)));
			const par = await freshLine(ctx, parent.guid);
			const out = ["children before delete: " + before, "delete() returned " + ok, "parent still found: " + !!par, "children found after: " + kids.map((k) => !!k).join(",")];
			const labels = ["plain", "has space", "a.b", "a-b", "a_b", "a/b", "a:b", "a,b", "1abc", "été", "x!"];
			const kept = [];
			const lost = [];
			let prev = null;
			for (const lab of labels) {
				const l = await rec.createLineItem(null, prev, "text", [{ type: "hashtag", text: "#" + lab }], null);
				if (!l) {
					lost.push(lab);
					continue;
				}
				prev = l;
				ctx.trackQuiet({ kind: "thymer-line", id: l.guid, recordGuid: gid(rec) });
				const back = await freshLine(ctx, l.guid);
				const segs = back && back.segments ? back.segments : [];
				const one = segs.length === 1 && segs[0].type === "hashtag" && segs[0].text === "#" + lab;
				(one ? kept : lost).push(lab);
			}
			out.push("hashtag labels kept whole: " + JSON.stringify(kept), "not kept whole: " + JSON.stringify(lost));
			return { outcome: before === 2 ? "pass" : "untested", observed: out.join("; ") + (before === 2 ? "" : " (control failed: parent did not show 2 children)") };
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
};

// Q15: 1,000 lines, read time, storage across reload, Web Locks.
PROBES.Q15 = {
	auto: true,
	async run(ctx) {
		try {
			const rec = await testRecord(ctx, "vs15");
			let prev = null;
			for (let i = 0; i < 1000; i++) prev = await testLine(ctx, rec, prev, "vs15 line " + i);
			const times = [];
			for (let i = 0; i < 3; i++) {
				const t0 = performance.now();
				const n = (await rec.getLineItems(false)).length;
				times.push({ ms: performance.now() - t0, n });
			}
			const token = "q15-" + Math.random().toString(36).slice(2);
			localStorage.setItem(STORE_KEY + ".q15", token);
			let locks = "navigator.locks missing";
			if (typeof navigator !== "undefined" && navigator.locks) locks = "navigator.locks present, request ran: " + (await navigator.locks.request("vs-diag-q15", async () => true));
			ctx.state().notes.Q15 = { rec: gid(rec), token, warm: times.map((t) => Math.round(t.ms)) };
			return {
				outcome: "untested",
				observed: "device " + navigator.userAgent + "; read 1,000 lines (lines returned " + times[0].n + ") in ms: " + times.map((t) => t.ms.toFixed(1)).join(",") + "; " + locks + "; reload step pending",
			};
		} finally {
			await ctx.saveState(ctx.state());
		}
	},
	steps: [
		{
			say: "Reload Thymer (the whole page or app).",
			async check(ctx) {
				const n = ctx.state().notes.Q15;
				const kept = localStorage.getItem(STORE_KEY + ".q15") === n.token;
				const rec = await ctx.findRecord(n.rec);
				const t0 = performance.now();
				const count = (await rec.getLineItems(false)).length;
				const cold = performance.now() - t0;
				const locks = typeof navigator !== "undefined" && !!navigator.locks;
				const ok = kept && locks && cold < 50;
				return {
					outcome: ok ? "pass" : "fail",
					observed: "localStorage persisted: " + kept + "; navigator.locks: " + locks + "; cold read of " + count + " lines: " + cold.toFixed(1) + " ms (limit 50 ms); warm reads ms: " + n.warm.join(",") + "; run this on the slowest supported device too",
				};
			},
		},
	],
};

// ---- Fixtures (M0-4) ------------------------------------------------------
// "Diagnostics: create VS-Test fixtures": Thymer record with 40 task lines in the
// test collection; Vikunja project "VS-Test" with 35 tasks. 30 of each share a
// title and due date (CUJ 1: 30 matches, 45 links); 5 Vikunja tasks carry labels;
// the same 3 parent-child pairs on both sides. Every created ID is tracked, so
// "clean up" removes the fixtures.
FIXTURES.create = async function (ctx) {
	const st = ctx.state();
	if (st.notes.fixtures) {
		await ctx.writeLine("Fixtures already created; run \"Diagnostics: clean up\" first to remake them.");
		return;
	}
	try {
		await ctx.collection();
	} catch (e) {
		let made = null;
		try {
			made = await ctx.plugin.data.createCollection();
		} catch (_) {}
		if (!made) {
			await ctx.writeLine("Manual step: create a collection named VS-Test (or set custom.collectionGuid), then run \"Diagnostics: create VS-Test fixtures\" again.");
			return;
		}
		await ctx.writeLine("Collection created by the SDK: set custom.collectionGuid to " + made.getGuid() + " so later commands use it.");
		return;
	}
	if (st.phase === "new") st.phase = "running";
	try {
		// Thymer side: 40 task lines. 0-29 match a Vikunja task by title and due date; lines 1, 3, 5 are children of the line before.
		const rec = await testRecord(ctx, "VS-Test tasks");
		const due = { type: "datetime", text: DateTime.dateOnly(2026, 6, 15).value() }; // months run 0-11
		let prev = null;
		for (let i = 0; i < 40; i++) {
			const segs = i < 30 ? [{ type: "text", text: "vst match " + i + " " }, due] : "vst thymer only " + i;
			if ([1, 3, 5].includes(i)) await testLine(ctx, rec, null, segs, "task", null, prev);
			else prev = await testLine(ctx, rec, prev, segs, "task");
		}
		// Vikunja side: 35 tasks.
		const pid = await ensureProject(ctx, "VS-Test");
		const ids = [];
		for (let i = 0; i < 30; i++) ids.push((await makeTask(ctx, pid, { title: "vst match " + i, due_date: "2026-07-15T12:00:00Z" })).id);
		for (let i = 0; i < 5; i++) {
			const label = await makeLabel(ctx, "vst-label-" + i);
			const t = await makeTask(ctx, pid, { title: "vst labeled " + i });
			await must(await ctx.vk("PUT", "/api/v1/tasks/" + t.id + "/labels", { label_id: label }), "label task");
			ids.push(t.id);
		}
		for (const k of [0, 2, 4]) {
			await must(await ctx.vk("PUT", "/api/v1/tasks/" + ids[k] + "/relations", { other_task_id: ids[k + 1], relation_kind: "subtask" }), "relation");
		}
		st.notes.fixtures = { record: gid(rec), project: pid, tasks: ids.length };
		await ctx.writeLine("Fixtures created: Thymer record \"VS-Test tasks\" (40 task lines), Vikunja project VS-Test (35 tasks, 5 labeled); 30 match by title and due date, 3 parent-child pairs on each side. All IDs recorded for clean up.");
	} finally {
		await ctx.saveState(ctx.state());
	}
};

for (const q of ["Q1", "Q5", "Q6", "Q7", "Q8", "Q10", "Q11", "Q12"]) PROBES[q].vikunja = true;
// A Thymer-only run (no address, no token) skips the Vikunja probes.
const skipped = (p, thymerOnly) => thymerOnly && p.vikunja;

class Plugin extends AppPlugin {
	onLoad() {
		this._commands = [];
		this._timers = [];
		const cmd = (label, icon, fn) =>
			this._commands.push(this.ui.addCommandPaletteCommand({ label, icon, onSelected: () => this.guard(fn) }));
		cmd("Diagnostics: start", "play", () => this.start());
		cmd("Diagnostics: continue", "player-track-next", () => this.next());
		cmd("Diagnostics: clean up", "trash", () => this.cleanUp());
		cmd("Diagnostics: create VS-Test fixtures", "database", () => this.fixtures());
		// custom.autorun = "start#1" | "continue#2" | "cleanup#3" | "fixtures#4": runs once per distinct value,
		// so a script can drive a run by changing the configuration (no palette needed).
		const auto = this.inputs().autorun;
		const run = { start: () => this.start(), continue: () => this.next(), cleanup: () => this.cleanUp(), fixtures: () => this.fixtures() }[auto.split("#")[0]];
		try {
			if (JSON.parse(localStorage.getItem(STORE_KEY) || "{}").notes.q13cfg === "pending") {
				const st = this.loadState();
				st.notes.q13cfg = "done";
				this._timers.push(setTimeout(() => this.guard(async () => { await this.saveState(st); await this.writeLine("Q13.cfg pass — saveConfiguration reloaded the plugin and it started again"); }), 3000));
			}
		} catch (_) {}
		if (run && localStorage.getItem(STORE_KEY + ".autorun") !== auto) {
			localStorage.setItem(STORE_KEY + ".autorun", auto);
			this._timers.push(setTimeout(() => this.guard(run), 3000));
		}
	}

	onUnload() {
		for (const t of this._timers.splice(0)) clearTimeout(t);
		for (const c of [...this._commands.splice(0), /** @type {any} */ (this)._q13item]) if (c && c.remove) c.remove();
	}

	// Desktop only: thymer://<host>/plugin-action?workspaceGuid=<guid>&action=vs-diag.<name>
	// runs a command without the palette, so a script can drive a run.
	onProtocolAction(a) {
		const map = { "vs-diag.start": () => this.start(), "vs-diag.continue": () => this.next(), "vs-diag.cleanup": () => this.cleanUp(), "vs-diag.fixtures": () => this.fixtures() };
		if (map[a.action]) this.guard(map[a.action]);
	}

	// ---- output ---------------------------------------------------------

	// Every line passes the redaction: the token never reaches VS-Diag.
	redact(text) {
		let s = String(text);
		const t = this.tokenValue();
		if (t) s = s.split(t).join("[token]");
		return s.replace(/Bearer\s+\S+/g, "Bearer [token]");
	}

	async writeLine(text) {
		const rec = await this.diagRecord();
		const items = await rec.getLineItems(false);
		const last = items.length ? items[items.length - 1] : null;
		const line = await rec.createLineItem(null, last, "text", [{ type: "text", text: this.redact(text) }], null);
		if (!line) throw new Error("createLineItem returned null");
		return line;
	}

	async result(q, outcome, observed) {
		if (!["pass", "fail", "untested"].includes(outcome)) outcome = "untested";
		const st = this.loadState();
		st.results[q] = outcome;
		await this.saveState(st);
		await this.writeLine(q + " " + outcome + " — " + observed);
	}

	async guard(fn) {
		// One command at a time: a second one would reset the shared request counter of the first.
		if (this._busy) {
			try {
				await this.writeLine("Another command is still running. Wait for it to finish, then run this one again.");
			} catch (_) {}
			return;
		}
		this._busy = true;
		this._reqs = 0; // the request cap applies per command
		try {
			await fn();
		} catch (e) {
			const msg = "Error: " + (e && e.message ? e.message : e);
			try {
				await this.writeLine(msg);
			} catch (_) {
				this.ui.addToaster({ title: "Diagnostics", message: this.redact(msg), dismissible: true });
			}
		} finally {
			this._busy = false;
		}
	}

	// ---- inputs ---------------------------------------------------------

	// Q13 fallback: this SDK has no prompt dialog (types.d.ts, commit b77b884),
	// so address, token and collection come from plugin.json custom fields.
	inputs() {
		const cfg = /** @type {any} */ (this.getConfiguration() || {});
		const c = cfg.custom || (cfg.json && cfg.json.custom) || {};
		return {
			baseUrl: String(c.baseUrl || "").trim().replace(/\/+$/, ""),
			token: String(c.token || "").trim(),
			collectionGuid: String(c.collectionGuid || "").trim(),
			autorun: String(c.autorun || "").trim(),
			// Approval by the author: the most Vikunja requests one command may send, and whether the bulk call is allowed.
			maxRequests: Number(c.maxRequests) || 0,
			allowBulk: c.allowBulk === true || c.allowBulk === "true",
		};
	}

	tokenValue() {
		try {
			return this.inputs().token;
		} catch (_) {
			return "";
		}
	}

	// Design G7: https, or http on a loopback host only.
	validAddress(url) {
		let u;
		try {
			u = new URL(url);
		} catch (_) {
			return false;
		}
		if (u.protocol === "https:") return true;
		return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(u.hostname));
	}

	// ---- Thymer access --------------------------------------------------

	async collection() {
		const { collectionGuid } = this.inputs();
		const all = await this.data.getAllCollections();
		const col = all.find((c) => c.getGuid() === collectionGuid) || (collectionGuid ? null : all.find((c) => c.getName() === "VS-Test"));
		if (!col) throw new Error("Test collection not found: set custom.collectionGuid in plugin.json.");
		return col;
	}

	async diagRecord() {
		const col = await this.collection();
		let rec = (await col.getAllRecords()).find((r) => r.getName() === DIAG_TITLE);
		if (rec) return rec;
		const guid = col.createRecord(DIAG_TITLE);
		if (!guid) throw new Error("Could not create " + DIAG_TITLE);
		for (let i = 0; i < 20 && !rec; i++) {
			rec = await this.findRecord(guid);
			if (!rec) await sleep(250);
		}
		if (!rec) throw new Error(DIAG_TITLE + " not visible after creation");
		return rec;
	}

	async findRecord(guid) {
		const col = await this.collection();
		return (await col.getAllRecords()).find((r) => gid(r) === guid) || null;
	}

	async findLine(recordGuid, lineGuid) {
		const rec = await this.findRecord(recordGuid);
		if (!rec) return null;
		return (await rec.getLineItems(false)).find((/** @type {any} */ l) => l.guid === lineGuid || (l.getGuid && l.getGuid() === lineGuid)) || null;
	}

	// ---- Vikunja access -------------------------------------------------

	// The token goes only to the configured address. Status 429 and 503 are
	// retried up to 3 times (2 s, 4 s, 8 s, or Retry-After); each retry is
	// written to VS-Diag, because rate limiting is itself a finding for the budget.
	async vk(method, path, body) {
		const { baseUrl, token } = this.inputs();
		if (!this.validAddress(baseUrl)) throw new Error("Address refused: use https://, or http:// on a loopback host.");
		for (let attempt = 0; ; attempt++) {
			checkRequestCap(this._reqs = (this._reqs || 0) + 1, this.inputs().maxRequests);
			const gap = 300 - (Date.now() - (this._lastReq || 0)); // pacing: at most ~3 requests per second
			if (gap > 0) await new Promise((r) => setTimeout(r, gap));
			this._lastReq = Date.now();
			const res = await fetch(baseUrl + path, {
				method,
				headers: Object.assign(
					path === "/api/v1/info" ? {} : { Authorization: "Bearer " + token }, // /info needs no token
					body === undefined ? {} : { "Content-Type": "application/json" }
				),
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: "error", // the token must not follow a redirect to another host
				signal: AbortSignal.timeout(20_000),
			});
			let json = null;
			try {
				json = await res.clone().json();
			} catch (_) {}
			if ((res.status === 429 || res.status === 503) && attempt < 3) {
				const a = res.headers.get("retry-after"); // seconds or an HTTP date
				const s = a === null ? NaN : /^\d+$/.test(a.trim()) ? Number(a) : (Date.parse(a) - Date.now()) / 1000;
				const wait = Math.min(60, Number.isFinite(s) ? Math.max(0, s) : 2 << attempt);
				await this.writeLine("retry " + (attempt + 1) + "/3: " + method + " " + path + " -> " + res.status + (json && json.message ? " " + json.message : "") + "; waiting " + wait + " s");
				await new Promise((r) => setTimeout(r, wait * 1000));
				continue;
			}
			return { status: res.status, ok: res.ok, json, headers: res.headers };
		}
	}

	// ---- state ----------------------------------------------------------

	// State lives in the first line of VS-Diag ("VS-STATE {json}") so a reload or
	// a second device resumes; localStorage mirrors it.
	emptyState() {
		return { phase: "new", step: 0, results: {}, objects: [], notes: {} };
	}

	loadState() {
		if (this._state) return this._state;
		try {
			const raw = localStorage.getItem(STORE_KEY);
			this._state = raw ? JSON.parse(raw) : this.emptyState();
		} catch (_) {
			this._state = this.emptyState();
		}
		return this._state;
	}

	async readStateFromRecord() {
		const rec = await this.diagRecord();
		const first = (await rec.getLineItems(false))[0];
		const text = first && first.segments ? first.segments.map((s) => s.text || "").join("") : "";
		if (text.startsWith(STATE_PREFIX)) {
			this._state = JSON.parse(text.slice(STATE_PREFIX.length));
			localStorage.setItem(STORE_KEY, JSON.stringify(this._state));
		}
		return this.loadState();
	}

	async saveState(st) {
		this._state = st;
		const json = STATE_PREFIX + JSON.stringify(st);
		localStorage.setItem(STORE_KEY, JSON.stringify(st));
		const rec = await this.diagRecord();
		const items = await rec.getLineItems(false);
		const first = items[0];
		if (first && first.segments && first.segments.map((s) => s.text || "").join("").startsWith(STATE_PREFIX)) {
			if (!(await first.setSegments([{ type: "text", text: json }]))) throw new Error("state not saved: setSegments returned false");
		} else if (!(await rec.createLineItem(null, null, "text", [{ type: "text", text: json }], null))) {
			throw new Error("state not saved: createLineItem returned null");
		}
	}

	// Tracked ids mean something only on the server and in the workspace that made them (bj6.197). Refuse
	// another one; record this one. A Thymer-only run (no address) leaves the recorded server alone.
	bindState(st) {
		const { baseUrl } = this.inputs();
		const workspace = this.getWorkspaceGuid();
		const vikunja = st.objects.some((o) => o.kind.startsWith("vikunja-"));
		if ((vikunja && baseUrl && st.server && st.server !== baseUrl) || (st.objects.length && st.workspace && st.workspace !== workspace)) {
			throw new Error("Refused: the recorded objects were made on " + st.server + " in workspace " + st.workspace + ". Run \"Diagnostics: clean up\" with that address in that workspace first.");
		}
		if (baseUrl) st.server = baseUrl;
		st.workspace = workspace;
	}

	ctx() {
		return {
			plugin: this,
			inputs: this.inputs(),
			vk: (m, p, b) => this.vk(m, p, b),
			collection: () => this.collection(),
			diagRecord: () => this.diagRecord(),
			findRecord: (g) => this.findRecord(g),
			findLine: (r, l) => this.findLine(r, l),
			writeLine: (t) => this.writeLine(t),
			trackQuiet: (o) => this.loadState().objects.push(o),
			state: () => this.loadState(),
			saveState: (s) => this.saveState(s),
		};
	}

	// ---- commands -------------------------------------------------------

	async start() {
		const inp = this.inputs();
		// Empty baseUrl and token = Thymer-only run: the Vikunja probes are skipped and no token is needed.
		const thymerOnly = !inp.baseUrl && !inp.token;
		if (!thymerOnly && (!inp.baseUrl || !inp.token)) throw new Error("Set custom.baseUrl and custom.token in plugin.json (or leave both empty for a Thymer-only run).");
		if (!thymerOnly && !this.validAddress(inp.baseUrl)) throw new Error("Address refused: use https://, or http:// on a loopback host.");
		if (!thymerOnly) checkBudget(plannedRequests(QUESTIONS.filter((q) => PROBES[q] && PROBES[q].vikunja)), inp.maxRequests);
		await this.collection();
		// A second 'start' (one per platform) keeps the objects and projects of the first, or clean up could not delete them.
		const prev = await this.readStateFromRecord();
		this.bindState(prev);
		this._state = this.emptyState();
		this._state.objects = prev.objects || [];
		this._state.server = prev.server;
		this._state.workspace = prev.workspace;
		for (const k of Object.keys(prev.notes || {})) if (k.startsWith("project.") || k === "fixtures") this._state.notes[k] = prev.notes[k];
		this._state.phase = "running";
		this._state.notes.thymerOnly = thymerOnly;
		await this.saveState(this._state);
		await this.writeLine("Diagnostics start " + new Date().toISOString() + (thymerOnly ? " (Thymer-only run)" : " address " + inp.baseUrl));
		const ctx = this.ctx();
		for (const q of QUESTIONS) {
			const p = PROBES[q];
			if (!p.auto) continue;
			if (skipped(p, thymerOnly)) {
				await this.result(q, "untested", "skipped: Thymer-only run");
				continue;
			}
			try {
				const before = this._reqs || 0;
				const r = await p.run(ctx);
				await this.result(q, r.outcome, r.observed + (p.vikunja ? " [requests " + ((this._reqs || 0) - before) + ", budget " + BUDGET[q] + "]" : ""));
			} catch (e) {
				// The manual steps read notes that a failed probe did not write.
				this.loadState().notes["done." + q] = true;
				await this.result(q, "fail", "probe error: " + (e && e.message ? e.message : e));
			}
		}
		await this.writeLine("Start finished. Run \"Diagnostics: continue\" for the next manual step.");
		for (const q of QUESTIONS) if (PROBES[q] && PROBES[q].last && !skipped(PROBES[q], thymerOnly)) await PROBES[q].last(ctx);
	}

	// Reads the next step from the record, so a reload or a second device resumes.
	async next() {
		const st = await this.readStateFromRecord();
		if (st.phase !== "running") throw new Error("No run in progress: run \"Diagnostics: start\".");
		const ctx = this.ctx();
		const pending = QUESTIONS.filter((q) => PROBES[q] && PROBES[q].steps && !st.notes["done." + q] && !skipped(PROBES[q], st.notes.thymerOnly));
		if (!pending.length) {
			await this.writeLine("No manual steps left. Run \"Diagnostics: clean up\".");
			return;
		}
		const q = pending[0];
		const steps = PROBES[q].steps;
		const i = st.notes["step." + q] || 0;
		if (i > 0) {
			const r = await steps[i - 1].check(ctx);
			await this.result(i === steps.length ? q : q + "." + i, r.outcome, r.observed);
			// Nothing was tested: the step stays open (bj6.226).
			if (r.outcome === "untested" && !r.skip) {
				await this.writeLine(q + " step " + i + "/" + steps.length + ": " + steps[i - 1].say + " Then run \"Diagnostics: continue\".");
				return;
			}
		}
		if (i >= steps.length) {
			st.notes["done." + q] = true;
			await this.saveState(st);
			await this.writeLine(q + " manual steps finished. Run \"Diagnostics: continue\".");
			return;
		}
		st.notes["step." + q] = i + 1;
		await this.saveState(st);
		await this.writeLine(q + " step " + (i + 1) + "/" + steps.length + ": " + steps[i].say + " Then run \"Diagnostics: continue\".");
	}

	async cleanUp() {
		const st = await this.readStateFromRecord();
		this.bindState(st);
		const ctx = this.ctx();
		const left = [];
		const stuck = new Set();
		for (const o of st.objects.slice().reverse()) {
			const c = CLEANERS[o.kind];
			if (!c) {
				left.push(o.kind + " " + o.id + " (no cleaner)");
				stuck.add(o);
				continue;
			}
			try {
				await c.del(ctx, o);
				if (await c.exists(ctx, o)) {
					left.push(o.kind + " " + o.id + " (lookup still finds it)");
					stuck.add(o);
				}
			} catch (e) {
				left.push(o.kind + " " + o.id + " (" + (e && e.message ? e.message : e) + ")");
				stuck.add(o);
			}
		}
		st.objects = st.objects.filter((o) => stuck.has(o));
		if (!left.length) st.phase = "cleaned";
		// A project that is gone must be forgotten, even after a partial clean up, or the next ensureProject returns a dead id (bj6.9, bj6.18).
		const alive = new Set(st.objects.filter((o) => o.kind === "vikunja-project").map((o) => o.id));
		for (const k of Object.keys(st.notes)) {
			if (k.startsWith("project.") && !alive.has(st.notes[k])) delete st.notes[k];
			else if (k === "fixtures" && !alive.has(st.notes[k].project)) delete st.notes[k];
		}
		await this.saveState(st);
		await this.writeLine(left.length ? "Clean up incomplete. Not deleted: " + left.join("; ") : "Clean up done: every recorded object answers not found.");
		if (!left.length) await this.blankToken();
	}

	// The token sits in the shared plugin configuration (README): blank it once the run is over.
	// Saving the configuration reloads the plugin (Q13), so this is the last step.
	async blankToken() {
		try {
			const me = await this.data.getPluginByGuid(this.getGuid());
			const conf = /** @type {any} */ (me.getConfiguration() || {});
			if (!(conf.custom && conf.custom.token)) return;
			await this.writeLine("Blanking custom.token in the plugin configuration. Paste it again before the next run.");
			if (!(await me.saveConfiguration({ ...conf, custom: { ...conf.custom, token: "" } }))) throw new Error("saveConfiguration returned false");
		} catch (e) {
			await this.writeLine("Could not blank custom.token: " + (e && e.message ? e.message : e) + ". Clear it by hand.");
		}
	}

	async fixtures() {
		checkBudget(BUDGET.fixtures, this.inputs().maxRequests);
		const st = await this.readStateFromRecord(); // another device may have updated VS-STATE since this copy loaded
		this.bindState(st);
		await FIXTURES.create(this.ctx());
	}
}
