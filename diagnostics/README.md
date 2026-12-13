# Vikunja Sync diagnostics

This plugin answers open questions Q1–Q8 and Q10–Q15 of
`docs/designs/vikunja-sync.md` on your own Thymer and Vikunja. It writes every
result as a line into a Thymer record named `VS-Diag`. It does not sync
anything.

## Before you start

* Use a test collection in Thymer. Never use a collection with real data.
* Use a test project in Vikunja. The plugin creates its own projects
  (`VS-Diag-S`, `VS-Diag-A`, `VS-Diag-B`, `VS-Test`) and labels.
* Make a Vikunja API token with the permissions in the table under "The API
  token" in the main `README.md`, plus `tasks_labels`: create,
  `labels`: delete and `projects`: create, update, delete (the plugin makes its
  own projects, labels fixture tasks one by one, and cleans up). Revoke it when you finish.
* The `custom.token` field sits in the plugin configuration. That configuration
  syncs to your other devices and to every member of the workspace, and members
  can read it. Use a test workspace that only you can open. `Diagnostics: clean
  up` blanks `custom.token` when it finishes with nothing left over; revoke the
  token in Vikunja anyway. If the blanking fails, the plugin says so in
  `VS-Diag`: clear the field by hand.
* The Vikunja address must start with `https://`. Plain `http://` works only
  for `localhost`, `127.0.0.1` or `[::1]`.

## Install

1. In Thymer, open **Plugins** and create a global plugin.
2. Paste `plugin.js` into **Custom Code**.
3. Paste `plugin.json` into **Configuration**.
4. In the configuration, fill the three `custom` fields:
   * `baseUrl`: your Vikunja address, for example `https://vikunja.example.org`
   * `token`: the limited API token
   * `collectionGuid`: the GUID of the test collection
5. Choose **Preview**, then **Save**.

The Thymer SDK has no prompt dialog, so the values come from these fields.

## Run

Open the command palette and run the commands in this order. Each name is exact.

1. `Diagnostics: start`. It checks the address, creates `VS-Diag` in the test
   collection, and runs every automatic probe. Each result is a line:
   `Q<n> pass|fail|untested — <what was seen>`.
2. `Diagnostics: continue`. It writes the next manual step into `VS-Diag` and
   checks the previous one. Do the step, then run `continue` again. Repeat
   until it says no manual steps are left. Manual steps are: reload Thymer,
   move and indent lines, copy a line, edit tasks in the Vikunja web UI, read a
   date in the Vikunja UI, and use a second device.
3. `Diagnostics: create VS-Test fixtures`. It makes the live-test data: one
   Thymer record with 40 task lines and a Vikunja project `VS-Test` with 35
   tasks. 30 of them match by title and due date, so the first sync links 45
   pairs. Run it once, after `start`.
4. `Diagnostics: clean up`. It deletes every recorded object and checks each
   with a lookup that must answer "not found". It lists any object it could not
   delete. Run it last, then revoke the token. When nothing is left over it
   also blanks `custom.token` and the plugin reloads; paste the token again
   before the next run.

A step that records `untested` stays open. Do it, then run `continue` again.
The exception is the second-device step of Q2: with only one device, add the
line `Q2 answer: skip` to `VS-Diag` and run `continue`. Q2 then closes as
`untested`, or as `fail` if an earlier Q2 step failed.

`start` records the Vikunja address and the workspace. While objects are still
recorded, `start`, `create VS-Test fixtures` and `clean up` refuse another
address or workspace. Run `clean up` with the old values first.

Q8 only shows that Vikunja keeps the sample HTML. It does not run the plugin's
text converter.

Some steps ask you to type an answer as a new line in `VS-Diag`, for example
`Q12 answer: <day of month shown>` and `Q13 answer: yes` (or `no`).

## Platforms

Run `start` and every `continue` step on each platform: web, desktop, iOS and
Android. Question Q1 is recorded per platform. A second device is needed for
Q2 (or skip it, see above): run `Diagnostics: continue` there when the step says so. Q15 must also run
on the slowest device you support.

## Where the results are

Open the record `VS-Diag` in the test collection. The first line, `VS-STATE`,
holds the run state. Do not edit it. It syncs to your other devices, so you can
read the results on any of them (mobile has no console). Copy the result lines
into `docs/designs/vikunja-sync.md` (ticket `thymer-todo-6s2.6`).

## If something fails

An error is written to `VS-Diag` as `Error: <message>`. A probe that cannot run
is recorded as `untested`, not `pass`. If `clean up` lists objects it could not
delete, remove them by hand in Thymer or Vikunja.

## How many requests it sends (read this first)

The Vikunja probes send a measurable load. An earlier run of about 550
requests in a few minutes exhausted a small server's database connections and
took it down. The plugin now refuses to run until you approve a request limit.

* `custom.maxRequests` is your approval. `Diagnostics: start` stops with
  "Refused" unless it is at least the sum below. Every command also stops when
  it reaches that many requests.
* Requests are paced at about 3 per second.
* `custom.allowBulk` stays `false`. Set it to `true` only when your server can
  take a 30-task bulk update; it makes the same-second tie group in Q7 real.
* Each result line ends with `[requests n, budget m]`: what the probe sent and
  what it was allowed.
* A Thymer-only run (empty `baseUrl` and `token`) sends no Vikunja requests.

| Probe | Budget | Probe | Budget |
| --- | --- | --- | --- |
| Q1 | 5 | Q10 | 45 |
| Q5 | 12 | Q11 | 14 |
| Q6 | 10 | Q12 | 8 |
| Q7 | 230 | Q8 | 14 |

`start` needs `maxRequests` of at least 338. `create VS-Test fixtures` needs
120. The numbers come from the 2026-12-12 run (Q7: 60 tasks, no bulk call)
plus a margin. The real counts print on each result line.

Check the gate without a server: `node scripts/test-diagnostics-budget.mjs`.
