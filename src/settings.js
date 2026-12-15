// @ts-check
// The settings screen: it draws, and the plugin it is given keeps the auth, lease and scheduling owners (moved out of
// plugin.js, thymer-todo-uyzi).

import { byAge, same, sameAddress } from "./engine.js";
import { isDataCollection, shown } from "./thymer.js";
import { ADDRESS_DIFFERS, NO_TOKEN, clearAuth, describe, readAuth, redactText, withTimeout } from "./device.js";

/**
 * @typedef {import("./engine.js").Pair} Pair
 * @typedef {import("./engine.js").Config} Config
 * @typedef {Pick<import("../plugin.js").Plugin, "drawn" | "data" | "cfg" | "store" | "busy" | "unloaded" | "guard" | "show" | "setStatus"
 *   | "activate" | "alone" | "saveSettings" | "testConnection" | "loadProjects" | "syncNow">} Owner The plugin members the screen uses.
 */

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

/** @param {Owner} plugin @param {PluginPanel} panel */
export async function renderSettings(plugin, panel) {
  const root = panel.getElement();
  if (!root) return;
  plugin.drawn.add(root);
  panel.setTitle("Vikunja Sync");
  const cols = (await withTimeout(plugin.data.getAllCollections(), "getAllCollections")).filter((c) => !isDataCollection(c));
  /** @type {Config} */
  const draft = JSON.parse(JSON.stringify(plugin.cfg));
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
  const differs = auth && !sameAddress(auth.baseUrl, plugin.cfg.baseUrl) ? h("p", { textContent: ADDRESS_DIFFERS }) : null; // Clear token hides it
  /** @type {Array<{ id: number, title: string }>} */ let projects = []; // drawn first with the number input; the names redraw when the server answers
  // An empty token field means "unchanged"; this button is the only way to delete the stored token.
  const clear = h("button", { textContent: "Clear token", hidden: !auth, onclick: () => void plugin.guard(async () => {
    clearAuth();
    clear.hidden = true;
    if (differs) differs.hidden = true;
    token.placeholder = "API token";
    plugin.setStatus(NO_TOKEN);
  }) });
  /** A button of the action `key`, drawn disabled while it runs (alone() holds that state). */
  const once = (/** @type {string} */ key, /** @type {string} */ label, /** @type {(button: HTMLButtonElement) => Promise<unknown>} */ fn) => {
    const button = /** @type {HTMLButtonElement} */ (h("button", { textContent: label, onclick: () => void plugin.guard(() => fn(button)) }));
    const running = plugin.busy.get(key);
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
        const saved = plugin.cfg.pairs.find((x) => x.id === p.id);
        if (!saved || !same(saved, p)) return plugin.show("Save the settings first, then activate the pair.");
        await plugin.activate(p.id, button);
      }),
      h("button", { textContent: "Remove", onclick: () => { draft.pairs = draft.pairs.filter((x) => x !== p); draw(); } }),
    )));
  };
  draw();
  const logs = h("div");
  const drawLogs = async () => {
    logs.replaceChildren(...(await Promise.all(plugin.cfg.pairs.map((p) => logSection(plugin, p, cols.find((c) => c.getGuid() === p.collectionGuid)?.getName() ?? p.collectionGuid, once, drawLogs)))));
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
    once("save", "Save", (button) => plugin.alone("save", async () => { if (await plugin.saveSettings(draft, token.value)) token.value = ""; }, button)),
    h("button", { textContent: "Test connection", onclick: () => void plugin.guard(() => plugin.testConnection()) }),
    logs,
  );
  await drawLogs();
  projects = await plugin.loadProjects();
  if (!plugin.unloaded && root.isConnected) draw(); // the draft survives; only the focus is lost
}

/**
 * The open conflicts, deleted tasks and history of a saved pair. A button stores the pick and syncs, which applies it.
 * @param {Owner} plugin @param {Pair} pair @param {string} name
 * @param {(key: string, label: string, fn: (button: HTMLButtonElement) => Promise<unknown>) => HTMLButtonElement} once
 * @param {() => Promise<void>} redraw
 */
async function logSection(plugin, pair, name, once, redraw) {
  const box = h("div", { style: "margin:12px 0" }, h("h4", { textContent: name }));
  try {
    const conflicts = (await plugin.store.readLog(pair, "conflict")).filter((r) => r.picked !== "local" && r.picked !== "remote" && !r.incomplete);
    const deleted = byAge((await plugin.store.readLog(pair, "tombstone")).filter((r) => r.picked !== true)).reverse(); // newest first
    const history = byAge(await plugin.store.readLog(pair, "history")).reverse(); // newest first
    // the rows' own lines, not every line of the pair (thymer-todo-qotu)
    const titles = await plugin.store.titles([...conflicts, ...history].map((r) => r.entry.guid));
    /** @param {import("./engine.js").LogRow} r Both values of one field of one task. */
    const both = (r) => `${titles.get(r.entry.guid) ?? r.entry.guid}, ${r.entry.field}: Thymer ${shown(r.entry.local)}, Vikunja ${shown(r.entry.remote)}`;
    const pick = (/** @type {string} */ label, /** @type {"conflict" | "tombstone"} */ kind, /** @type {string} */ id, /** @type {"local" | "remote" | undefined} */ side) =>
      once(`pick:${id}`, label, (button) => plugin.alone(`pick:${id}`, async () => {
        try {
          await plugin.store.pick(pair, kind, id, side);
          await plugin.syncNow(pair);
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
