# Vikunja Sync for Thymer

A [Thymer](https://thymer.com/docs/plugins) plugin that copies tasks both ways
between a Thymer collection and a [Vikunja](https://vikunja.io/docs) project.
It copies creations, edits, completions and deletions. Plugin ID:
`davdittrich.vikunja-sync`. License: MIT.

## Status

Version 0.1.0 passed its live run against a Vikunja 2.8.0 server. The unit
tests pass. The six user journeys of the [live-run script](docs/live-run.md)
passed: first sync, a Thymer task reaching Vikunja, the same field changed on
both sides, a task deleted by mistake, a mass deletion and a server that blocks
the plugin.

The first five journeys ran again on 2026-12-13 with the released build, in the
desktop app. A script drove the plugin and answered its pop-ups. The sixth
journey and the web app were last checked on 2026-12-12.

**Supported platforms:** the Thymer desktop app and the Thymer web app. On both,
**Test connection** said "Connection ok" (Q1). iOS and Android were not tested
and are not supported yet.

Not verified: a second device reading the links (Q2), a lock shared between
two real browser tabs, and the number of requests per hour. The plugin took
the lock option correctly in the plugin sandbox. The "Results" tables of the
design list the rest.

The live run found and fixed bugs that unit tests could not show: top-level
lines, month numbering, a line restored by undo, blank task lines, and the
token permissions. Use the permission table under "The API token".

## Requirements

* A Vikunja server that you reach over HTTPS. Plain HTTP works only for
  `localhost`, `127.x.x.x` and `[::1]`.
* The server must allow the origin that Thymer sends (CORS). See
  [CORS](#cors).
* A Vikunja API token. See [The API token](#the-api-token).
* The plugin tests against Vikunja v2.8.0. An older server shows a warning in
  the status bar.

## Install

1. Build the plugin: `npm install`, then `npm run build`. This writes
   `dist/plugin.js`. Node 20.19 or newer is required.
2. In Thymer, open **Plugins** and create a global plugin.
3. Paste `dist/plugin.js` into **Custom Code**.
4. Paste `plugin.json` into **Configuration**.
5. Choose **Preview**, then **Save**.

The plugin adds a **Vikunja** item to the status bar and the commands below to
the command palette. Click the status bar item to open the settings.

## The API token

In Vikunja, open Settings, then API tokens. Make a token that has these
permissions, and nothing else. A token with only the groups **tasks**,
**projects** and **labels** is not enough: the server rejects label and
parent-child writes with status 401.

| Group | Permissions |
| --- | --- |
| `projects` | read all |
| `tasks` | read all, read one, create, update, delete |
| `labels` | read all, create |
| `tasks_labels` | update bulk |
| `tasks_relations` | create, delete |

Revoke the token when you stop using the plugin.

## Settings

Open the settings from the status bar item or the command
`Vikunja Sync: Settings`.

| Setting | Meaning |
| --- | --- |
| Server address | Your Vikunja address, for example `https://vikunja.example.org`. HTTPS only (see Requirements). |
| API token | Stored on this device only (see [Where the token lives](#where-the-token-lives)). |
| Incremental run every | Minutes between quick runs. Default 5. Range 1 to 60. |
| Full run every | Minutes between full runs. Default 60. Range 15 to 1440. |
| Pairs | One Thymer collection paired with one Vikunja project (see below). |

**Add pair** preselects the first collection that no other pair uses.

Each pair has:

* the Thymer collection;
* the Vikunja project, chosen by name from the projects your token can read
  (the plugin stores its number). Without a working server address and token
  the list is empty and the panel asks for the project ID, the number in the
  project URL;
* the delete mode: "flag deletions" (default) or "delete" (see
  [Deletions](#deletions));
* the preferred side for conflicts: none (default), Thymer or Vikunja (see
  [Conflicts](#conflicts));
* a state, "active" or "inactive". A new pair is inactive. Inactive pairs do
  not sync until you choose **Activate** on the pair.

One collection pairs with one project, and the reverse. Choose **Save** to
keep the settings. Saving the shared configuration reloads the plugin. Use
**Test connection** to check the address and the token.

## Change the server address

The links between tasks belong to one server. The plugin stores that server
address with each pair, in one normal form. Another spelling of the same
address (capital letters in the domain name, the default port, a trailing slash)
is not a change. **Save** asks "Are the linked tasks on the Vikunja
server at this address?" when you change the address and, for a pair:

* the stored address differs from the new one; or
* no address is stored and the pair has a target record.

Enter the token for the new address first. **Activate** asks the same question
when the stored address differs from the configured one, for example after an
edit outside the settings. It also asks when the pair has linked tasks but no
stored address, for example after you change the project of a pair.

* **Same server:** the links stay.
* **Another server:** the plugin forgets the links and deletes no task. It
  also removes the open conflict entries. The pair keeps its active setting,
  but syncing of the pair stops until **Activate** finishes. Activate matches
  tasks by title and due date. From Activate, the plugin goes on to the dry run
  at once.

The plugin records the state of the forget with the pair's data, not in the
settings. A refused save, a cancelled confirmation, or a forget or Activate
that stops halfway leaves syncing stopped. Only an Activate that finishes
without errors starts it again. **Save** does not ask again about a pair whose
links are forgotten.

If an interruption stops the forgetting of links, the plugin finishes it for
that pair without the question. It asks once about the other pairs.

Before the plugin changes links or the stored address, it waits for the queued
runs. Then it takes the browser lock and the lease of each pair. If another
window or device holds a pair, the plugin changes nothing. It says "Another
window runs this pair" or "Another window or device runs this pair".

These messages can appear:

| Message | Meaning |
| --- | --- |
| "the server of the linked tasks is not confirmed: run Activate pair to decide" | The links belong to another address, or they are forgotten ("the links are forgotten" follows), or no address is stored for them ("the address of the server the links belong to is unknown" follows). A run that starts with this sends no request and writes nothing. If the stored address changes during a run, the run stops and releases its lease. |
| "activation not finished" | A task changed while Activate pair wrote, and the plugin skipped that write. Run Activate pair again. |
| "stopped: the plugin was unloaded" | Thymer unloaded or reloaded the plugin during a run. |
| "Thymer did not save the configuration." | Thymer refused to store the settings. |
| "Thymer did not open the record." | The panel could not show the log record. |

## First run: Activate pair

1. Add a pair in the settings and save.
2. Choose **Activate** next to the pair in the settings. (The command
   `Vikunja Sync: Activate pair` does the same.)
3. If the collection has no target record yet, the plugin picks the record
   for tasks that come from Vikunja. Open a record of the collection in a
   panel first, and the plugin offers to use it (its lines stay). Otherwise it
   offers to create a record named `Vikunja: <project title>` (`Vikunja: project
   <ID>` when the project list cannot load). It also creates
   two log records: "Vikunja sync: conflicts" and "Vikunja sync: tombstones".
4. The plugin runs a dry run and shows its plan, for example "3 create in
   Vikunja, 2 create in Thymer". Below that it lists the writes by task title
   (20 at most, then "and N more"). A line that parks a duplicate or an
   unmatched task says which, for example "park (unmatched) in Thymer". It
   writes nothing before you choose **Confirm**.
5. After the run succeeds, the pair becomes active.

If Activate creates or adopts the target record, a marked Vikunja task whose
Thymer line is gone gets a line again. This rebuilds a lost target record. It
also brings back a line you deleted before that Activate. The confirm list
shows it as a create in Thymer. This stays on until one complete run finishes
without errors.

## Commands

All commands are in the command palette. A command acts on the pair of the
open collection, or of the open record when the panel shows one record and no
collection. If no pair matches, Sync now, Dry run and Audit act on every
pair. Open conflict log and Restore deleted task open the record of the first
pair only. Activate pair takes the first one that is inactive, has lost its
target record, or has links to another or an unknown server address.

| Command | What it does |
| --- | --- |
| `Vikunja Sync: Sync now` | Runs a full sync. |
| `Vikunja Sync: Dry run` | Shows what a full sync would write. Writes nothing. |
| `Vikunja Sync: Activate pair` | See above. |
| `Vikunja Sync: Audit` | Shows counts: linked tasks, tasks on each side, double claims, unlinked tasks, parked tasks. |
| `Vikunja Sync: Test connection` | Checks the address, the token and CORS. |
| `Vikunja Sync: Open conflict log` | Opens the conflict record. |
| `Vikunja Sync: Restore deleted task` | Opens the tombstone record. |
| `Vikunja Sync: Settings` | Opens the settings panel. |

## When it syncs

The plugin runs at load (after 3 seconds), when Thymer gets focus, when the
window becomes visible, and on a timer. The timer runs only while Thymer is
visible. Nothing runs while Thymer is closed, hidden or minimized. Changes
made in Vikunja arrive when the window is visible again. Incremental runs read
only the Vikunja tasks that changed. A full run reads all of them. Requests
go one after another, at about three per second, so a small server keeps up.

A **Sync now**, or the apply step of **Activate**, covers a run that was still
waiting. A dry run or an audit does not. A last full run that lies in the
future (the clock went back) counts as due.

## What syncs

Both ways:

* title (plain text);
* done (a canceled Thymer task counts as done);
* due date, and start date (from a date range in the Thymer line);
* labels that are valid hashtags
  (letters and their combining marks, digits, `-` and `/`);
* description (plain note lines directly under the task). Thymer drops many
  invisible characters: tabs, no-break and other special spaces, line
  separators, zero-width characters and control characters. The plugin turns
  them into a space or a line break, or removes them. An emoji made of several
  parts shows as separate parts in Thymer. Vikunja keeps your characters until
  you change that text in Thymer;
* subtasks (task lines under task lines).

Not synced:

* Vikunja-only fields (priority, reminders, percent done, assignees, repeat
  rule, color, favorite). They stay in Vikunja. Every update keeps them.
* Labels that are not valid hashtags. They stay in Vikunja. A Thymer hashtag
  with another character, such as `_`, stays on its line and is not sent.
* Attachments and comments. The plugin does not touch them.
* Thymer task statuses other than done and canceled. They stay local.
* Relations to tasks in projects that are not paired.

## Reserved tags and labels

These carry state. Do not use them for other purposes.

| In Thymer | In Vikunja | Meaning |
| --- | --- | --- |
| `#vikunja-deleted` | `thymer-deleted` | The other side was deleted. The task is parked. |
| `#vikunja-moved` | `thymer-moved` | The other side moved out of the pair. Parked. |
| `#vikunja-duplicate` | `thymer-duplicate` | A duplicate. Parked. |
| `#vikunja-unmatched` | `thymer-unmatched` | An ambiguous match. Parked. |
| | `thymer-sync:<guid>` | Older link form. The plugin reads it and removes it; it never writes it. |

A parked task gets no writes. Remove the tag or label by hand to unpark it.
The next run then treats it as a new task.

Each synced Vikunja task also carries a link marker: the token
`[thymer:<line GUID>]` on the last line of its description. Do not edit it.
Before the plugin removes an old `thymer-sync` label, it writes this token to
the description. When the plugin sends a description from Thymer, it puts an
invisible zero-width space after the `[` of any `[thymer:` that you typed, so
your text is never read as the marker. An earlier build wrote `&#91;thymer:`
instead. The plugin rewrites that form when it removes or restores its marker.

## Deletions

Each pair chooses a mode. Both modes write a tombstone first. While a
tombstone is unticked, a retry for the same deleted line adds no second one.

* **flag** (default). A task deleted on one side stays on the other side and
  gets the reserved tag or label above.
* **delete**. The deletion reaches the other side. Child task lines move up
  one level first.

**Breaker.** If one run would delete or park more than
`max(3, 10 % of the linked tasks)` tasks, the run stops before it writes.
Automatic runs never confirm. `Vikunja Sync: Sync now` lists the writes by task
title (20 at most, then "and N more") and asks you to confirm.

## Conflicts

A conflict is the same field changed on both sides since the last sync. The
plugin never decides by clock time.

* With no preferred side, the field waits in the conflict log. Each entry has
  two lines, the Thymer value and the Vikunja value. Tick one. The next run
  applies it to both sides.
* With a preferred side, that side wins. The other value goes to the log as a
  history line. The newest 500 per pair are kept.

A parent pick that would make a cycle of subtasks is not applied. It stays in
the conflict log, and the status bar warns about the parent cycle.

Open the log with `Vikunja Sync: Open conflict log`.

## Restore

`Vikunja Sync: Restore deleted task` opens the tombstone record. A tombstone
holds the surviving task and, where it applies, the last synced state. Tick a
tombstone to restore the task. A task restored in Vikunja gets a new ID and
loses its Vikunja-only fields. The newest 500 tombstones per pair are kept.

## CORS

Thymer calls your Vikunja server from its own origin. The server must allow
that origin. If it does not, **Test connection** says "Network or CORS
problem", names the origin and lists the headers a proxy must send.

In the live run, the web app sent the address of the workspace
(`https://<workspace>.thymer.com`). After the server allowed that origin, the
desktop app also connected. No origin is recorded for iOS or Android (see Q1
in the [design](docs/designs/vikunja-sync.md#milestone-0-diagnostics)). Use
the origin the message shows.

**Fix 1: Vikunja setting (preferred).** Set these environment variables on the
Vikunja server and restart it:

```text
VIKUNJA_CORS_ENABLE=true
VIKUNJA_CORS_ORIGINS=<origin from Test connection>
```

**Fix 2: proxy headers.** Use this only when Vikunja's own CORS setting is
off or you cannot change it. Do not enable both: the browser rejects
duplicate headers. The plugin sends the headers `Authorization`,
`Content-Type` and `Accept`, and the methods `GET`, `POST`, `PUT` and
`DELETE`. It reads `X-Pagination-Total-Pages` and `Retry-After`. The preflight
`OPTIONS` request needs a 2xx answer.

These three snippets are **not tested** against a live server. Replace
`<origin>` with the origin from Test connection.

nginx:

```nginx
location /api/ {
    if ($request_method = OPTIONS) {
        add_header Access-Control-Allow-Origin "<origin>" always;
        add_header Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS" always;
        add_header Access-Control-Allow-Headers "Authorization, Content-Type, Accept" always;
        add_header Access-Control-Max-Age 600 always;
        return 204;
    }
    add_header Access-Control-Allow-Origin "<origin>" always;
    add_header Access-Control-Expose-Headers "X-Pagination-Total-Pages, Retry-After" always;
    proxy_pass http://vikunja:3456;
}
```

Caddy:

```caddy
@preflight {
    method OPTIONS
    path /api/*
}
handle @preflight {
    header Access-Control-Allow-Origin "<origin>"
    header Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS"
    header Access-Control-Allow-Headers "Authorization, Content-Type, Accept"
    respond 204
}
handle /api/* {
    header Access-Control-Allow-Origin "<origin>"
    header Access-Control-Expose-Headers "X-Pagination-Total-Pages, Retry-After"
    reverse_proxy vikunja:3456
}
```

lighttpd (adds the headers; it does not answer `OPTIONS` itself):

```lighttpd
server.modules += ( "mod_setenv" )
$HTTP["url"] =~ "^/api/" {
    setenv.add-response-header = (
        "Access-Control-Allow-Origin" => "<origin>",
        "Access-Control-Allow-Methods" => "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers" => "Authorization, Content-Type, Accept",
        "Access-Control-Expose-Headers" => "X-Pagination-Total-Pages, Retry-After"
    )
}
```

With lighttpd, the backend must also answer the `OPTIONS` preflight with a
2xx status. If it does not, answer it in lighttpd with `mod_magnet`.

## Where the token lives

The token lives in the device storage (`localStorage`) of each device, bound to
the server address. It never goes into the shared plugin configuration, which
syncs to your other devices and workspace members. You enter the token once on
each device. A message that reaches the status bar or a notice has the token
removed. If you change the server address, the plugin asks you to confirm
before it sends the token there.

If the server rejects the token, syncing stops for all pairs until you enter a
new one. At plugin load this costs one rejected request. If the server rejects a
token that you replaced in the meantime, syncing does not stop: an active pair
runs again with the new token.

To delete the stored token from a device, choose **Clear token** in the
settings. An empty token field on **Save** keeps the stored token.

The shared configuration holds the server address, the two intervals and the
pairs. Device storage also holds the device ID and, per pair, the time of
the last full run.

## Pinned SDK commit

The build uses the Thymer plugin SDK files from commit
`b77b884ef812de13b523e5305cb1ba61502290bc` of
[thymerapp/thymer-plugin-sdk](https://github.com/thymerapp/thymer-plugin-sdk).

## Known limits

* **Not run live.** Nothing ran on iOS or Android. Two SDK calls are still
  marked or partly verified in `plugin.js`: reading the open collection is
  marked "unverified SDK call", and of the focus and visibility events one fired
  live, which one is not recorded. See the Milestone 0 results in the
  [design](docs/designs/vikunja-sync.md).
* **Settings panel after Save.** Thymer reloads the plugin after a save, and
  the open settings panel can turn blank. Open it again from the status bar.
* **Stale-write window.** Vikunja accepts an update that carries an outdated
  `updated` value (Q11 failed). An edit made on one side between the plugin's
  read and its write can be overwritten.
* **Two devices.** Syncing meta to a second device, the lock delay between two
  devices, and a lock shared between two browser tabs were not tested.
* **Two devices, lease.** The lease that keeps two devices apart is best
  effort. While it writes, the plugin renews it every 30 seconds, between
  steps and before each Vikunja request attempt. If it finds the lease lost,
  the run stops. A step that takes much longer than a minute without a request
  can outlast the lease. Then a second device can write the same pair.
* **Records take no meta.** Roles and the lease use a reserved first line in
  the record. Do not edit it.
* **Duplicates** can exist for a short time if two devices create a task at
  once. The next full run resolves them.
* **Dates.** A date without a time is stored in Vikunja at 12:00 UTC. In time
  zones UTC+12 to UTC+14, Vikunja shows the next day. A time of exactly 12:00
  UTC, set in either app, counts as a date without a time.
* **HTML entities.** The plugin decodes the HTML 4 character names and
  `&apos;` in Vikunja descriptions. An HTML5-only name, such as `&check;`,
  stays as text.
* **Large ties.** The plugin pages tasks that share one `updated` second with
  a filter on (`updated`, `id`). That filter was tested with only four such
  tasks. If the server rejects it (400), the plugin reads all tasks instead
  when the ties fill more than a page.
* **Speed.** One `getLineItems` call on a record with 1,000 lines took 3.5 ms
  cold, after a restart, and 2 to 3 ms warm, on one Linux desktop. This is not
  the time of the whole scan: reading the meta and normalising the tasks were
  not measured. The slowest supported device was not tested.
* **Server load.** An earlier diagnostic run of about 550 requests in a few
  minutes took a small server down. The plugin paces its requests at about
  three per second. It does not limit how many tasks a pair holds.
* **One collection per project, and the reverse.** A task moved between pairs
  counts as moved out of scope.

## More

* Design and test results: [docs/designs/vikunja-sync.md](docs/designs/vikunja-sync.md)
* Review reports: [docs/designs/reviews/](docs/designs/reviews/)
* Diagnostics plugin (Milestone 0): [diagnostics/README.md](diagnostics/README.md)
* License: [LICENSE](LICENSE)
