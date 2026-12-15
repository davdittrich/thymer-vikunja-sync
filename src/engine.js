// @ts-check
// The sync core. No SDK, no fetch: it talks only to the two
// ports below and reads the clock only through an injected `now`.

/**
 * @typedef {{ title: string, done: boolean, due: string | null, start: string | null,
 *   labels: string[], description: string, parent: number | null, priority?: number, assignees?: string }} Task
 *   `parent` is the parent's Vikunja ID. The store leaves it null; the engine fills it. `priority` (0-5) is absent
 *   where nothing states it: a base of an older build, a new line with an empty field. `assignees` (names, comma
 *   separated) goes from Vikunja to Thymer only: a line's value is its link's, a note's main task's the field's, and
 *   Vikunja's value always wins (`mergeFields`).
 * @typedef {(typeof RESERVED_KINDS)[number]} ReservedKind
 * @typedef {{ v: number, vikunjaId: number, base: Task, moving?: string }} Meta
 *   `moving`: a 0.1.0 start date is coming off the line (thymer-todo-8x7).
 * @typedef {{ v: number, restores: string, start?: string }} RestoreMark
 *   The meta of a line a restore created before its task exists: the tombstone row it restores (bj6.186). No
 *   `vikunjaId`, so it reads as no Meta and the line stays new; the meta write of its task replaces it.
 * @typedef {{ guid: string, recordGuid: string, parentGuid: string | null, task: Task,
 *   meta: Meta | null, reserved: ReservedKind[], restores?: string, files?: LocalFile[], known?: Known }} LocalTask
 *   `restores` is the RestoreMark's tombstone row, an addition.
 * @typedef {{ guid: string, name: string | null, size: number, id: number | null, blob: string | null, was?: number }} LocalFile A
 *   "file" line under a task. `id` is its stamp: the attachment it holds, null where the line holds another file since
 *   (thymer-todo-ce9); `was` is then the attachment that file replaced (thymer-todo-5w8). `name` and `blob` (the file's
 *   own ID in Thymer) are null where Thymer gives no file.
 * @typedef {{ vid: number, ids: number[], at?: number }} Known The attachments of Vikunja task `vid` that had a line:
 *   one of them with no line was deleted in Thymer. `at`: when the set was written; a device that never saw the line
 *   may lack it still, so it deletes only after ORPHAN_GRACE_MS (thymer-todo-mmu).
 * @typedef {{ id: number, name: string, mime: string, size: number }} Attachment
 * @typedef {{ name: string, mime: string, data: ArrayBuffer }} FileData
 * @typedef {{ id: number, projectId: number, updated: string, task: Task,
 *   markerGuid: string | null, reserved: ReservedKind[], attachments?: Attachment[] }} RemoteTask
 *   `attachments` is absent where the task was not read in this run: then nothing is known about them.
 * @typedef {{ local: Task, remote: Task }} Expect
 * @typedef {{ knownLinks: Map<string, number>, knownRecords: Map<string, string>,
 *   watermark: string | null, onePage: boolean, parkedRemote: Map<number, RemoteTask>, told: Set<string>,
 *   seen: Set<string>, oversize: Set<string>, missing: Map<string, number>, digests: Map<string, string>,
 *   forbidden: Map<number | string, string>, lastRemote: Map<number, RemoteTask> }} Cache
 *   `lastRemote`: the task of each line with an open conflict, as this load last listed or read it; an incremental run
 *   that does not list the task takes it from here, not from a read per run (thymer-todo-18s2).
 *   `forbidden` (task ID to its `updated`): the tasks whose write a project shared read-only refused in this load; no
 *   write to one is planned again until it changes (thymer-todo-cn8). A refused create keys its line's GUID to the
 *   task it sent (thymer-todo-djr).
 *   `digests` ("t:line:blob", "v:vid:id"): the content digests of files and attachments read this load; both keys name
 *   content that does not change, so a dry run's reads serve its apply (thymer-todo-4is).
 *   `missing`: when this load first found a linked line gone while a migration settles (thymer-todo-d9e).
 *   `knownRecords` (guid to record GUID) is an addition to the design's Cache: a tombstone
 *   of a deleted Thymer line needs the record the line lived in. `seen` ("vid:id"): the attachments this device saw a
 *   line of, so it may delete one whose line is gone at once (thymer-todo-mmu). `oversize` ("v:vid:id", "t:blob"): the
 *   files found over MAX_FILE_BYTES only when moved, though their stated size is less; not read again (thymer-todo-dow).
 *   `told`: the warnings given in this load, each once; never pruned, as it is meant to last the load and is bounded
 *   by the distinct file names (thymer-todo-7ux) and rejected tasks (thymer-todo-4ddv).
 * @typedef {{ class: "network" | "auth" | "rate" | "server" | "missing" | "forbidden" | "invalid", status?: number,
 *   message: string, written?: Partial<Task> & { reserved?: ReservedKind[] }, created?: number }} RemoteError
 *   `forbidden` (an addition, thymer-todo-dr1): a write the task's project refuses (shared read-only); that step is
 *   skipped with one warning, and the run goes on. `invalid` (an addition, thymer-todo-7jt6): a write the server
 *   rejects as invalid for its task (HTTP 400, 412, 413 or 422); skipped the same way. `written` (an addition,
 *   thymer-todo-3e9m, thymer-todo-8v0f): a write of several requests failed after some landed; it holds each field they
 *   overwrote with the value Vikunja holds now: the task fields of an update (a parent whose old relation is gone and
 *   whose new one is not there yet reads as what is left), `reserved` of a park, the labels of a create. `created` (an
 *   addition, thymer-todo-chus): the task a create made before a later request of it failed.
 * @typedef {{ class: "store", op: string, message: string }} StoreError
 * @typedef {{ op: "create" | "update" | "park" | "delete" | "link" | "restore" | "resolve",
 *   side: "thymer" | "vikunja", ref: string | number, changed?: Partial<Task>,
 *   expect?: Expect, title: string, why?: ReservedKind }} PlannedWrite
 *   `title` is an addition: the breaker prompt and the Activate confirmation name the task, not its ref.
 * @typedef {{ id: string, collectionGuid: string, projectId: number, deleteMode: "flag" | "delete",
 *   prefer: "none" | "thymer" | "vikunja", active: boolean }} Pair
 * @typedef {{ baseUrl: string, intervalMinutes: number, fullMinutes: number, pairs: Pair[] }} Config
 * @typedef {{ instance: string, until: number }} Lease
 * @typedef {{ guid: string, vikunjaId: number, field: keyof Task, local: any, remote: any, at?: number, rich?: true }} ConflictEntry
 *   `rich` (an addition, thymer-todo-7gj): a description conflict Vikunja's refusal opened; it waits for a pick.
 *   `at` (an addition, thymer-todo-xkj): when a history row was logged; the trim and the plugin order rows by it.
 * @typedef {{ guid: string, vikunjaId: number, side: "thymer" | "vikunja", recordGuid: string | null,
 *   at: number, reason: "deleted" | "delete-mode", survivor: Task, base: Task | null,
 *   mode: "flag" | "delete" }} TombstoneEntry
 * @typedef {"conflict" | "history" | "tombstone"} LogKind
 * @typedef {{ id: string, entry: any, picked: "local" | "remote" | "both" | boolean | null, incomplete?: true }} LogRow
 *   `incomplete` (an addition, bj6.204): a conflict entry with a choice line missing.
 * @typedef {{ target: string[], conflicts: string[], tombstones: string[], rebuild?: boolean, server: string | null,
 *   older?: boolean, migrated?: number }} Roles
 *   `older`: an older build's claim is still in the pair's collection; `migrated`: when `migrate` last moved task lines.
 *   Record GUIDs that claim each role, lowest first. `rebuild` (an addition, bj6.99): Activate created the
 *   target, so a marked task whose line is gone is damage to repair, not a deletion; set until a clean complete run.
 *   `server` (an addition, bj6.260): what `server` returns, read with the same scan.
 *
 * @typedef {{
 *   list(pair: Pair): Promise<LocalTask[]>,
 *   locate(pair: Pair, guid: string): Promise<"in-scope" | "elsewhere" | "gone">,
 *   create(pair: Pair, task: Task, meta: Meta | RestoreMark | null, parentGuid: string | null, recordGuid?: string | null): Promise<string>,
 *   update(guid: string, changed: Partial<Task>, expect: Task, parentGuid: string | null | undefined, pair: Pair): Promise<"done" | "stale">,
 *   setMeta(guid: string, meta: Meta | null): Promise<void>,
 *   park(guid: string, kind: ReservedKind | null, pair: Pair): Promise<"done" | "stale">,
 *   remove(guid: string, pair: Pair, expect: Task): Promise<"done" | "stale">,
 *   lease(pair: Pair): Promise<(Lease & { server: string | null }) | null>,
 *   setLease(pair: Pair, lease: Lease | null): Promise<void>,
 *   log(pair: Pair, kind: LogKind, entry: ConflictEntry | TombstoneEntry): Promise<string>,
 *   readLog(pair: Pair, kind: LogKind): Promise<LogRow[]>,
 *   dropLog(pair: Pair, kind: LogKind, ids: string[]): Promise<void>,
 *   pick(pair: Pair, kind: "conflict" | "tombstone", id: string, side?: "local" | "remote"): Promise<void>,
 *   roles(pair: Pair): Promise<Roles>,
 *   read(pair: Pair): Promise<{ roles: Roles, lines: LocalTask[] }>,
 *   ensureRecords(pair: Pair, opts?: { activate?: boolean }): Promise<Roles>,
 *   migrate(pair: Pair, hold?: () => Promise<void>, now?: () => number): Promise<void>,
 *   clearRebuild(pair: Pair): Promise<void>,
 *   server(pair: Pair): Promise<string | null>,
 *   setServer(pair: Pair, url: string | null): Promise<void>,
 *   forgetLinks(pair: Pair): Promise<void>,
 *   files(pair: Pair, taskGuid: string): Promise<{ files: LocalFile[], known?: Known } | null>,
 *   readFile(guid: string): Promise<(FileData & { blob: string }) | null>,
 *   addFile(pair: Pair, taskGuid: string, file: FileData & { id: number }, held?: () => Promise<boolean>): Promise<"done" | "stale">,
 *   stampFile(pair: Pair, guid: string, id: number, blob: string): Promise<"done" | "stale">,
 *   removeFile(pair: Pair, guid: string, id: number, taskGuid: string): Promise<"done" | "stale">,
 *   setKnown(taskGuid: string, known: Known): Promise<void>,
 * }} TaskStore
 *   `update` takes the pair so a move into another collection's record reads as stale (bj6.111); so do `remove`
 *   (an addition, bj6.241) and `park` (bj6.280): a line moved out of the collection or into a log record is not
 *   deleted or parked, and "stale" says nothing was written. `dropLog` takes the IDs of one kind (bj6.290): one read
 *   of the log record per call. `stampFile` stamps a line only while it still holds the file `blob`; `removeFile`
 *   deletes it only while it holds the file its stamp was made from (thymer-todo-ce9) under that task (thymer-todo-7dl). `files` reads a task's file lines
 *   and known set as `list` does, null for a task gone or out of the pair (thymer-todo-zr8, thymer-todo-57b). `addFile` asks `held` after its
 *   upload, which can outlast the lease, and before the line: false answers "stale" with no line (thymer-todo-awh).
 *   `server`, `setServer` and `forgetLinks` are additions (bj6.196): the server address the links belong to, null
 *   when none is stored or no target exists; `forgetLinks` clears the sync meta of every line of the pair, gives every
 *   tombstone Vikunja id 0 (a restore makes a fresh task), drops the conflict entries, and stores FORGETTING as the
 *   server first and FORGOTTEN last (bj6.242, bj6.267). A restore mark
 *   (RestoreMark) stays: it names a tombstone row, not a task (bj6.250). `lease` also returns the stored server, read
 *   from the same claim line (an addition, bj6.247): a run that holds the lease halts "server" once it changes.
 *   `read` (an addition, thymer-todo-6oa) answers `roles` and `list` from one scan: a run reads the pair once.
 *   `create` takes an optional record GUID (restores go to the original record) and `roles` and
 *   `ensureRecords` are additions to the design's port list: records and their roles are Thymer
 *   data, and the engine must see them to halt on a missing target or report two claims. `migrate` (an addition) moves
 *   what an older build stored into the current layout; it is idempotent. `pick` (an addition) stores the user's choice
 *   on a log entry, a side for a conflict and nothing for a tombstone; `readLog` returns it as `picked`. An `ensureRecords` that
 *   creates the target sets `Roles.rebuild`; `clearRebuild` (an addition) removes it (bj6.99).
 *
 * @typedef {{
 *   check(): Promise<{ result: "ok" | RemoteError["class"] | "insecure", version?: string, warning?: string, origin: string, fix?: string }>,
 *   list(projectId: number, opts?: { since?: string }): Promise<{ tasks: RemoteTask[], maxUpdated: string | null, onePage: boolean, needsFull: boolean }>,
 *   get(id: number): Promise<RemoteTask>,
 *   create(projectId: number, task: Task, markerGuid: string | null): Promise<number>,
 *   update(id: number, changed: Partial<Task>, expect: Task, markerGuid: string | null | undefined, projectId: number, force?: boolean): Promise<"done" | "stale" | "refused">,
 *   park(id: number, kind: ReservedKind | null, projectId: number): Promise<"done" | "stale">,
 *   remove(id: number, projectId: number, expect: Task): Promise<"done" | "stale">,
 *   onRequest(hook: (() => Promise<void>) | null): void,
 *   download(taskId: number, fileId: number, projectId?: number): Promise<ArrayBuffer | null | "stale">,
 *   attach(taskId: number, file: FileData, projectId: number): Promise<number | null | "stale">,
 *   detach(taskId: number, fileId: number, projectId: number): Promise<"done" | "stale">,
 * }} TaskRemote
 *   `list` answers each task once: both adapters key what they read by id.
 *   `download` answers null for a file over MAX_FILE_BYTES and reads no further (thymer-todo-dow).
 *   `attach` answers the new attachment's ID, null where the server did not take the file. `attach` and `detach`
 *   answer "stale" with no write for a task in another project (thymer-todo-x56); `download` with a `projectId` too,
 *   reading no file (thymer-todo-7y1).
 *   `onRequest` is an addition: the hook runs before every request attempt, so the engine can renew its lease or stop
 *   the run inside a slow step (bj6.150); its throw ends the request unsent. It runs once more after the answer, whose
 *   Thymer write must not outlast the lease either; that throw drops the answer (thymer-todo-hlx). `null` removes it.
 *   `projectId` of `update`, `park` and `remove` (an addition, bj6.201, bj6.239): a task in another project is not the
 *   pair's; update, park and remove return "stale" with no write (bj6.281). park and remove answer "done" for a task
 *   that is gone: nothing is left to park or delete (bj6.256, bj6.323). The scope and edit arguments of `update`, `park`
 *   and `remove`, here and in the store, are required: a caller cannot drop a check by leaving one out (thymer-todo-567a).
 *   `update` answers "refused" (an addition, thymer-todo-7gj) where the new description would rewrite a block that
 *   holds more than plain text: every other field is written, the description is not. `force` (the user picked
 *   Thymer's text) writes it anyway.
 *
 * @typedef {{ store: TaskStore, remote: TaskRemote, cache: Cache, instance: string,
 *   now: () => number, config: Config, authBaseUrl: string,
 *   sleep?: (ms: number) => Promise<void>, cancelled?: () => boolean }} Deps
 *   `sleep` is optional (default: a timer); it is the lease confirmation wait. `cancelled` (optional, an addition,
 *   bj6.209): true once the plugin unloads; the run stops before its next step or request, halted "cancelled".
 * @typedef {{ mode: "dry" | "apply", kind: "full" | "incremental", allowInitialMatch: boolean,
 *   confirmBreaker: boolean, confirmedPlan?: PlannedWrite[] }} Opts
 * @typedef {{ created: number, updated: number, linked: number, adopted: number, parked: number,
 *   deleted: number, restored: number, repaired: number, conflicts: number, skipped: number,
 *   stale: number, attached: number, detached: number }} Counts
 * @typedef {{ kind: Opts["kind"], mode: Opts["mode"], counts: Counts,
 *   plan?: PlannedWrite[], breaker?: PlannedWrite[], conflicts: ConflictEntry[],
 *   errors: (RemoteError | StoreError)[], cycles: number,
 *   halted?: "config" | "lease" | "breaker" | "error" | "inactive" | "target-missing" | "plan-changed" | "server" | "cancelled" | "incomplete",
 *   reason?: string, watermark?: string, warnings?: string[] }} Report
 *   `warnings`: what a run left out and tells once per plugin load (`Cache.told`).
 *   `reason` (a short text for a `config`, `server` or `incomplete` halt) is an addition. `server` (bj6.196): the links belong to
 *   another server address than `config.baseUrl`; `cancelled` (bj6.209): `deps.cancelled` said stop. `cycles` counts the lines and tasks
 *   on a parent cycle: a warning, not an error.
 * @typedef {{ linkedPairs: number, localCount: number, remoteCount: number, doubleClaims: string[],
 *   unlinked: string[], parked: { local: number, remote: number }, roleConflicts: string[] }} AuditReport
 */

export const BREAKER = (/** @type {number} */ links) => Math.max(3, Math.ceil(0.1 * links));
const TOMBSTONE_KEEP = 500;
const HISTORY_KEEP = 500;
/** The one warning for writes a read-only project refuses (thymer-todo-dr1). @param {Pair} pair */
const forbiddenText = (pair) => `Vikunja refused a write: the token's user may only read project ${pair.projectId}. Those tasks are not synced to Vikunja.`;
/** A write Vikunja refuses for its task alone: a read-only project's (thymer-todo-dr1) or an invalid one (thymer-todo-7jt6).
 * @param {unknown} e @returns {RemoteError | null} */
const refusal = (e) => (isTyped(e) && (e.class === "forbidden" || e.class === "invalid") ? /** @type {RemoteError} */ (e) : null);
/** A refused write (`refusal`): the task is skipped, with one warning per load for each read-only project
 * (thymer-todo-dr1) and each rejected task (thymer-todo-4ddv), and no write to `task` is planned again until it
 * changes (thymer-todo-cn8). `title` names the task in the invalid warning.
 * @param {Pair} pair @param {Deps} deps @param {Report} rep @param {RemoteError} e @param {string} title @param {RemoteTask} [task] */
const skipRefused = (pair, deps, rep, e, title, task) => {
  rep.counts.skipped++;
  if (task) deps.cache.forbidden.set(task.id, task.updated);
  const text = e.class === "forbidden" ? forbiddenText(pair)
    : `Vikunja rejected a write for "${title}" (${e.message}). Tasks it rejects are not synced to Vikunja until they change.`;
  if (deps.cache.told.has(text)) return;
  deps.cache.told.add(text);
  (rep.warnings ??= []).push(text);
};
/** A write to `t` was refused in this load and `t` is unchanged since: none is planned again (thymer-todo-cn8).
 * @param {Cache} cache @param {RemoteTask} t */
const refusedBefore = (cache, t) => cache.forbidden.get(t.id) === t.updated;
const TRIM_CHUNK = 50; // one log read per chunk; a chunk must end within LEASE_MS - LEASE_RENEW_MS (90 s)
const LEASE_MS = 120_000;
// Renewed at most this long ago before each request: the longest gap between two checks, one request with a 60 s
// Retry-After wait and a 20 s timeout (80 s), stays below LEASE_MS - LEASE_RENEW_MS (bj6.150).
export const LEASE_RENEW_MS = 30_000;
const LEASE_CONFIRM_MS = 2_000;
const LEASE_FUTURE_CAP_MS = 240_000;
export const ORPHAN_GRACE_MS = 10 * 60_000;
/** How long after `migrate` moved task lines a line found gone waits ORPHAN_GRACE_MS first (thymer-todo-d9e). */
const MIGRATE_SETTLE_MS = 24 * 3600_000;
export const TIMEOUT_MS = 20_000;
export const RETRY_MAX_MS = [1_000, 4_000, 16_000];
export const RETRY_AFTER_CAP_MS = 60_000;
/** One attempt to move a file: longer than a request, and with the longest retry wait of a download still under the
 * 90 s a lease renewal leaves. */
export const TRANSFER_TIMEOUT_MS = 60_000;
/** A larger file stays where it is. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const META_VERSION = 2; // 2: a single date on a line is the due date; 1 also wrote a lone start there
export const TESTED_VERSION = "v2.8.0";

// The shared rules (bj6.21): vikunja.js, thymer.js and test/fakes.js import these, never copy them.
/** The id in thymer-plugin.json: the prefix of the plugin's storage keys and line-meta keys. */
export const PLUGIN_ID = "davdittrich.vikunja-sync";
/** The states one side records about a task on the other: labels in Vikunja, tags in Thymer. */
export const RESERVED_KINDS = /** @type {const} */ (["deleted", "moved", "duplicate", "unmatched"]);
/** A date without a time, with year, month and day as groups. No g flag, so test and exec keep no state. */
export const DATE_ONLY = /^(\d{4})-(\d\d)-(\d\d)$/;
export const FIELDS = /** @type {const} */ (["title", "done", "due", "start", "labels", "description", "parent", "priority", "assignees"]);
/** The fields a task may lack: absent is "not stated", never a default. */
const OPTIONAL = /** @type {const} */ (["priority", "assignees"]);
/** `cur` without the optional fields `expect` does not state, so a base of an older build still matches. @param {Task} cur @param {Task} expect @returns {Task} */
export const comparable = (cur, expect) => ({ ...cur, ...Object.fromEntries(OPTIONAL.filter((f) => expect[f] === undefined).map((f) => [f, undefined])) });

/** @param {unknown} a @param {unknown} b */
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** @param {object} o */
const has = (o) => Object.keys(o).length > 0;
/** @param {any} o @param {string} k @param {unknown} v */
const put = (o, k, v) => {
  o[k] = v;
};
/** The normal form of a server address: no query, fragment or trailing slash; host case and default port as URL has them. Throws on no URL. @param {string} url */
export const addressForm = (url) => {
  const u = new URL(url);
  return (u.origin + u.pathname).replace(/\/+$/, "");
};
/** Whether two spellings name one address (bj6.336); a text that is no URL (the markers below, an empty address) equals only itself. @param {string} a @param {string} b */
export const sameAddress = (a, b) => a === b || (URL.canParse(a) && URL.canParse(b) && addressForm(a) === addressForm(b));
/** The moved-server rule (bj6.196): the links belong to `stored`; null: no address was stored. @param {string | null} stored @param {string} url */
export const serverMoved = (stored, url) => stored !== null && !sameAddress(stored, url);
/** The stored server while the links are being forgotten: it matches no address, so every run halts "server" (bj6.242) and the plugin finishes the forget without asking (bj6.246). */
export const FORGETTING = "(links being forgotten)";
/** The stored server once the links are forgotten (bj6.267): every run halts "server" but Activate pair's, whose finished apply stores the configured address. */
export const FORGOTTEN = "(links forgotten)";
/**
 * The server halt, one owner for run()'s start, the lease confirmation and each renewal (bj6.267).
 * @param {string | null} stored @param {string} url @param {boolean} initial the run is Activate pair's (allowInitialMatch)
 */
const serverHalts = (stored, url, initial) => serverMoved(stored, url) && !(initial && stored === FORGOTTEN);
/** Links whose server nobody stored (bj6.275): no run may adopt the configured address for them. @param {string | null} stored @param {LocalTask[]} lines */
export const linksUnplaced = (stored, lines) => stored === null && lines.some((l) => l.meta?.vikunjaId !== undefined);
/** @param {unknown} e @returns {e is RemoteError | StoreError} */
export const isTyped = (e) => typeof e === "object" && e !== null && typeof (/** @type {any} */ (e).class) === "string";
/** @param {number} ms */
export const timer = (ms) => new Promise((r) => setTimeout(r, ms));
/** @param {Task} t */
const keyOf = (t) => JSON.stringify([t.title, t.due]);
/** @template K, V @param {V[]} xs @param {(x: V) => K} f */
export function groupBy(xs, f) {
  /** @type {Map<K, V[]>} */
  const m = new Map();
  for (const x of xs) {
    const k = f(x);
    const a = m.get(k);
    if (a) a.push(x);
    else m.set(k, [x]);
  }
  return m;
}

/** Code point order, as the design's normal form asks. @param {string} a @param {string} b */
function cmpCodePoint(a, b) {
  const x = Array.from(a, (c) => c.codePointAt(0) ?? 0);
  const y = Array.from(b, (c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return /** @type {number} */ (x[i]) - /** @type {number} */ (y[i]);
  return x.length - y.length;
}

/** @param {unknown} d @returns {string | null} */
function normDate(d) {
  if (d === null || d === undefined || d === "") return null;
  const s = String(d).trim();
  if (DATE_ONLY.test(s)) return s;
  if (s.startsWith("0001-01-01")) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  const iso = new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  return iso.endsWith("T12:00:00Z") ? iso.slice(0, 10) : iso; // both sides store a date as 12:00 UTC (bj6.317)
}

/** A hashtag that can be a Vikunja label; any other tag stays on its line and is not synced (bj6.283). */
export const HASHTAG = /^[\p{L}\p{M}\p{N}\/-]+$/u;

// What Thymer drops from a line segment (live probe of every BMP and SMP code point, bj6.191): 00-1f, 7f-a0, 1680,
// 180e, 2000-200d, 2028, 2029, 202f, 205f, 3000, feff, fffc. A space (20) is kept.
const LINE_BREAK = /[\x85\p{Zl}\p{Zp}]/gu;
const BLANK = /(?! )[\t\f\v\p{Zs}]/gu;
// The controls but tab and line feed (mapped above and kept), then 180e, 200b-200d, feff and fffc.
const DROPPED = new RegExp(`(?![\\t\\n])[\\p{Cc}${String.fromCodePoint(0x180e, 0x200b, 0x200c, 0x200d, 0xfeff, 0xfffc)}]`, "gu");

/** The text as a Thymer line can hold it: newline is its line break, a blank still parts words. @param {unknown} s */
export const storable = (s) => String(s).replace(/\r\n?/g, "\n").replace(LINE_BREAK, "\n").replace(BLANK, " ").replace(DROPPED, "");

/**
 * The normal form both adapters use: every comparison runs on it, so a character Thymer cannot store is never read
 * back as an edit.
 * @param {Partial<Task> & Record<string, any>} raw
 * @returns {Task}
 */
export function normalize(raw) {
  return {
    title: storable(raw.title ?? "").replace(/\s+/g, " ").trim(),
    done: Boolean(raw.done),
    due: normDate(raw.due),
    start: normDate(raw.start),
    labels: [...new Set((raw.labels ?? []).map((/** @type {unknown} */ s) => storable(s).trim().toLowerCase()).filter((s) => HASHTAG.test(s)))].sort(cmpCodePoint),
    description: storable(raw.description ?? "").split("\n").map((s) => s.trimEnd()).join("\n").trim(), // no adapter stores a trailing blank (bj6.109)
    parent: raw.parent ?? null,
    ...(inRange(raw.priority, 0, 5) ? { priority: raw.priority } : {}),
    ...(typeof raw.assignees === "string" ? { assignees: storable(raw.assignees).replace(/\s+/g, " ").trim() } : {}),
  };
}

export function newCache() {
  return /** @type {Cache} */ ({ knownLinks: new Map(), knownRecords: new Map(), watermark: null, onePage: false, parkedRemote: new Map(), told: new Set(), seen: new Set(), oversize: new Set(), missing: new Map(), digests: new Map(), forbidden: new Map(), lastRemote: new Map() });
}

const zeroCounts = () => /** @type {Counts} */ ({ created: 0, updated: 0, linked: 0, adopted: 0, parked: 0, deleted: 0, restored: 0, repaired: 0, conflicts: 0, skipped: 0, stale: 0, attached: 0, detached: 0 });

/** @param {string} host */
export const isLoopback = (host) => host === "localhost" || /^127(\.\d{1,3}){3}$/.test(host) || host === "[::1]";
/** The server address rule: https, or http to loopback (bj6.301). @param {URL} u */
export const isSafeUrl = (u) => u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u.hostname));
/** The text without the token, for every message a user sees (bj6.321). @param {unknown} text @param {string | null | undefined} token */
export const redact = (text, token) => (token ? String(text).split(token).join("***") : String(text)); // an empty token would split between every character
/** @param {unknown} n @param {number} lo @param {number} hi */
const inRange = (n, lo, hi) => typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi;

/** Validation before any request. @param {Pair} pair @param {Deps} deps @returns {string | null} */
function validate(pair, deps) {
  if (!deps.config.pairs.includes(pair)) return "pair is not in the configuration";
  return configProblem(deps.config, deps.authBaseUrl);
}

/** The configuration rules, shared with the settings dialog (bj6.54). @param {Config} c @param {string} authBaseUrl @returns {string | null} */
export function configProblem(c, authBaseUrl) {
  if (!inRange(c.intervalMinutes, 1, 60)) return "intervalMinutes out of range";
  if (!inRange(c.fullMinutes, 15, 1440)) return "fullMinutes out of range";
  const cols = new Set();
  const projects = new Set();
  const ids = new Set();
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

/**
 * Nodes that sit on a parent cycle.
 * @template K
 * @param {Map<K, K | null>} parentOf
 */
function cycles(parentOf) {
  /** @type {Set<K>} */ const bad = new Set();
  /** @type {Set<K>} */ const done = new Set();
  for (const start of parentOf.keys()) {
    /** @type {K[]} */ const path = [];
    /** @type {Map<K, number>} */ const idx = new Map();
    /** @type {K | null | undefined} */ let n = start;
    while (n !== null && n !== undefined && !done.has(n) && parentOf.has(n)) {
      const at = idx.get(n);
      if (at !== undefined) {
        for (const x of path.slice(at)) bad.add(x);
        break;
      }
      idx.set(n, path.length);
      path.push(n);
      n = parentOf.get(n);
    }
    for (const x of path) done.add(x);
  }
  return bad;
}

/** Log rows oldest first: by the time each was logged, then by read position; a row with no time (an older build's) is
 * oldest (thymer-todo-xkj). @template {LogRow} T @param {T[]} rows @returns {T[]} */
export function byAge(rows) {
  return [...rows].sort((a, b) => (a.entry.at ?? 0) - (b.entry.at ?? 0)); // stable: ties keep read position; a copy, callers reverse it
}

/** The number of ancestors of `key` among the items being ordered: creates and restores run parents first
 * (bj6.205). The guard ends a parent cycle, which ticked tombstones can hold.
 * @template K @param {K} key @param {(key: K) => K | undefined} up the parent within the set, undefined for none
 * @param {Map<K, number>} memo @param {number} [guard] @returns {number} */
function depth(key, up, memo, guard = 0) {
  const known = memo.get(key);
  if (known !== undefined) return known;
  const parent = up(key);
  const d = parent !== undefined && parent !== key && guard < 1000 ? 1 + depth(parent, up, memo, guard + 1) : 0;
  memo.set(key, d);
  return d;
}

/**
 * Field by field merge of one linked pair against its base.
 * @param {Task} Lv @param {Task} Rv @param {Task | null} B
 */
function mergeFields(Lv, Rv, B) {
  /** @type {Partial<Task>} */ const toLocal = {};
  /** @type {Partial<Task>} */ const toRemote = {};
  /** @type {Partial<Task>} */ const nb = {};
  /** @type {Array<keyof Task>} */ const conflicts = [];
  for (const f of FIELDS) {
    const lv = Lv[f];
    const rv = Rv[f];
    if (f === "assignees" && rv !== undefined) {
      // Vikunja's alone: a different local value is an edit in the field that shows it, and is overwritten (thymer-todo-6sa)
      put(nb, f, rv);
      if (!same(lv, rv)) put(toLocal, f, rv);
    } else if (same(lv, rv)) {
      if (lv !== undefined) put(nb, f, lv);
    } else if (rv === undefined) {
      if (B?.[f] !== undefined) put(nb, f, B[f]); // the task was read without it: no edit
    } else if (lv === undefined || (B && same(lv, B[f]))) {
      put(toLocal, f, rv);
      put(nb, f, rv);
    } else if (B && same(rv, B[f])) {
      put(toRemote, f, lv);
      put(nb, f, lv);
    } else {
      conflicts.push(f);
      // no value is a base for a waiting conflict: neither side may read as "unchanged"
      put(nb, f, B ? B[f] : undefined);
    }
  }
  return { toLocal, toRemote, nb: /** @type {Task} */ (nb), conflicts };
}

/**
 * @typedef {{ l: LocalTask, r: RemoteTask, base: Task | null, needMarker: boolean,
 *   mode: "linked" | "adopt-local" | "adopt-remote" | "match",
 *   unparkL?: boolean, unparkR?: boolean }} PairItem
 * @typedef {{ pairs: PairItem[], newLocal: Array<{ l: LocalTask, copy: boolean }>, newRemote: RemoteTask[],
 *   lostRemote: Array<{ l: LocalTask, kind: "gone" | "moved" }>,
 *   lostLocal: Array<{ r: RemoteTask, guid: string, kind: "gone" | "moved" }>,
 *   dupRemote: RemoteTask[], dupLocal: LocalTask[],
 *   skipped: number, doubleClaims: string[], liveL: LocalTask[], liveR: RemoteTask[],
 *   parkedL: LocalTask[], parkedR: RemoteTask[], goneKnown: string[],
 *   localByGuid: Map<string, LocalTask>, remoteById: Map<number, RemoteTask> }} Join
 * @typedef {{ stage: number, depth?: number, writes: PlannedWrite[], run: (renew: () => Promise<void>) => Promise<void>,
 *   task?: RemoteTask }} Step
 *   `task`: the Vikunja task the step writes; a refused write skips it until it changes (thymer-todo-cn8).
 *   `renew` is the lease check that runs between steps, for a step with a slow store write inside (thymer-todo-awh).
 *   `depth` orders the steps of one stage, parents first (bj6.287).
 */

/** The stored known attachments of a line, none where they are another task's. @param {{ known?: Known } | undefined} l @param {number | undefined} vid */
const knownOf = (l, vid) => new Set(l?.known && l.known.vid === vid ? l.known.ids : []);

/** A file line the known set does not account for: the task must be read before the line can be judged. @param {LocalTask} l @param {number} vid */
function newFiles(l, vid) {
  const ids = knownOf(l, vid);
  return (l.files ?? []).some((f) => f.name !== null && f.size <= MAX_FILE_BYTES && !(f.id !== null && ids.has(f.id)));
}

/**
 * The attachment writes of one task that was read (design: Attachments). A stamp counts only where its ID is known or
 * among the task's attachments; every other file line is new. New lines claim an attachment of the same name, size and
 * bytes first (`match`: a name and a size say nothing of the content, thymer-todo-bm8), then the missing lines are
 * added, then the deletions are named. `keep` is what stays known if nothing is written. `sure`: the known IDs whose
 * line this device saw, or whose known set is old enough that every device has its lines (thymer-todo-mmu).
 * @param {LocalFile[]} files @param {Set<number>} known @param {Attachment[]} attachments @param {Pair["deleteMode"]} mode
 * @param {(f: LocalFile, a: Attachment) => Promise<boolean>} match @param {Set<number>} sure
 */
async function filePlan(files, known, attachments, mode, match, sure) {
  const there = new Set(attachments.map((a) => a.id));
  const stamped = files.filter((f) => f.id !== null && (known.has(f.id) || there.has(f.id)));
  const held = new Set(stamped.map((f) => /** @type {number} */ (f.id)));
  const keep = new Set(held);
  /** @type {Array<{ file: LocalFile, id: number }>} */ const claim = [];
  /** @type {LocalFile[]} */ const upload = [];
  /** @type {Attachment[]} */ const add = [];
  /** @type {Attachment[]} */ const detach = [];
  /** @type {string[]} */ const big = [];
  /** The attachments a file replaced that cannot go up: they stay until it can (thymer-todo-5w8). */ const waits = new Set();
  for (const f of files) {
    if (stamped.includes(f) || f.name === null) continue;
    if (f.size > MAX_FILE_BYTES) {
      big.push(f.name);
      if (f.was !== undefined) waits.add(f.was);
      continue;
    }
    let a;
    for (const x of attachments.filter((x) => !held.has(x.id) && x.name === f.name && x.size === f.size)) {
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
      keep.add(a.id); // its line is gone: not added again, and in delete mode removed
      if (mode === "delete" && sure.has(a.id) && !waits.has(a.id)) detach.push(a);
    } else if (a.size > MAX_FILE_BYTES) big.push(a.name);
    else add.push(a);
  }
  const drop = mode === "delete" ? stamped.filter((f) => !there.has(/** @type {number} */ (f.id))) : [];
  return { claim, upload, add, detach, drop, big, keep };
}

/** The base of an adopted create: what it holds before its label and parent calls, so an interrupted one is no conflict
 * (thymer-todo-0gc). No other field has a base. */
const CREATED = /** @type {Task} */ ({ labels: /** @type {string[]} */ ([]), parent: null });

/** An attachment call that was not made or did nothing. */
const SKIPPED = Symbol("skipped");

/** The SHA-256 of the bytes, for a compare that needs no copy kept. @param {ArrayBuffer} a */
const digest = async (a) => new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", a)).join();

/**
 * Task states, in the order of the design: parked, double claim, linked, adopt-local,
 * adopt-remote, moved, deleted, new.
 * @param {Pair} pair @param {Deps} deps @param {"full" | "incremental"} kind
 * @param {LocalTask[]} local @param {RemoteTask[]} remoteTasks @param {boolean} isComplete
 * @param {Set<string>} [openGuids] lines with an open conflict: their base is not what Vikunja holds
 * @param {boolean} [rebuild] Roles.rebuild: a task whose line is gone gets a new line (bj6.99)
 * @param {boolean} [settling] a migration may still be on its way to this device (thymer-todo-d9e)
 * @returns {Promise<Join>}
 */
async function join(pair, deps, kind, local, remoteTasks, isComplete, openGuids = new Set(), rebuild = false, settling = false) {
  const { store, remote, cache } = deps;
  const localByGuid = new Map(local.map((l) => [l.guid, l]));
  const remoteById = new Map(remoteTasks.map((r) => [r.id, r]));
  const parkedL = local.filter((l) => l.reserved.length);
  const liveL = local.filter((l) => !l.reserved.length);
  const parkedR = remoteTasks.filter((r) => r.reserved.length);
  const liveR = remoteTasks.filter((r) => !r.reserved.length);
  /** @type {Join} */
  const j = {
    pairs: [], newLocal: [], newRemote: [], lostRemote: [], lostLocal: [], dupRemote: [], dupLocal: [],
    skipped: 0, doubleClaims: [], liveL, liveR, parkedL, parkedR, goneKnown: [], localByGuid, remoteById,
  };
  const handledL = new Set();
  const handledR = new Set();

  // Several Vikunja tasks name one line: the lowest ID keeps the link (full runs repair).
  const byMarker = groupBy(liveR.filter((r) => r.markerGuid), (r) => /** @type {string} */ (r.markerGuid));
  /** @type {Map<number, number>} */ const redirect = new Map();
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
    const [winner, ...losers] = /** @type {[RemoteTask, ...RemoteTask[]]} */ (rs);
    for (const loser of losers) {
      j.dupRemote.push(loser);
      handledR.add(loser.id);
      redirect.set(loser.id, winner.id);
    }
    byMarker.set(guid, [winner]);
  }

  /** @param {LocalTask} l */
  const vidOf = (l) => {
    const v = l.meta?.vikunjaId;
    return v === undefined ? null : (redirect.get(v) ?? v);
  };

  // Several Thymer lines name one Vikunja task: the line the marker names keeps the link.
  const claims = groupBy(liveL.filter((l) => vidOf(l) !== null), (l) => /** @type {number} */ (vidOf(l)));
  /** @type {Map<string, "copy" | "dup">} */ const loser = new Map();
  for (const [vid, ls] of claims) {
    if (ls.length < 2) continue;
    j.doubleClaims.push(`v:${vid}`);
    if (kind !== "full") {
      for (const l of ls) handledL.add(l.guid);
      handledR.add(vid);
      j.skipped++;
      continue;
    }
    ls.sort((a, b) => (a.guid < b.guid ? -1 : 1));
    const m = remoteById.get(vid)?.markerGuid ?? null;
    const owner = m ? localByGuid.get(m) : undefined;
    if (owner && ls.includes(owner)) {
      for (const l of ls) if (l !== owner) loser.set(l.guid, "copy");
    } else if (owner && !owner.reserved.length && vidOf(owner) === null) {
      for (const l of ls) loser.set(l.guid, "copy"); // the owner adopts by marker
    } else {
      for (const l of ls.slice(1)) loser.set(l.guid, "dup"); // the marker names none: the lowest GUID keeps it
    }
  }

  /** @param {number} vid @returns {Promise<{ r: RemoteTask } | { lost: "gone" | "moved" }>} */
  async function resolve(vid) {
    try {
      const r = await remote.get(vid);
      return r.projectId === pair.projectId ? { r } : { lost: "moved" }; // a 403 placeholder has projectId 0
    } catch (e) {
      if (isTyped(e) && e.class === "missing") return { lost: "gone" };
      throw e;
    }
  }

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
      if (rs && rs.length === 1 && !handledR.has(/** @type {RemoteTask} */ (rs[0]).id)) {
        const r = /** @type {RemoteTask} */ (rs[0]);
        handledR.add(r.id);
        j.pairs.push({ l, r, base: CREATED, needMarker: false, mode: "adopt-local" });
      } else if (rs) j.skipped++;
      else j.newLocal.push({ l, copy: false });
      continue;
    }
    let r = remoteById.get(vid);
    if (!r) {
      // Not listed since the watermark: unchanged since the last sync. Only a line its base still describes, parent
      // included if the parent line is linked (bj6.338), may lean on that: an edit needs the task as it is, and a deleted conflict row left a base that is
      // not what Vikunja holds (bj6.295).
      const pg = l.parentGuid === null ? null : localByGuid.get(l.parentGuid)?.meta?.vikunjaId;
      if (!isComplete && l.meta && !openGuids.has(l.guid) && !newFiles(l, vid) && (pg === undefined ? sameTask(l.task, l.meta.base, false) : sameTask({ ...l.task, parent: pg }, l.meta.base))) {
        r = { id: vid, projectId: pair.projectId, updated: "", task: l.meta.base, markerGuid: l.guid, reserved: [] };
      } else {
        // An open conflict's task as this load last saw it: unchanged since, as it is not listed (thymer-todo-18s2).
        const seen = !isComplete && openGuids.has(l.guid) && !newFiles(l, vid) ? cache.lastRemote.get(vid) : undefined;
        if (seen?.projectId === pair.projectId) r = structuredClone(seen); // a copy: a run may change its own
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
      if (other && !other.reserved.length) j.newLocal.push({ l, copy: true }); // a copied line
      else if (other) j.skipped++;
      else {
        handledR.add(r.id);
        j.pairs.push({ l, r, base, needMarker: true, mode: "adopt-remote" }); // the marker names a line that is gone
      }
    }
  }

  /** @type {RemoteTask[]} */ const orphans = [];
  for (const r of liveR) {
    if (handledR.has(r.id)) continue;
    if (r.markerGuid === null) {
      j.newRemote.push(r);
      continue;
    }
    const o = localByGuid.get(r.markerGuid);
    if (!o) orphans.push(r);
    else if (!o.meta && o.reserved.includes("unmatched")) {
      // the marker was written but the unpark failed (bj6.108): finish the match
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
      }
      else j.goneKnown.push(guid); // moved, parked or linked again: no longer this line's partner (bj6.147)
    }
  }
  for (const r of orphans) {
    const guid = /** @type {string} */ (r.markerGuid);
    // A task this device never linked may be a line it has not received yet: leave a young one alone
    // (a skipped orphan is judged again at the next full run; clock skew over the grace time disables this).
    if (!rebuild && !cache.knownLinks.has(guid) && deps.now() - Date.parse(r.updated) < ORPHAN_GRACE_MS) continue;
    const loc = await store.locate(pair, guid);
    // A task still here is not gone, only missing from the listing: another device moved it while this one listed
    // (thymer-todo-s41). It is judged again at the next run.
    // A line `migrate` moved into a new note may reach this device after the note leaves the old one: while a migration
    // settles, a line counts as gone once this load has found it missing for the grace time (thymer-todo-d9e). So does,
    // in delete mode, a line this load never linked: Thymer may not have delivered it yet (thymer-todo-9xv; the user's
    // decision: flag mode parks at once, as a restore undoes a park).
    const late = settling || (pair.deleteMode === "delete" && !cache.knownLinks.has(guid));
    const since = loc === "gone" && late && !rebuild ? (cache.missing.get(guid) ?? deps.now()) : null;
    if (since !== null) cache.missing.set(guid, since);
    if (loc === "in-scope" || (since !== null && deps.now() - since < ORPHAN_GRACE_MS)) j.skipped++;
    else if (rebuild && loc === "gone") {
      // the target record was deleted and made again: damage, not a deletion; the task gets a new line (bj6.99)
      j.newRemote.push(r);
      j.goneKnown.push(guid);
    } else j.lostLocal.push({ r, guid, kind: loc === "elsewhere" ? "moved" : "gone" });
  }
  return j;
}

/**
 * The matching after the join, without I/O: links new lines and tasks to parked or new partners and names what to park.
 * Adds the matches to `j.pairs`.
 * @param {Join} j @param {Cache} cache @param {boolean} isComplete @param {boolean} allowInitialMatch
 */
function matchNew(j, cache, isComplete, allowInitialMatch) {
  // Parked-unmatched tasks that an un-parked task may link to.
  const parkedRemote = new Map(isComplete ? [] : cache.parkedRemote);
  for (const r of j.parkedR) parkedRemote.set(r.id, r);
  for (const r of j.liveR) parkedRemote.delete(r.id); // un-parked since cached: it joins as live (bj6.47)
  const unmatchedR = [...parkedRemote.values()].filter((r) => r.reserved.includes("unmatched"));
  const pairedL = new Set(j.pairs.map((p) => p.l.guid)); // a parked line its marker partner took in join (bj6.108)
  const tagL = groupBy(j.parkedL.filter((l) => l.reserved.includes("unmatched") && !pairedL.has(l.guid)), (l) => keyOf(l.task));
  /** @type {Array<{ l: LocalTask, kind: ReservedKind }>} */ const parkLocal = j.dupLocal.map((l) => ({ l, kind: "duplicate" }));
  /** @type {Array<{ r: RemoteTask, kind: ReservedKind }>} */ const parkRemote = [];

  let newLocal = j.newLocal;
  let newRemote = j.newRemote;
  const takenL = new Set();
  const takenR = new Set();
  // A parked task that names a new line: its marker was written, then the unpark failed (bj6.123). It links by the
  // marker, whatever the line's title and due date are now; the key match below would miss a changed line.
  const markedR = new Map(unmatchedR.flatMap((r) => (r.markerGuid === null ? [] : [[r.markerGuid, r]])));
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
      const [x, r] = [/** @type {{ l: LocalTask, copy: boolean }} */ (xs[0]), /** @type {RemoteTask} */ (tagged[0])];
      j.pairs.push({ l: x.l, r, base: null, needMarker: true, mode: "match", unparkR: true });
      takenL.add(x.l.guid);
      takenR.add(r.id);
    }
  }
  for (const [k, rs] of groupBy(newRemote, (r) => keyOf(r.task))) {
    const tagged = tagL.get(k);
    if (rs.length === 1 && tagged?.length === 1) {
      const [r, l] = [/** @type {RemoteTask} */ (rs[0]), /** @type {LocalTask} */ (tagged[0])];
      j.pairs.push({ l, r, base: null, needMarker: true, mode: "match", unparkL: true });
      takenL.add(l.guid);
      takenR.add(r.id);
    }
  }
  newLocal = newLocal.filter((x) => !takenL.has(x.l.guid));
  newRemote = newRemote.filter((r) => !takenR.has(r.id));
  if (allowInitialMatch) {
    // A new pair links tasks with the same title and due date once; an ambiguous match is parked.
    const nl = groupBy(newLocal, (x) => keyOf(x.l.task));
    const nr = groupBy(newRemote, (r) => keyOf(r.task));
    const drop = new Set();
    for (const [k, a] of nl) {
      const b = nr.get(k);
      if (!b) continue;
      if (a.length === 1 && b.length === 1) {
        j.pairs.push({ l: /** @type {{ l: LocalTask }} */ (a[0]).l, r: /** @type {RemoteTask} */ (b[0]), base: null, needMarker: true, mode: "match" });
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
  // A copy is parked, never deleted, equal or not: Vikunja holds fields the sync does not see (bj6.198).
  for (const r of j.dupRemote) parkRemote.push({ r, kind: "duplicate" });
  return { parkedRemote, newLocal, newRemote, parkLocal, parkRemote };
}

/**
 * Every `TaskStore` method that lists or locates lines, with the line GUIDs an answer shows present. `watched` wraps
 * each one; a test fails on a store method that is neither here nor on its list of the others (thymer-todo-df7).
 * @type {{ [K in "list" | "read" | "locate" | "files"]: (out: Awaited<ReturnType<TaskStore[K]>>, ...args: Parameters<TaskStore[K]>) => string[] }}
 */
export const SHOWS_LINES = {
  list: (lines) => lines.map((l) => l.guid),
  read: (r) => r.lines.map((l) => l.guid),
  locate: (loc, _pair, guid) => (loc === "gone" ? [] : [guid]),
  files: (f, _pair, guid) => (f ? [guid] : []),
};

/**
 * `deps` whose every read that shows a line ends that line's wait (thymer-todo-d9e). An Audit or a run that stops
 * early counts as much as a full one.
 * @param {Deps} deps @returns {Deps}
 */
function watched(deps) {
  const { store, cache } = deps;
  /** @type {any} */
  const s = store;
  const wraps = Object.entries(SHOWS_LINES).map(([k, shows]) => [
    k,
    async (/** @type {any[]} */ ...args) => {
      const out = await s[k](...args);
      for (const g of /** @type {(o: unknown, ...a: any[]) => string[]} */ (shows)(out, ...args)) cache.missing.delete(g);
      return out;
    },
  ]);
  // inherits the rest: a spread would drop methods a store has from its prototype
  return { ...deps, store: Object.assign(Object.create(store), Object.fromEntries(wraps)) };
}

/** @param {Pair} pair @param {Deps} unwatched @returns {Promise<AuditReport>} */
export async function audit(pair, unwatched) {
  const deps = watched(unwatched);
  const { store, remote } = deps;
  const { roles, lines: local } = await store.read(pair); // one scan for both (thymer-todo-kx9u)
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
    roleConflicts: [...roles.target.slice(1), ...roles.conflicts.slice(1), ...roles.tombstones.slice(1)],
  };
}

/**
 * Sync one pair: list, join, merge, plan, gate, execute, report.
 * @param {Pair} pair @param {Deps} deps @param {Opts} opts
 * @returns {Promise<Report>}
 */
export async function sync(pair, deps, opts) {
  /** @type {Report} */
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

/**
 * The attachment steps of a run, after every task write (design: Attachments; moved out of run, thymer-todo-l9n).
 * @param {{ pair: Pair, deps: Deps, rep: Report, j: Join, newLocal: Array<{ l: LocalTask, copy: boolean }>, newRemote: RemoteTask[],
 *   guidToId: Map<string, number>, idToGuid: Map<number, string> }} o @returns {Promise<Step[]>}
 */
async function attachmentSteps({ pair, deps, rep, j, newLocal, newRemote, guidToId, idToGuid }) {
  const { store, remote, cache } = deps;
  const counts = rep.counts;
  /** @type {Step[]} */ const steps = [];
  let refused = false; // a token without attachment rights: no more attachment calls this run
  /** @param {string} key @param {string} text */
  const warn = (key, text) => {
    if (cache.told.has(key)) return;
    cache.told.add(key);
    (rep.warnings ??= []).push(text);
  };
  /** @param {string} name */
  const tooBig = (name) => warn(`big:${name}`, `Not synced, over ${MAX_FILE_BYTES / 1024 / 1024} MB: ${name}`);
  /** One attachment call: a refused token, a file or task that is gone, a body the server finds too large and a write a
   * read-only project refuses skip it; any other failure ends the run like every remote error.
   * @template T @param {() => Promise<T>} call @param {RemoteTask} [task] the task the call writes to */
  const transfer = async (call, task) => {
    if (refused || (task && refusedBefore(cache, task))) return SKIPPED;
    try {
      return await call();
    } catch (e) {
      if (!isTyped(e)) throw e;
      if (e.class === "auth") {
        refused = true;
        warn("attachments", "Attachments are not synced: the server refused the token. It needs tasks_attachments: read one, create, delete. Tasks sync as before.");
      } else if (/** @type {RemoteError} */ (e).status === 413) warn("413", "Attachments: the server or a proxy refused a file as too large.");
      else if (refusal(e)) skipRefused(pair, deps, rep, /** @type {RemoteError} */ (e), task?.task.title ?? "", task);
      else if (e.class !== "missing") throw e;
      return SKIPPED;
    }
  };
  /**
   * @param {string} title @param {LocalTask | undefined} l the line as listed @param {number | undefined} listed its task's ID, undefined for a new one
   * @param {Attachment[]} attachments @param {() => { guid: string | undefined, vid: number | undefined }} at the line and task when the step runs
   * @param {RemoteTask} [task] the listed task
   */
  const files = async (title, l, listed, attachments, at, task) => {
    const known = knownOf(l, listed);
    /** Each file and attachment is read once for the task, whatever the number of same-named candidates (thymer-todo-hrm). @type {Map<string, Promise<string | null>>} */
    const sums = new Map();
    /** @param {string} k @param {() => Promise<ArrayBuffer | null | undefined>} read */
    const sum = (k, read) => sums.get(k) ?? sums.set(k, cache.digests.has(k) ? Promise.resolve(/** @type {string} */ (cache.digests.get(k))) : read().then(async (b) => {
      const d = b instanceof ArrayBuffer ? await digest(b) : null;
      if (d !== null) cache.digests.set(k, d); // a failed read is tried again
      return d;
    })).get(k);
    /** The line holds the attachment's bytes. @param {number} vid @param {LocalFile} f @param {Attachment} a */
    const alike = async (vid, f, a) => {
      const mine = await sum(`t:${f.guid}:${f.blob}`, async () => (await store.readFile(f.guid))?.data);
      if (mine === null) return false;
      return mine === (await sum(`v:${vid}:${a.id}`, async () => {
        const b = await transfer(() => remote.download(vid, a.id));
        return b instanceof ArrayBuffer ? b : null;
      }));
    };
    const match = (/** @type {LocalFile} */ f, /** @type {Attachment} */ a) => alike(/** @type {number} */ (listed), f, a);
    const key = (/** @type {number | undefined} */ vid, /** @type {number} */ id) => `${vid}:${id}`;
    const old = deps.now() - (l?.known?.at ?? 0) >= ORPHAN_GRACE_MS;
    const sure = new Set([...known].filter((id) => old || cache.seen.has(key(listed, id))));
    for (const f of l?.files ?? []) if (f.id !== null) cache.seen.add(key(listed, f.id));
    // a file found too big when it was moved counts as big, whatever size is stated (thymer-todo-dow)
    const over = (/** @type {string} */ k) => cache.oversize.has(k);
    const mine = (l?.files ?? []).map((f) => (over(`t:${f.blob}`) ? { ...f, size: Infinity } : f));
    const theirs = attachments.map((a) => (over(`v:${listed}:${a.id}`) ? { ...a, size: Infinity } : a));
    const p = await filePlan(mine, known, theirs, pair.deleteMode, match, sure);
    p.big.forEach(tooBig);
    // a read-only project refused a write to the task: no upload or detach is planned until it changes (thymer-todo-ve6)
    if (task && refusedBefore(cache, task) && (p.upload.length || p.detach.length)) {
      counts.skipped++;
      p.upload.length = 0;
      p.detach.length = 0;
    }
    /** @param {PlannedWrite["op"]} op @param {PlannedWrite["side"]} side @param {string | number} ref @param {string | null} name @returns {PlannedWrite} */
    const write = (op, side, ref, name) => ({ op, side, ref, title: `${title}: ${name}` });
    const writes = [
      ...p.claim.map((c) => write("link", "thymer", c.file.guid, c.file.name)),
      ...p.upload.map((f) => write("create", "vikunja", f.guid, f.name)),
      ...p.add.map((a) => write("create", "thymer", a.id, a.name)),
      ...p.detach.map((a) => write("delete", "vikunja", a.id, a.name)),
      ...p.drop.map((f) => write("delete", "thymer", f.guid, f.name)),
    ];
    const sorted = (/** @type {Set<number>} */ ids) => [...ids].sort((a, b) => a - b);
    if (!writes.length) {
      if (same(sorted(known), sorted(p.keep))) return;
      writes.push({ op: "link", side: "thymer", ref: l?.guid ?? "", title });
    }
    steps.push({
      stage: 90,
      writes,
      async run(renew) {
        const { guid, vid } = at();
        if (guid === undefined || vid === undefined) return; // no task or no line this run
        // Read again under the lease: another device may have moved these files since this run read them (thymer-todo-zr8).
        const read = await store.files(pair, guid);
        if (!read) {
          counts.stale++;
          return;
        }
        const lines = new Map(read.files.map((f) => [f.guid, f]));
        const ids = new Set(read.files.map((f) => f.id));
        const stored = knownOf(read, vid);
        /** false counts a write left out: what it was planned on changed. @param {boolean} ok */
        const still = (ok) => {
          if (!ok) counts.stale++;
          return ok;
        };
        /** The line holds the file and stamp the plan read. @param {LocalFile} f */
        const asRead = (f) => lines.get(f.guid)?.id === f.id && lines.get(f.guid)?.blob === f.blob;
        // an attachment a file replaced stays until that file is up (thymer-todo-5w8)
        const waits = new Set(p.upload.flatMap((f) => (f.was === undefined ? [] : [f.was])));
        /** @type {unknown} */ let lost = null;
        const held = async () => {
          try {
            await renew();
            return true;
          } catch (e) {
            lost = e; // the store turns a throw into a StoreError: the step rethrows it after the call
            return false;
          }
        };
        // the plan's changes laid over the set stored now: IDs another device added since stay (thymer-todo-57b)
        const next = new Set([...[...stored].filter((id) => p.keep.has(id) || !known.has(id)), ...[...p.keep].filter((id) => !known.has(id))]);
        /** A line holds attachment `id` now. @param {number} id */
        const saw = (id) => {
          next.add(id);
          cache.seen.add(key(vid, id));
        };
        /** @param {"done" | "stale"} res */
        const done = (res) => {
          if (res === "stale") counts.stale++;
          return res === "done";
        };
        /** A stamp asks the lease first: the upload before it may have outlasted it (thymer-todo-wie). @param {LocalFile} f @param {number} id */
        const stamp = async (f, id) => {
          await renew();
          return done(await store.stampFile(pair, f.guid, id, /** @type {string} */ (f.blob)));
        };
        for (const c of p.claim) if (still(asRead(c.file)) && (await stamp(c.file, c.id))) saw(c.id);
        // Attachments that came since the plan: one may be a line's file, uploaded by a device that lost the lease before
        // its stamp. Claimed, not uploaded again (thymer-todo-wie).
        const planned = new Set(attachments.map((a) => a.id));
        const came = p.upload.length ? await transfer(() => remote.get(vid)) : SKIPPED;
        const late = came === SKIPPED ? [] : (came.attachments ?? []).filter((a) => !planned.has(a.id));
        for (const f of p.upload) {
          if (!still(asRead(f))) continue;
          let claimed = null;
          for (const a of late) {
            if (ids.has(a.id) || a.name !== f.name || a.size !== f.size || !(await alike(vid, f, a))) continue;
            claimed = a.id;
            break;
          }
          if (claimed !== null) {
            ids.add(claimed);
            if (f.was !== undefined) waits.delete(f.was);
            if (await stamp(f, claimed)) saw(claimed);
            continue;
          }
          const data = refused ? null : await store.readFile(f.guid);
          if (!data) continue;
          if (data.data.byteLength > MAX_FILE_BYTES) {
            tooBig(data.name); // the size Thymer states is a client's hint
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
          if (f.was !== undefined) waits.delete(f.was);
          if (await stamp({ ...f, blob: data.blob }, id)) saw(id);
        }
        for (const a of p.add) {
          if (!still(!ids.has(a.id))) continue; // a line holds it now
          const data = await transfer(() => remote.download(vid, a.id, pair.projectId));
          if (data === "stale") counts.stale++; // moved to another project since the plan
          if (data === SKIPPED || data === "stale") continue;
          if (data === null) {
            tooBig(a.name); // the size the task row states is no limit on the body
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
        /** @type {Set<number | null>} */ const left = new Set();
        for (const f of p.drop) {
          await renew(); // the call before may have outlasted the lease (thymer-todo-hlx)
          if (done(await store.removeFile(pair, f.guid, /** @type {number} */ (f.id), guid))) counts.detached++;
          else left.add(f.id);
        }
        for (const f of p.drop) if (!left.has(f.id)) next.delete(/** @type {number} */ (f.id));
        if (same(sorted(stored), sorted(next))) return;
        await renew();
        await store.setKnown(guid, { vid, ids: sorted(next), at: deps.now() });
      },
    });
  };
  for (const { l, r } of j.pairs) if (r.attachments) await files(l.task.title, l, r.id, r.attachments, () => ({ guid: l.guid, vid: r.id }), r);
  for (const { l } of newLocal) if (l.files) await files(l.task.title, l, undefined, [], () => ({ guid: l.guid, vid: guidToId.get(l.guid) }));
  for (const r of newRemote) await files(r.task.title, undefined, r.id, r.attachments ?? [], () => ({ guid: idToGuid.get(r.id), vid: r.id }), r);
  return steps;
}

/**
 * What the step builders of one run share (moved out of run, thymer-todo-k91e). `retry`: a task was left for the next
 * run, which must list it again, so the watermark stays.
 * @typedef {{ pair: Pair, deps: Deps, rep: Report, j: Join, guidToId: Map<string, number>, idToGuid: Map<number, string>,
 *   link: (guid: string, id: number) => void, lpar: (l: LocalTask) => string | null, rpar: (r: RemoteTask) => number | null,
 *   retry: boolean }} RunContext
 */

/** The unpark and create writes of the merge, create and restore steps. `unparked`: the tasks this run unparked.
 * @param {RunContext} c */
function writers({ pair, deps, rep, link }) {
  const { store, remote, cache } = deps;
  const counts = rep.counts;
  /** Tasks this run unparked: the cache forgets them as parked. A refused unpark keeps its task there (thymer-todo-9zu). @type {Set<number>} */
  const unparked = new Set();
  /** Unparks `t`; one a read-only project refuses, now or before, skips its task and the step goes on (thymer-todo-ve6).
   * A link needs an unparked task: the caller writes the link only on true (thymer-todo-9zu). @param {RemoteTask} t @returns {Promise<boolean>} */
  const unpark = async (t) => {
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
  };

  // The two create shapes (bj6.172). A new Vikunja task for a line carries the line's marker from the start.
  /** @param {string} guid @param {Task} t */
  const createTask = async (guid, t) => {
    const { assignees, ...rest } = t; // never sent: the new task has none, so its base states none yet
    // The priority always goes: Vikunja gives a task made without one its 0, and a base that does not state it reads a
    // later edit against that 0 as a conflict (thymer-todo-hnh).
    const sent = { ...rest, priority: rest.priority ?? 0 };
    /** Links the line; the base is what the create landed. The base states the empty assignees: Vikunja answers null for
     * them, read as "" (thymer-todo-m8c). @param {number} id @param {Partial<Task>} [part] the labels and parent of a create that failed after its task */
    const linkTo = async (id, part) => {
      link(guid, id);
      await store.setMeta(guid, { v: META_VERSION, vikunjaId: id, base: { ...sent, assignees: "", ...(part && { ...CREATED, ...part }) } });
    };
    let id;
    try {
      id = await remote.create(pair.projectId, sent, guid);
    } catch (e) {
      if (refusal(e)) cache.forbidden.set(guid, JSON.stringify(t)); // not sent again until the line changes: createRefused
      // A task the create made, still there: linked with what landed, so a later edit of it is no conflict (thymer-todo-chus).
      const made = isTyped(e) && e.class !== "missing" ? /** @type {RemoteError} */ (e) : null;
      if (made?.created !== undefined) await linkTo(made.created, made.written ?? {}).catch(() => {}); // the run's error matters more
      throw e;
    }
    await linkTo(id);
  };
  /** A new line for a Vikunja task gets its meta at once; the marker and the full base follow in `markLine`. The first
   * base holds only what the meta write itself leaves on the line: store.create writes the done status and the
   * description after it (bj6.140). Once it returns, the line is done, and the base must say so: a stale marker write
   * would else read a later Vikunja uncheck as unchanged (bj6.187).
   * @param {number} id @param {Task} t @param {string | null} pg @param {string | null} recordGuid @returns {Promise<string>} */
  const createLine = async (id, t, pg, recordGuid) => {
    const guid = await store.create(pair, t, { v: META_VERSION, vikunjaId: id, base: { ...t, done: false, description: "" } }, pg, recordGuid);
    link(guid, id);
    if (t.done) await store.setMeta(guid, { v: META_VERSION, vikunjaId: id, base: { ...t, description: "" } });
    return guid;
  };
  /** A stale task keeps the first base: the next run adopts the line. @param {string} guid @param {number} id @param {Task} t @param {Task} expect @returns {Promise<boolean>} */
  const markLine = async (guid, id, t, expect) => {
    const res = await remote.update(id, {}, expect, guid, pair.projectId);
    if (res === "stale") {
      counts.stale++;
      return false;
    }
    await store.setMeta(guid, { v: META_VERSION, vikunjaId: id, base: t });
    return true;
  };
  /** A create of `t` for line `guid` was refused in this load: none is planned again until the line changes
   * (thymer-todo-djr, thymer-todo-jbgq). @param {string} guid @param {Task} t */
  const createRefused = (guid, t) => cache.forbidden.get(guid) === JSON.stringify(t);
  return { unparked, unpark, createTask, createRefused, createLine, markLine };
}

/** The merge of each linked pair against its base, and the retirement of conflicts whose task is gone. A parent
 * cycle the merge would make is added to `badL` and `badR`, so it runs before every step that reads `lpar` or `rpar`.
 * `open` grows again during execute.
 * @param {RunContext} c @param {ReturnType<typeof writers>} w
 * @param {{ conflictRows: LogRow[], tombsOf: Map<string, LogRow[]>, newRemote: RemoteTask[], newRemoteIds: Set<number>,
 *   badL: Set<string>, badR: Set<number>, isComplete: boolean }} o */
function mergeSteps(c, { unpark }, { conflictRows, tombsOf, newRemote, newRemoteIds, badL, badR, isComplete }) {
  const { pair, deps, rep, j, guidToId, idToGuid, lpar, rpar } = c;
  const { store, remote, cache } = deps;
  const counts = rep.counts;
  const { remoteById } = j;

  /** @param {PairItem} p */
  const mergeOf = (p) => {
    const { l, r } = p;
    const lpg = lpar(l);
    const lp = lpg === null ? null : guidToId.get(lpg); // undefined: the parent line is not linked yet
    const rp0 = rpar(r);
    const rp = rp0 === null ? null : idToGuid.has(rp0) || newRemoteIds.has(rp0) ? rp0 : null;
    const Rv = { ...r.task, parent: rp };
    const Lv = { ...l.task, parent: lp === undefined ? rp : lp };
    // The base's parent reads through the same lens as Vikunja's: a task no longer of the pair is no parent (thymer-todo-n4g).
    const bp = p.base?.parent ?? null;
    const B = p.base && bp !== null && !idToGuid.has(bp) && !newRemoteIds.has(bp) ? { ...p.base, parent: null } : p.base;
    return { Lv, Rv, m: mergeFields(Lv, Rv, B), unlinked: lp === undefined };
  };
  const merged = new Map(j.pairs.map((p) => [p, mergeOf(p)]));
  /** Each task's conflict rows by field; a later row of one field wins. */
  const rowsOf = new Map([...groupBy(conflictRows, (row) => /** @type {string} */ (row.entry.guid))].map(([g, rs]) => [g, new Map(rs.map((row) => [/** @type {string} */ (row.entry.field), row]))]));
  /** @param {string} f @param {unknown} v */
  const logged = (f, v) => (f === "description" ? normalize({ description: /** @type {string} */ (v) }).description : v);
  /** The row still holds both sides' values; a 0.1.0 entry holds the raw description (bj6.125). @param {LogRow} row @param {keyof Task} f @param {Task} Lv @param {Task} Rv */
  const current = (row, f, Lv, Rv) => same(logged(f, row.entry.local), Lv[f]) && same(logged(f, row.entry.remote), Rv[f]);
  /** Every conflict row of a task's field, in log order: one lookup, not a scan per pair (thymer-todo-x3yt). */
  const rowsByField = groupBy(conflictRows, (row) => `${row.entry.guid}\0${row.entry.field}`);
  /** A row of the field holds a description Vikunja refused to rewrite (thymer-todo-7gj). @param {string} guid @param {keyof Task} f */
  const richOf = (guid, f) => (rowsByField.get(`${guid}\0${f}`) ?? []).some((row) => row.entry.rich === true);
  /** The side a conflict on `f` resolves to in this run: the preferred side, or the pick ticked on a current row; null
   * while it waits. The cycle check and the merge below both ask it (bj6.202).
   * @param {string} guid @param {keyof Task} f @param {Task} Lv @param {Task} Rv @returns {"local" | "remote" | null} */
  const sideOf = (guid, f, Lv, Rv) => {
    // A description Vikunja refused to rewrite waits for a pick under any preference: a preference is about values,
    // not about losing a link or a checklist (thymer-todo-7gj, the user's decision).
    if (pair.prefer !== "none" && !richOf(guid, f)) return pair.prefer === "thymer" ? "local" : "remote";
    // any current row's pick: another device's unpicked row of the field may be read later (thymer-todo-ued)
    for (const row of rowsByField.get(`${guid}\0${f}`) ?? []) if (current(row, f, Lv, Rv) && (row.picked === "local" || row.picked === "remote")) return row.picked;
    return null;
  };
  // The merge can join Thymer's parent edit of one task with Vikunja's of another into a cycle that neither side
  // held (bj6.48), and so can a resolved parent conflict (bj6.202): check the parents each side holds after this run
  // and keep the parent link off both sides of each member. An open conflict leaves each side its own parent.
  /** @type {Map<number, number | null>} */ const localAfter = new Map(newRemote.map((r) => [r.id, rpar(r)]));
  /** @type {Map<number, number | null>} */ const remoteAfter = new Map(localAfter);
  for (const [p, { Lv, Rv, m }] of merged) {
    const side = m.conflicts.includes("parent") ? sideOf(p.l.guid, "parent", Lv, Rv) : "merged";
    const won = side === "local" ? Lv.parent : side === "remote" ? Rv.parent : (m.nb.parent ?? null);
    localAfter.set(p.r.id, side === null ? Lv.parent : won);
    remoteAfter.set(p.r.id, side === null ? Rv.parent : won);
  }
  const badM = new Set([...cycles(localAfter), ...cycles(remoteAfter)]);
  /** Pairs whose parent conflict this cycle check overrides: its row and pick stay, so the pick is not lost (bj6.261). */
  /** @type {Set<PairItem>} */ const held = new Set();
  for (const id of badM) {
    const guid = idToGuid.get(id);
    if (!badR.has(id) && !(guid !== undefined && badL.has(guid))) rep.cycles++;
    badR.add(id);
    if (guid !== undefined) badL.add(guid);
  }
  if (badM.size) {
    for (const p of j.pairs) {
      if (!badM.has(p.r.id)) continue;
      if (merged.get(p)?.m.conflicts.includes("parent")) held.add(p);
      merged.set(p, mergeOf(p));
    }
  }

  /** @type {Step[]} */ const steps = [];
  /** @type {ConflictEntry[]} */ const open = [];
  for (const p of j.pairs) {
    const { l, r } = p;
    const { Lv, Rv, m, unlinked } = /** @type {ReturnType<typeof mergeOf>} */ (merged.get(p));
    const { toLocal, toRemote, nb } = m;
    // The local parent line is not linked yet: its parent is unknown, so the base keeps the old one (bj6.277).
    if (unlinked && p.base) put(nb, "parent", p.base.parent);
    /** @type {ConflictEntry[]} */ let history = [];
    /** @type {ConflictEntry[]} */ const fresh = [];
    /** @type {typeof conflictRows} */ const drop = [];
    const rows = rowsOf.get(l.guid) ?? new Map();
    for (const [f, row] of rows) if (!m.conflicts.includes(/** @type {keyof Task} */ (f)) && !(f === "parent" && held.has(p))) drop.push(row);
    let force = false; // the user picked Thymer's text over a description Vikunja refused to rewrite (thymer-todo-7gj)
    const opened = open.length;
    for (const f of m.conflicts) {
      const rich = richOf(l.guid, f);
      const entry = /** @type {ConflictEntry} */ ({ guid: l.guid, vikunjaId: r.id, field: f, local: Lv[f], remote: Rv[f], ...(rich ? { rich } : {}) });
      const row = rows.get(f);
      const side = sideOf(l.guid, f, Lv, Rv);
      if (side === "local" && rich) force = true;
      if (side) {
        const winner = side === "local" ? Lv[f] : Rv[f];
        put(side === "local" ? toRemote : toLocal, f, winner);
        put(nb, f, winner);
        if (pair.prefer !== "none") history.push(entry);
        if (row) drop.push(row);
      } else if (row && !row.incomplete && current(row, f, Lv, Rv)) open.push(entry); // waiting: both values are in the log already
      else {
        // a side changed since it was logged, or a choice line is missing (bj6.204): rewrite and clear the tick
        if (row) drop.push(row);
        fresh.push(entry);
        if (rep.mode === "dry") open.push(entry); // a run that writes reports it once it is logged (thymer-todo-2ite)
      }
    }
    // No Vikunja write is planned, but Thymer's side still syncs.
    const invalidKey = JSON.stringify([toRemote, p.needMarker, r.updated]); // an invalid write's memory: the write and the task it went to (thymer-todo-7jt6)
    const refused = (has(toRemote) || p.needMarker || p.unparkR) && (refusedBefore(cache, r) || cache.forbidden.get(l.guid) === invalidKey);
    if (refused) {
      // The fields a project shared read-only refuses keep their base: they are not synced (thymer-todo-sj8). Their
      // conflict rows stay, picks included, until the value is written (thymer-todo-gco); their losers stay unwritten.
      const fs = Object.keys(toRemote);
      for (const f of fs) put(nb, f, p.base?.[/** @type {keyof Task} */ (f)]);
      for (const row of drop.filter((x) => fs.includes(x.entry.field) && m.conflicts.includes(x.entry.field))) drop.splice(drop.indexOf(row), 1);
      for (const f of fs) delete toRemote[/** @type {keyof Task} */ (f)];
      history = history.filter((e) => !fs.includes(e.field));
      counts.skipped++;
      // A refused unpark leaves the task parked: the pair is skipped whole, with no link (thymer-todo-9zu), no conflict
      // and no write, until the task changes or a new load (thymer-todo-sixf).
      if (p.unparkR) {
        open.splice(opened);
        continue;
      }
    }
    const needMarker = p.needMarker && !refused;
    const toLocalParent = "parent" in toLocal;
    const needMeta = !l.meta || l.meta.vikunjaId !== r.id || !p.base || !same(nb, p.base);
    const writes = /** @type {PlannedWrite[]} */ ([]);
    const expect = { local: l.task, remote: r.task };
    const title = l.task.title;
    if (has(toRemote)) writes.push({ op: "update", side: "vikunja", ref: r.id, changed: toRemote, expect, title });
    if (has(toLocal)) writes.push({ op: "update", side: "thymer", ref: l.guid, changed: toLocal, expect, title });
    if (!writes.length && (needMarker || needMeta || p.unparkL || p.unparkR)) writes.push({ op: "link", side: needMarker ? "vikunja" : "thymer", ref: l.guid, title });
    for (const e of [...history, ...fresh]) writes.push({ op: "resolve", side: "thymer", ref: `${l.guid}:${e.field}`, title });
    for (const row of drop) writes.push({ op: "resolve", side: "thymer", ref: row.id, title });
    if (!writes.length) continue;
    steps.push({
      stage: 50,
      writes,
      async run(renew) {
        // Log before the overwrite, so a failed log cannot lose the loser's value (bj6.91).
        /** @type {string[]} */ const hist = [];
        for (const e of history) hist.push(await store.log(pair, "history", { ...e, at: deps.now() }));
        /** Vikunja's value now of each field a request of this step overwrote. @type {Partial<Task>} */ let landed = {};
        let local = false; // Thymer's write landed
        let readOnly = false; // Vikunja refused the write: the line stays linked, the refused fields wait
        let rich = false; // Vikunja refused to rewrite a rich description: it waits for a pick, with no base
        /**
         * The one owner of the step's records, at each end of the step (design: Early exits). A loser's history row stays
         * when its side's write landed, or may have; the base of each field is what both sides hold, so a write that
         * landed moves it and one that did not leaves it; a link this step makes stands only once the step is done.
         * @param {"done" | "short" | "gone" | "throw"} end "short": a write found its side changed, or the unpark was
         *   refused; "gone": the task is gone; "throw": a request failed and whether it landed is not known
         */
        const settle = async (end) => {
          /** @param {string} f */
          const over = (f) => end === "throw" || (f in toRemote ? f in landed : local);
          const unsent = hist.filter((_, i) => !over(/** @type {string} */ (history[i]?.field)));
          if (unsent.length) await store.dropLog(pair, "history", unsent); // the retry logs them once (bj6.55)
          const base = /** @type {Task} */ ({ ...nb });
          for (const f of /** @type {Array<keyof Task>} */ (Object.keys(toRemote))) put(base, f, f in landed ? landed[f] : p.base?.[f]);
          if (!local) for (const f of /** @type {Array<keyof Task>} */ (Object.keys(toLocal))) put(base, f, p.base?.[f]);
          if (rich) put(base, "description", undefined);
          const link = end === "done" || (p.mode !== "match" && end !== "gone" && (local || has(landed)));
          if (link && (!l.meta || l.meta.vikunjaId !== r.id || !p.base || !same(base, p.base))) await store.setMeta(l.guid, { v: META_VERSION, vikunjaId: r.id, base });
          if (end !== "done") return;
          if (p.mode === "match") counts.linked++;
          else if (p.mode !== "linked") counts.adopted++;
          // a conflict row whose picked value Vikunja refused stays until the value is written (thymer-todo-gco)
          const gone = drop.filter((row) => !(readOnly && row.entry.field in toRemote && !(row.entry.field in landed) && m.conflicts.includes(row.entry.field)));
          if (gone.length) await store.dropLog(pair, "conflict", gone.map((row) => row.id));
          for (const e of fresh) {
            await store.log(pair, "conflict", e);
            open.push(e);
            counts.conflicts++;
          }
        };
        // Thymer first: its stale check is the one that can end the step, so no Vikunja write lands before it.
        if (has(toLocal)) {
          const parentArg = toLocalParent ? (toLocal.parent == null ? null : (idToGuid.get(toLocal.parent) ?? null)) : undefined;
          if ((await store.update(l.guid, toLocal, l.task, parentArg, pair)) === "stale") {
            counts.stale++;
            c.retry = true;
            return settle("short");
          }
          local = true;
          counts.updated++;
        }
        if (has(toRemote) || needMarker) {
          let res;
          try {
            res = await remote.update(r.id, toRemote, r.task, needMarker ? l.guid : undefined, pair.projectId, force);
          } catch (e) {
            if (!isTyped(e)) throw e; // a halt: no Thymer write may follow it
            landed = /** @type {RemoteError} */ (e).written ?? {};
            if (e.class === "missing") {
              counts.skipped++; // gone during the update: the next run's join and breaker handle it
              c.retry = true;
              return settle("gone");
            }
            const why = refusal(e);
            if (!why) {
              await renew().then(() => settle("throw")).catch(() => {}); // the run's error matters more than the base
              throw e;
            }
            // A project shared read-only refused the write (thymer-todo-sj8), or the server rejected it as invalid
            // (thymer-todo-7jt6): Thymer's side, a line's unpark and the meta are still written, so the line stays linked,
            // unless the task needs an unpark (below).
            readOnly = true;
            // an invalid write waits for a change on either side, such as a shortened tag
            if (why.class === "invalid") cache.forbidden.set(l.guid, invalidKey);
            skipRefused(pair, deps, rep, why, title, why.class === "forbidden" ? r : undefined);
          }
          if (res === "stale") {
            counts.stale++;
            c.retry = true;
            return settle("short");
          }
          if (res) landed = { ...toRemote };
          if (res === "refused") {
            // Vikunja's description holds what Thymer's text cannot (a link, an image, a checklist): it waits for a pick,
            // and its base states none, so no later run reads either side as unchanged. The other fields are written.
            const e = /** @type {ConflictEntry} */ ({ guid: l.guid, vikunjaId: r.id, field: "description", local: Lv.description, remote: Rv.description, rich: true });
            await store.log(pair, "conflict", e);
            open.push(e);
            counts.conflicts++;
            delete landed.description;
            rich = true;
          }
          if (has(toRemote) && !readOnly) counts.updated++;
        }
        if (p.unparkL) await store.park(l.guid, null, pair);
        // A refused update or unpark writes no link: the line stays new, and a later run pairs it again by its marker or
        // key (thymer-todo-9zu).
        if (p.unparkR && (readOnly || !(await unpark(r)))) return settle("short");
        await settle("done");
      },
    });
  }
  // A conflict whose line and task are both gone resolves nothing: a complete listing retires it to the history with
  // its values (bj6.222).
  if (isComplete) {
    const live = new Set(j.liveL.map((l) => l.guid));
    for (const row of conflictRows) {
      const e = /** @type {ConflictEntry} */ (row.entry);
      if (live.has(e.guid) || remoteById.has(e.vikunjaId)) continue;
      const title = tombsOf.get(e.guid)?.[0]?.entry.survivor.title ?? e.guid; // the first tombstone of the guid names the task (bj6.257)
      steps.push({
        stage: 80,
        writes: [{ op: "resolve", side: "thymer", ref: row.id, title }],
        async run() {
          await store.log(pair, "history", { ...e, at: deps.now() });
          await store.dropLog(pair, "conflict", [row.id]);
        },
      });
    }
  }
  counts.conflicts = open.length;
  rep.conflicts = open;
  return { steps, open };
}

/** The steps of the ticked tombstones. A line whose repair is stale goes into `waiting`: its create step skips it.
 * `restoredIn`: each restored line's record, by line GUID.
 * @param {RunContext} c @param {ReturnType<typeof writers>} w
 * @param {{ tombRows: LogRow[], parkedRemote: Cache["parkedRemote"], waiting: Set<string> }} o */
async function restoreSteps(c, { unpark, createTask, createRefused, createLine, markLine }, { tombRows, parkedRemote, waiting }) {
  const { pair, deps, rep, j, guidToId, idToGuid, lpar } = c;
  const { store, remote, cache } = deps;
  const counts = rep.counts;
  const { localByGuid, remoteById } = j;
  /** @type {Step[]} */ const steps = [];

  /** Two devices can each have logged one loss: one restore, and it drops every row of it (thymer-todo-zpe). @param {LogRow} row */
  const loss = (row) => `${row.entry.guid}:${/** @type {TombstoneEntry} */ (row.entry).vikunjaId}`;
  const ticked = [...new Map(tombRows.filter((row) => row.picked === true).map((row) => [loss(row), row])).values()];
  const tickedByVid = new Map(ticked.map((row) => [/** @type {TombstoneEntry} */ (row.entry).vikunjaId, row]));
  const tickedByGuid = new Map(ticked.map((row) => [/** @type {TombstoneEntry} */ (row.entry).guid, row]));
  /** A restore follows the restore of its parent: by the line's parent when the line survives (Vikunja side), else by
   * the survivor's parent ID (bj6.205). @param {typeof tombRows[number]} row */
  const restoredAbove = (row) => {
    const e = /** @type {TombstoneEntry} */ (row.entry);
    const l = e.side === "vikunja" ? localByGuid.get(e.guid) : undefined;
    const pg = l ? lpar(l) : null;
    // Vikunja ID 0: the survivor's parent ID names a task of the old server, not a row here (bj6.329).
    const up = l ? (pg === null ? undefined : tickedByGuid.get(pg)) : e.vikunjaId === 0 || e.survivor.parent === null ? undefined : tickedByVid.get(e.survivor.parent);
    return up;
  };
  /** Lines a restore created, by the tombstone row their mark names (bj6.186). */
  const restoring = new Map(j.liveL.flatMap((l) => (l.restores === undefined ? [] : [[l.restores, l]])));
  /** The old Vikunja ID of a task restored as a new one, to its line: a child's survivor still names the old ID (bj6.205). @type {Map<number, string>} */
  const restoredAs = new Map();
  /** The record a restore put its line in, for the line's tombstone if it is deleted before a run lists it (bj6.315). @type {Map<string, string>} */
  const restoredIn = new Map();
  /** The tasks a restore links to a new line: the run does not park or delete them for their lost line (thymer-todo-1i5a). @type {Set<number>} */
  const taken = new Set();
  for (const row of ticked) {
    const e = /** @type {TombstoneEntry} */ (row.entry);
    // Vikunja ID 0: the links were forgotten (bj6.196), and the survivor's parent ID names a task of the old server.
    const sv = e.vikunjaId === 0 ? { ...e.survivor, parent: null } : e.survivor;
    /** @param {Task} t @returns {{ pg: string | null, t: Task }} */
    const nest = (t) => {
      const pg = t.parent === null ? null : (idToGuid.get(t.parent) ?? restoredAs.get(t.parent) ?? null);
      return { pg, t: { ...t, parent: pg === null ? null : (guidToId.get(pg) ?? null) } };
    };
    const drop = () => store.dropLog(pair, "tombstone", tombRows.filter((x) => loss(x) === loss(row)).map((x) => x.id));
    /** Both sides are gone: a fresh line from the survivor, marked with this tombstone, then its task. A retry finds the
     * marked line, so a create that applied but threw, or a failed drop, never makes a second line (bj6.141, bj6.186). */
    const recreate = async () => {
      const { pg, t } = nest(sv);
      // the line states no start without a due date, and no priority: the mark holds them for a retry (thymer-todo-pww, thymer-todo-sh4)
      const guid = await store.create(pair, t, { v: META_VERSION, restores: row.id, ...(t.start === null ? {} : { start: t.start }), ...(t.priority === undefined ? {} : { priority: t.priority }) }, pg, e.recordGuid);
      if (e.recordGuid !== null) restoredIn.set(guid, e.recordGuid);
      await drop();
      await createTask(guid, t);
      if (e.vikunjaId !== 0) restoredAs.set(e.vikunjaId, guid);
      counts.restored++;
    };
    /** @type {() => Promise<void>} */ let body = recreate;
    let side = /** @type {"thymer" | "vikunja"} */ ("thymer");
    let op = /** @type {PlannedWrite["op"]} */ ("restore");
    let stage = 30;
    const marked = restoring.get(row.id);
    if (marked) {
      // A restore that stopped after its line: finish what the create may have left at its defaults (done, the notes),
      // then drop the tombstone; the line is new, so the join creates its task at stage 10 (bj6.186).
      op = "resolve";
      stage = 5;
      if (e.vikunjaId !== 0) restoredAs.set(e.vikunjaId, marked.guid); // its task comes at stage 10, before a child's restore
      body = async () => {
        /** @type {Partial<Task>} */ const fix = {};
        if (!marked.task.done && sv.done) fix.done = true;
        const d = marked.task.description; // none or only the first note lines written (bj6.193)
        if (d !== sv.description && (d === "" || sv.description.startsWith(`${d}\n`))) fix.description = sv.description;
        if (has(fix)) {
          if ((await store.update(marked.guid, fix, marked.task, undefined, pair)) === "stale") {
            counts.stale++;
            c.retry = true;
            waiting.add(marked.guid); // edited meanwhile: keep the mark and the tombstone, and look again next run
            return;
          }
          Object.assign(marked.task, fix); // the create of its task reads the line as it is now
        }
        await drop();
      };
    } else if (e.side === "thymer" && j.liveL.some((l) => l.meta?.vikunjaId === e.vikunjaId)) {
      const parked = parkedRemote.get(e.vikunjaId);
      if (parked?.reserved.length && refusedBefore(cache, parked)) { // the tombstone waits until the task changes (thymer-todo-9zu)
        counts.skipped++;
        continue;
      }
      op = "resolve"; // a restore that stopped after its line: the join adopts it (bj6.141)
      body = async () => {
        // the unpark may be what failed (bj6.188); a refused one keeps the tombstone for a later run (thymer-todo-9zu)
        if (parked?.reserved.length && !(await unpark(parked))) return;
        await drop();
      };
    } else if (e.side === "thymer") {
      let cur = remoteById.get(e.vikunjaId) ?? null;
      if (!cur && e.vikunjaId !== 0) { // 0: the links were forgotten (bj6.196), the task is no task of this server
        try {
          cur = await remote.get(e.vikunjaId);
        } catch (err) {
          if (!(isTyped(err) && err.class === "missing")) throw err;
        }
        if (cur && cur.projectId !== pair.projectId) cur = null; // moved out of scope: restore a fresh task here (bj6.49)
      }
      // A parked task is linked to nothing: a park that ended after its label still names the lost line (thymer-todo-wur6);
      // so is one whose park or delete has not landed yet (thymer-todo-1i5a).
      if (cur && cur.markerGuid !== null && cur.markerGuid !== e.guid && !cur.reserved.length) {
        op = "resolve";
        body = drop; // the survivor gained a new link: only mark the tombstone resolved
      } else if (cur) {
        const c = cur;
        taken.add(c.id);
        body = async () => {
          const { pg, t } = nest(c.task);
          const guid = await createLine(c.id, t, pg, e.recordGuid);
          if (e.recordGuid !== null) restoredIn.set(guid, e.recordGuid);
          const free = !c.reserved.length || (await unpark(c));
          if (await markLine(guid, c.id, t, c.task)) counts.restored++;
          if (free) await drop(); // else the kept tombstone unparks the task at a later run, above (thymer-todo-9zu)
        };
      }
    } else {
      side = "vikunja";
      const l = localByGuid.get(e.guid);
      if (l && e.vikunjaId !== 0) restoredAs.set(e.vikunjaId, l.guid); // its new task is linked by now when a child's restore runs (bj6.251)
      // A live line with no link: the join creates or adopts its task, and a later run drops the tombstone (thymer-todo-fhz4).
      if (l && !l.meta && !l.reserved.length) continue;
      if (l?.meta) {
        op = "resolve";
        body = async () => {
          if (l.reserved.length) await store.park(l.guid, null, pair); // the unpark may be what failed (bj6.189)
          await drop();
        };
      } else if (l) {
        const pg = lpar(l);
        const sent = () => ({ ...l.task, parent: pg === null ? null : (guidToId.get(pg) ?? null) });
        if (createRefused(l.guid, sent())) { // refused in this load, unchanged since (thymer-todo-jbgq)
          counts.skipped++;
          continue;
        }
        body = async () => {
          // Unparked first: a create that lands in part leaves a live line, which the next run adopts by its marker.
          await store.park(l.guid, null, pair);
          await createTask(l.guid, sent());
          counts.restored++;
          await drop();
        };
      } else side = "thymer";
    }
    if (op === "resolve" && !marked) stage = 80;
    // a fresh memo per restore: a shared one would change the order inside a cycle of tombstones
    steps.push({ stage, depth: stage === 30 ? depth(row, restoredAbove, new Map()) : 0, writes: [{ op, side, ref: e.guid, title: sv.title }], run: body });
  }
  return { steps, restoredIn, taken };
}

/** @param {Pair} pair @param {Deps} deps @param {Opts} opts @param {Report} rep */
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
  // 1. List the Thymer side: one scan gives the roles and the lines (thymer-todo-6oa). A failed read ends the run.
  const { roles, lines: local } = await store.read(pair);
  if (!roles.target.length) {
    rep.halted = "target-missing";
    return;
  }
  // The links belong to the server they were made on: another address may be another server, and its task IDs name
  // other tasks. The user decides in the settings (bj6.196); until then no request and no write.
  const server = roles.server;
  if (serverHalts(server, deps.config.baseUrl, opts.allowInitialMatch)) {
    serverHalt(rep, server);
    return;
  }
  /** Writes that wait for the breaker and the lease (bj6.206): the missing log records and the first stored server. */
  const setup = async () => {
    if (!roles.conflicts.length || !roles.tombstones.length) await store.ensureRecords(pair);
    if (server === null) await store.setServer(pair, deps.config.baseUrl);
  };

  // List Vikunja. A failed read ends the run: no decision rests on partial data.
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

  // 2. Join.
  const tombRows = await store.readLog(pair, "tombstone");
  const conflictRows = await store.readLog(pair, "conflict");
  const tombsOf = groupBy(tombRows, (row) => /** @type {string} */ (row.entry.guid));
  const j = await join(pair, deps, opts.kind, local, remoteTasks, isComplete, new Set(conflictRows.map((row) => row.entry.guid)), roles.rebuild === true,
    roles.older === true || (roles.migrated !== undefined && deps.now() - roles.migrated < MIGRATE_SETTLE_MS));
  counts.skipped += j.skipped;
  const { localByGuid, remoteById } = j;

  const { parkedRemote, newLocal, newRemote, parkLocal, parkRemote } = matchNew(j, cache, isComplete, opts.allowInitialMatch);

  // Parent chains: a cycle is rejected and reported as a warning (`rep.cycles`), not as an error.
  const badL = cycles(new Map(local.map((l) => [l.guid, l.parentGuid])));
  const badR = cycles(new Map(remoteTasks.map((r) => [r.id, r.task.parent])));
  rep.cycles = badL.size + badR.size;
  /** @param {LocalTask} l */
  const lpar = (l) => (badL.has(l.guid) ? null : l.parentGuid);
  /** @param {RemoteTask} r */
  const rpar = (r) => (badR.has(r.id) ? null : r.task.parent);

  /** @type {Map<string, number>} */ const guidToId = new Map();
  /** @type {Map<number, string>} */ const idToGuid = new Map();
  /** @param {string} guid @param {number} id */
  const link = (guid, id) => {
    guidToId.set(guid, id);
    idToGuid.set(id, guid);
  };
  for (const p of j.pairs) link(p.l.guid, p.r.id);
  /** @type {RunContext} */ const c = { pair, deps, rep, j, guidToId, idToGuid, link, lpar, rpar, retry: false };
  const w = writers(c);
  const { unparked, createTask, createRefused, createLine, markLine } = w;
  const newRemoteIds = new Set(newRemote.map((r) => r.id));
  const newLocalGuids = new Set(newLocal.map((x) => x.l.guid));

  // 3. Merge each linked pair against its base.
  let { steps, open } = mergeSteps(c, w, { conflictRows, tombsOf, newRemote, newRemoteIds, badL, badR, isComplete });

  /** Logs a removal's tombstone, unless an open one of the same loss is there already: a retried park or delete
   * (bj6.107). A ticked one does not count: its restore may resolve it in this run.
   * @param {Omit<TombstoneEntry, "at" | "mode">} entry @returns {Promise<string>} the row's id */
  const tombOnce = async (entry) => {
    // An edit between the two tries is a new survivor: it gets its own row, or the restore would bring back the old one (bj6.192).
    const sameLoss = (/** @type {TombstoneEntry} */ x) => x.guid === entry.guid && x.vikunjaId === entry.vikunjaId && x.side === entry.side
      && sameTask(x.survivor, entry.survivor, true);
    return tombsOf.get(entry.guid)?.find((row) => row.picked !== true && sameLoss(row.entry))?.id
      ?? await store.log(pair, "tombstone", { ...entry, at: deps.now(), mode: pair.deleteMode });
  };

  // New tasks: creates, parents first.
  /** Restore lines whose repair was stale: no task this run (bj6.186). @type {Set<string>} */ const waiting = new Set();
  /** @type {Map<string, number>} */ const depthL = new Map();
  /** @param {string} guid */
  const newLineAbove = (guid) => {
    const l = localByGuid.get(guid);
    const pg = l ? lpar(l) : null;
    return pg && newLocalGuids.has(pg) ? pg : undefined;
  };
  for (const { l, copy } of newLocal) {
    const pg = lpar(l);
    const sent = () => ({ ...l.task, parent: pg === null ? null : (guidToId.get(pg) ?? null) });
    if (createRefused(l.guid, sent())) { // refused in this load, unchanged since (thymer-todo-djr)
      counts.skipped++;
      continue;
    }
    steps.push({
      stage: 10,
      depth: depth(l.guid, newLineAbove, depthL),
      writes: [{ op: "create", side: "vikunja", ref: l.guid, title: l.task.title }],
      async run() {
        if (waiting.has(l.guid)) return; // its restore is not finished: the line keeps its mark for the next run
        await createTask(l.guid, sent());
        counts.created++;
        if (copy) counts.repaired++;
      },
    });
  }
  /** @type {Map<number, number>} */ const depthR = new Map();
  /** @param {number} id */
  const newTaskAbove = (id) => {
    const r = remoteById.get(id);
    const pp = r ? rpar(r) : null;
    return pp !== null && newRemoteIds.has(pp) ? pp : undefined;
  };
  for (const r of newRemote) {
    steps.push({
      stage: 10,
      depth: depth(r.id, newTaskAbove, depthR),
      writes: [{ op: "create", side: "thymer", ref: r.id, title: r.task.title }],
      async run() {
        const pp = rpar(r);
        const pg = pp === null ? null : (idToGuid.get(pp) ?? null);
        const t = { ...r.task, parent: pg === null ? null : pp };
        const guid = await createLine(r.id, t, pg, null);
        if (await markLine(guid, r.id, t, r.task)) counts.created++;
      },
    });
  }

  // Restores: ticked tombstones, parents first.
  const restores = await restoreSteps(c, w, { tombRows, parkedRemote, waiting });
  steps.push(...restores.steps);
  const { restoredIn, taken } = restores;

  // Deletions, parks and moves; every removal writes its tombstone first.
  /** Lines whose loss was stale: their links stay known, so the next run judges them at once (thymer-todo-b09). @type {Set<string>} */
  const kept = new Set();
  /**
   * A task whose partner is lost: park a moved one; otherwise log its tombstone, then delete it or park it (bj6.173).
   * @param {"gone" | "moved"} kind @param {Omit<PlannedWrite, "op">} write the side that parks or deletes, with ref and title
   * @param {Omit<TombstoneEntry, "at" | "mode" | "reason">} lost @param {(k: ReservedKind) => Promise<"done" | "stale">} park "stale": the same, nothing parked (bj6.280, bj6.281)
   * @param {() => Promise<"done" | "stale" | void>} remove "stale": the task moved to another project, or the line out of the collection, meanwhile (bj6.239, bj6.241)
   * @param {() => Promise<"in-scope" | "elsewhere" | "gone">} [look] where the lost line is now
   * @param {RemoteTask} [task] the Vikunja task that is parked or deleted
   */
  const lose = (kind, write, lost, park, remove, look, task) => {
    const del = kind === "gone" && pair.deleteMode === "delete";
    const stale = () => {
      counts.stale++;
      kept.add(lost.guid);
    };
    steps.push({
      stage: 70,
      writes: [{ ...write, op: del ? "delete" : "park" }],
      task,
      async run() {
        // Looked at again under the lease: another device may have been writing while this run read (thymer-todo-s41).
        const now = await look?.();
        if (now === "in-scope") {
          stale();
          c.retry = true;
          return;
        }
        // a line that has turned up elsewhere since the join is moved, not gone (thymer-todo-7bd)
        if (kind === "moved" || now === "elsewhere") {
          if ((await park("moved")) === "stale") stale();
          else counts.parked++;
          return;
        }
        const tomb = await tombOnce({ ...lost, reason: pair.deleteMode === "delete" ? "delete-mode" : "deleted" });
        let res;
        try {
          res = await (del ? remove() : park("deleted"));
        } catch (e) {
          // nothing was removed: as on stale; a park refused after its label landed parked the task (thymer-todo-61xi)
          if (refusal(e) && !(/** @type {RemoteError} */ (e).written)) await store.dropLog(pair, "tombstone", [tomb]);
          throw e;
        }
        if (res === "stale") {
          // Nothing was deleted or parked: drop the tombstone, or a restore would link a line to another project's task.
          await store.dropLog(pair, "tombstone", [tomb]);
          stale();
          return;
        }
        if (del) counts.deleted++;
        else counts.parked++;
      },
    });
  };
  for (const { l, kind } of j.lostRemote) {
    // A survivor's parent is a Vikunja ID, as every other survivor's: a listed line holds its parent in parentGuid (thymer-todo-rfs).
    const pg = lpar(l);
    const parent = pg === null ? null : (guidToId.get(pg) ?? l.meta?.base.parent ?? null);
    const lost = { guid: l.guid, vikunjaId: l.meta?.vikunjaId ?? 0, side: /** @type {const} */ ("vikunja"), recordGuid: l.recordGuid, survivor: { ...l.task, parent }, base: l.meta?.base ?? null };
    lose(kind, { side: "thymer", ref: l.guid, title: l.task.title }, lost, (k) => store.park(l.guid, k, pair), () => store.remove(l.guid, pair, l.task));
  }
  for (const { r, guid, kind } of j.lostLocal) {
    if (taken.has(r.id)) continue; // its restore links it to a new line in this run (thymer-todo-1i5a)
    const lost = { guid, vikunjaId: r.id, side: /** @type {const} */ ("thymer"), recordGuid: cache.knownRecords.get(guid) ?? null, survivor: r.task, base: null };
    lose(kind, { side: "vikunja", ref: r.id, title: r.task.title }, lost, (k) => remote.park(r.id, k, pair.projectId), () => remote.remove(r.id, pair.projectId, r.task), () => store.locate(pair, guid), r);
  }
  /** A task that gets no partner is parked; nothing is lost, so it gets no tombstone.
   * @param {PlannedWrite["side"]} side @param {PlannedWrite["ref"]} ref @param {string} title @param {ReservedKind} why
   * @param {() => Promise<"done" | "stale">} park @param {RemoteTask} [task] the Vikunja task that is parked */
  const parkOnly = (side, ref, title, why, park, task) => {
    steps.push({
      stage: 70,
      writes: [{ op: "park", side, ref, title, why }],
      task,
      async run() {
        if ((await park()) === "stale") {
          counts.stale++;
          return;
        }
        counts.parked++;
        if (why === "duplicate") counts.repaired++;
      },
    });
  };
  for (const { l, kind } of parkLocal) parkOnly("thymer", l.guid, l.task.title, kind, () => store.park(l.guid, kind, pair));
  for (const { r, kind } of parkRemote) parkOnly("vikunja", r.id, r.task.title, kind, () => remote.park(r.id, kind, pair.projectId), r);

  // Attachments, after every task write (design: Attachments).
  steps.push(...(await attachmentSteps({ pair, deps, rep, j, newLocal, newRemote, guidToId, idToGuid })));

  steps = steps.filter((s) => {
    const skip = s.task !== undefined && refusedBefore(cache, s.task);
    if (skip) counts.skipped++;
    return !skip;
  });
  steps.sort((a, b) => a.stage - b.stage || (a.depth ?? 0) - (b.depth ?? 0));
  const plan = steps.flatMap((s) => s.writes);

  // 4. Plan. A dry run, a confirmed first plan and the breaker all work on it here.
  const links = Math.max(j.pairs.length + j.lostRemote.length + j.lostLocal.length, cache.knownLinks.size);
  const risky = plan.filter((w) => w.op === "park" || w.op === "delete");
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
  // Activate pair's apply replaces FORGOTTEN once it ends without an error or a halt, also with an empty plan (bj6.267).
  // A skipped write leaves it: only a later Activate matches by title and due date (bj6.273).
  // Only a complete listing saw every marked task: an incremental run keeps the rebuild flag (bj6.99). It clears under
  // the lease, so an idle complete run with the flag takes the lease once (bj6.279).
  const clear = roles.rebuild === true && isComplete;
  const finish = server === FORGOTTEN || clear ? async () => {
    if (clear) await store.clearRebuild(pair);
    if (server === FORGOTTEN && !c.retry) await store.setServer(pair, deps.config.baseUrl);
  } : null;
  if (!(await execute(pair, deps, opts, rep, steps, setup, finish))) return;
  if (opts.allowInitialMatch && c.retry) {
    rep.halted = "incomplete";
    rep.reason = "a task changed during the apply; run Activate pair again";
  }

  // 7. Report. The cache and the watermark move only after a run without errors: an error throws and unwinds past here.
  for (const l of local) {
    const id = guidToId.get(l.guid);
    if (id === undefined) cache.knownLinks.delete(l.guid);
    else {
      cache.knownLinks.set(l.guid, id);
      cache.knownRecords.set(l.guid, l.recordGuid);
    }
  }
  for (const [g, id] of guidToId) cache.knownLinks.set(g, id);
  for (const [g, rec] of restoredIn) cache.knownRecords.set(g, rec);
  for (const g of [...j.lostLocal.map((x) => x.guid), ...j.goneKnown]) if (!kept.has(g)) cache.knownLinks.delete(g);
  for (const g of cache.knownRecords.keys()) if (!cache.knownLinks.has(g)) cache.knownRecords.delete(g); // a record only for a link (bj6.223)
  for (const g of [...j.lostLocal.map((x) => x.guid), ...j.goneKnown]) cache.missing.delete(g); // judged
  // so are the attachments seen or found too big of a task (thymer-todo-5ce): `vid:id` and `v:vid:id`
  const linked = new Set(cache.knownLinks.values());
  for (const k of cache.seen) if (!linked.has(Number(k.split(":")[0]))) cache.seen.delete(k);
  // and `t:blob` of a file on no listed line (thymer-todo-7ux)
  const blobs = new Set(local.flatMap((l) => (l.files ?? []).map((f) => `t:${f.blob}`)));
  for (const k of cache.oversize) if (k.startsWith("v:") ? !linked.has(Number(k.split(":")[1])) : !blobs.has(k)) cache.oversize.delete(k);
  // the digests by the same rules: `v:vid:id` of a linked task, `t:line:blob` of a listed file (thymer-todo-4is)
  const lineBlobs = new Set(local.flatMap((l) => (l.files ?? []).map((f) => `t:${f.guid}:${f.blob}`)));
  for (const k of cache.digests.keys()) if (k.startsWith("v:") ? !linked.has(Number(k.split(":")[1])) : !lineBlobs.has(k)) cache.digests.delete(k);
  if (isComplete) cache.onePage = listing.onePage;
  // the tasks of open conflicts only, and none this run may have written: the next run reads or lists it (thymer-todo-18s2)
  const stillOpen = new Set(open.map((e) => e.vikunjaId));
  const wrote = new Set(steps.flatMap((s) => s.writes.filter((x) => x.side === "vikunja").map((x) => x.ref)));
  for (const id of cache.lastRemote.keys()) if (!stillOpen.has(id) || wrote.has(id)) cache.lastRemote.delete(id);
  // a task whose unpark was refused or never ran stays parked: a later incremental run still finds it (thymer-todo-9zu)
  cache.parkedRemote = new Map([...parkedRemote].filter(([id]) => !unparked.has(id)));
  if (listing.maxUpdated !== null && !c.retry) {
    cache.watermark = listing.maxUpdated;
    rep.watermark = listing.maxUpdated;
  }
}

/**
 * The pair lease rules, one owner for a run (`execute`) and the server question's store writes (plugin.js, bj6.266).
 * Takes the lease: refused while another instance holds an unexpired one (one more than LEASE_FUTURE_CAP_MS ahead is a
 * wrong clock's and is taken over), written, then read again after the confirmation wait, since the last write wins.
 * @param {Pair} pair @param {Pick<Deps, "store" | "instance" | "now" | "sleep">} deps
 * @returns {Promise<(Lease & { server: string | null }) | null>} the confirmed lease with the stored server; null: not held,
 *   and no lease of this instance is stored (refused before the write, or another instance's write came last)
 */
export async function takeLease(pair, deps) {
  const now = deps.now();
  const cur = await deps.store.lease(pair);
  if (cur && cur.instance !== deps.instance && cur.until > now && cur.until - now <= LEASE_FUTURE_CAP_MS) return null;
  await deps.store.setLease(pair, { instance: deps.instance, until: now + LEASE_MS });
  await (deps.sleep ?? timer)(LEASE_CONFIRM_MS);
  const mine = await deps.store.lease(pair);
  return mine?.instance === deps.instance ? mine : null;
}

/**
 * Renews a held lease to LEASE_MS from now. @param {Pair} pair @param {Pick<Deps, "store" | "instance" | "now">} deps
 * @returns {Promise<(Lease & { server: string | null }) | null>} the lease read before the renewal; null: another instance holds it, nothing written
 */
export async function renewLease(pair, deps) {
  const mine = await deps.store.lease(pair);
  // an expired lease is no longer this instance's: another device may hold it already and not have written so here yet (thymer-todo-awh)
  if (mine?.instance !== deps.instance || mine.until <= deps.now()) return null;
  await deps.store.setLease(pair, { instance: deps.instance, until: deps.now() + LEASE_MS });
  return mine;
}

/** Clears the lease when this instance holds it; another instance's stays. Never throws: a lease left behind expires. @param {Pair} pair @param {Pick<Deps, "store" | "instance">} deps */
export async function releaseLease(pair, deps) {
  try {
    if ((await deps.store.lease(pair))?.instance === deps.instance) await deps.store.setLease(pair, null);
  } catch {
    // the original outcome matters more than the release
  }
}

/** Thrown by the lease check inside a step; caught only by `execute` (an untyped value: no step mistakes it for a RemoteError). */
const LEASE_LOST = Symbol("lease lost");
/** Thrown by the same check when `deps.cancelled` says stop (bj6.209); the run still releases its lease. */
const CANCELLED = Symbol("cancelled");
/** Thrown by the same check when the stored server, read with the lease, moved (bj6.247); the run releases its lease. */
const SERVER_MOVED = Symbol("server moved");
/** @param {Report} rep @param {string | null} server */
const serverHalt = (rep, server) => {
  rep.halted = "server";
  rep.reason = server === null ? "the address of the server the links belong to is unknown"
    : server === FORGOTTEN ? "the links are forgotten; Activate pair matches the tasks by title and due date" : `the links belong to ${server}`;
};

/**
 * Steps 5 and 6 of a run: the gate, the lease, the steps in stage order and, at the end of a full run, the log trim.
 * @param {Pair} pair @param {Deps} deps @param {Opts} opts @param {Report} rep its `plan` and `breaker` are set
 * @param {Step[]} steps sorted by stage @param {() => Promise<void>} setup the writes that wait for the lease (bj6.206)
 * @param {(() => Promise<void>) | null} finish the last writes under the lease, after the log trim: the rebuild flag
 *   (bj6.279) and the server address (bj6.267)
 * @returns {Promise<boolean>} true when every step ran: the report step follows
 */
async function execute(pair, deps, opts, rep, steps, setup, finish) {
  const { store } = deps;
  const authorized = !!opts.confirmedPlan || opts.confirmBreaker;
  const writes = steps.length > 0 || finish !== null;
  // 5. Gate: no writes ends here; the breaker comes before the lease.
  if (writes && rep.breaker && !authorized) {
    rep.halted = "breaker";
    return false;
  }
  if (writes && deps.cancelled?.()) {
    rep.halted = "cancelled";
    return false;
  }
  /** @type {number} */ let lastRenew = 0;
  let held = false;
  try {
    if (writes) {
      held = true; // takeLease may throw after its write; the release clears only this instance's lease
      const mine = await takeLease(pair, deps);
      if (!mine) {
        held = false; // refused before the write, or another instance's write won: none is this run's to release (bj6.270)
        rep.halted = "lease";
        return false;
      }
      // Another device may have forgotten the links since the run read them: no link of the old server is written (bj6.247).
      if (serverHalts(mine.server, deps.config.baseUrl, opts.allowInitialMatch)) {
        serverHalt(rep, mine.server);
        return false;
      }
      lastRenew = deps.now();
    }
    // 6. Execute: creates, updates, deletions and parks; the lease is renewed between steps and before each request.
    /** @type {string | null} */ let movedTo = null;
    const renew = async () => {
      if (deps.cancelled?.()) throw CANCELLED;
      if (deps.now() - lastRenew < LEASE_RENEW_MS) return;
      const mine = await renewLease(pair, deps);
      if (!mine) throw LEASE_LOST;
      if (serverHalts(mine.server, deps.config.baseUrl, opts.allowInitialMatch)) {
        movedTo = mine.server;
        throw SERVER_MOVED;
      }
      lastRenew = deps.now();
    };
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
          skipRefused(pair, deps, rep, why, s.writes[0]?.title ?? "", s.task); // this write only: the run and the other pairs go on
        }
      }
      // End of a full run: trim the logs, oldest first. The trim deletes synced lines, so an idle run, which holds no
      // lease, skips it (bj6.135), and each chunk renews a due lease (bj6.194, bj6.290).
      if (opts.kind === "full" && held) {
        /** @param {LogKind} kind @param {LogRow[]} rows */
        const trim = async (kind, rows) => {
          for (let i = 0; i < rows.length; i += TRIM_CHUNK) {
            await renew();
            await store.dropLog(pair, kind, rows.slice(i, i + TRIM_CHUNK).map((r) => r.id));
          }
        };
        const tombs = await store.readLog(pair, "tombstone");
        // A ticked row still waits for its restore: it stays (bj6.195).
        if (tombs.length > TOMBSTONE_KEEP) await trim("tombstone", byAge(tombs.filter((row) => row.picked !== true)).slice(0, tombs.length - TOMBSTONE_KEEP));
        // Rows of two conflicts records come writing record first, so only the time orders them (thymer-todo-xkj).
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
      held = false; // another instance owns it: leave it alone
      rep.halted = "lease";
      return false;
    } finally {
      deps.remote.onRequest(null);
    }
  } finally {
    if (held) await releaseLease(pair, deps);
  }
  // A cancel during the last step: the report step waits too.
  if (deps.cancelled?.()) {
    rep.halted = "cancelled";
    return false;
  }
  return true;
}

/** Equal in every field; `withParent` false skips `parent`. @param {Task} a @param {Task} b @param {boolean} [withParent] */
export function sameTask(a, b, withParent = true) {
  return FIELDS.every((f) => (f === "parent" && !withParent) || same(a[f], b[f]));
}
