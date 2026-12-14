# Live run: Vikunja Sync 0.1.0

Ticket `thymer-todo-bj6.7`. This file is the script for the live run. The
pass criteria are the six CUJs in
[the design](designs/vikunja-sync.md#critical-user-journeys-cujs), plus the
checks listed in "Also verified live" below.

## Who does what

* **You** do what only a person can: type the server address and the token in
  the plugin settings, click **Confirm** or **Cancel** in the Thymer pop-ups,
  type a task line, delete a line, leave Thymer and come back.
* **Claude** installs the plugin through the Thymer MCP, reads Thymer records
  through the MCP, and reads or changes Vikunja with a small script that takes
  the token from `.env`. The token never appears in the chat or in a file.

## Request budget (approve before anything starts)

All Vikunja requests go one after another, at most 3 per second. Nothing runs
in parallel. The earlier outage came from many parallel requests. This run
sends at most these numbers, and the largest burst is about 150 requests in
one minute.

| Step | Requests (upper bound) |
| --- | --- |
| Test connection, a few times | 10 |
| Create the VS-Test fixtures (40 lines, 35 tasks) | 120 |
| CUJ 1: dry run, apply (30 links, 10 creates in Vikunja, 5 in Thymer), audit, repeat sync | 140 |
| Step 4b: the VS-Match pair | 12 |
| CUJ 2 to CUJ 4 | 50 |
| CUJ 5: list, 15 deletions, the sync runs | 25 |
| Checks: sort order, deleted label | 10 |
| Timer and focus runs while you work (about 3 hours) | 50 |
| Request-budget measurement, 1 visible hour (optional) | 55 |
| Clean up (delete about 45 tasks, 4 projects, labels, and look each up) | 150 |
| **Total** | **about 620** |

If the server answers with an error, a timeout or a slow reply, we stop and
do not retry until you say so.

## Fixtures and one change from the design

* The fixtures are the design's: Thymer record "VS-Test tasks" with 40 task
  lines and Vikunja project "VS-Test" with 35 tasks. 30 tasks match by title
  and due date (2026-07-15). 5 Vikunja tasks carry labels. Each side has 3
  parent-child pairs.
* **Change for CUJ 5.** The design says 200 linked tasks and 60 deletions.
  That would mean 200 tasks on your server. The fixtures have about 45 linked
  tasks. The breaker trips when deletions exceed `max(3, 10 % of links)`, so
  it is 5 here. We delete 15 tasks (a third, the design's ratio of 60 of 200).
  The rule under test is the same.

## Step 0: Prepare (you)

1. In Vikunja, create a **new** API token with the permissions in the table
   under "The API token" in `README.md`. Name it `thymer-live-run`. The
   diagnostics plugin needs more: `tasks_labels`: create, `labels`: delete and
   `projects`: create, update, delete. Tick those too. See
   `diagnostics/README.md`.
2. Put it in `.env` as `VIKUNJA_TOKEN` (replace the old value). Keep
   `VIKUNJA_URL`. Do not paste the token into the chat.
3. Tell Claude that the token is in place.

## Step 1: Install the plugin (Claude)

Claude builds `dist/plugin.js` and creates the global plugin
"Vikunja Sync" in your workspace through the MCP, with the code and
`plugin.json`. The settings panel appears behind the status bar item
"Vikunja".

*Watch:* the status bar item shows, the commands appear in the palette with
their icons, and the settings panel opens.

## Step 2: CUJ 6 first (a server that blocks the plugin)

CUJ 6 comes first because nothing else works while the server blocks Thymer.

1. Open the settings. Enter the server address and the token. Choose **Save**.
   (Thymer reloads the plugin after a save.)
2. Run `Vikunja Sync: Test connection`.
3. Pass if it says "Network or CORS problem" and shows the origin, the line
   `VIKUNJA_CORS_ORIGINS=<origin>` and the proxy hint. Apply the line to your
   server (`VIKUNJA_CORS_ENABLE=true` and `VIKUNJA_CORS_ORIGINS=<origin>`),
   restart Vikunja, and run **Test connection** again. Pass if it says
   "Connection ok".
4. If the first test already says "Connection ok", your server already allows
   Thymer. Then the blocked path cannot be shown live. Claude records it as
   "not shown live; covered by the unit test".

This step also answers Q1 for this platform: a plain `fetch` from the plugin
reaches Vikunja.

## Step 3: Create the fixtures (you start, Claude checks)

1. In the "Vikunja Sync diagnostics" plugin configuration, Claude sets
   `baseUrl`, `collectionGuid` (VS-Test) and `maxRequests` to 120. The token
   goes into `custom.token` of that configuration. Thymer stores that
   configuration in your workspace, so Claude clears the token at clean up.
2. Run `Diagnostics: create VS-Test fixtures`.
3. Claude checks with one request that project "VS-Test" holds 35 tasks, and
   reads the record "VS-Test tasks" through the MCP (40 task lines).

## Step 4: CUJ 1 (pair and first sync)

1. In the settings, add a pair: collection `VS-Test`, the project ID of
   "VS-Test" (Claude tells you the number), delete mode "flag deletions",
   preferred side "none". **Save.**
2. Open the record "VS-Test tasks" in a panel.
3. Run `Vikunja Sync: Activate pair`. It takes the pair of the open record.
   Choose **Create** when the plugin asks to create the sync records.
4. The dry run appears. **Pass criterion:** it says 10 create in Vikunja, 5
   create in Thymer and 30 link in Vikunja.
   Claude confirms through the MCP and one Vikunja request that nothing was
   written so far.
5. Choose **Confirm**.
6. Run `Vikunja Sync: Audit`. **Pass:** 45 linked, 0 double claims, 0 unlinked.
7. Run `Vikunja Sync: Sync now`. **Pass:** nothing written. Claude compares a
   snapshot of the Thymer record and of the Vikunja tasks (`updated` stamps)
   from before and after.

## Step 4b: first-sync matching (Claude)

Each match in the VS-Test fixtures is unambiguous, so they cannot show how
ambiguous tasks are parked. Claude
makes a second, small pair: a collection `VS-Match` with the record "VS-Match
tasks" (11 lines) and a Vikunja project "VS-Match" (9 tasks), about 12
requests.

| Side | Content |
| --- | --- |
| Thymer | `match A` to `match E` with the due dates 1 to 5 March; `twin` three times, due 10 April; `only in Thymer 1` to `3` |
| Vikunja | `match A` to `match E` with the same due dates; `twin` twice, due 10 April; `only in Vikunja 1` and `2` |

**Pass (seen live on 2026-12-12):** the dry run says "3 create in Vikunja, 2
create in Thymer, 5 link in Vikunja, 3 park in Thymer, 2 park in Vikunja".
After **Confirm**, the audit says 10 linked, 0 double claims, 0 unlinked, parked
3/2. The five `match` tasks keep their due dates. The `twin` tasks carry the
label `thymer-unmatched` in Vikunja and the tag `#vikunja-unmatched` in Thymer.

## Step 5: CUJ 2 (a Thymer task reaches Vikunja)

1. In the VS-Test collection, type one task line with a due date and a
   `#vslive` hashtag, for example: "Live task A".
2. Leave Thymer (another window, 10 seconds) and come back.
3. **Pass:** Claude finds exactly one Vikunja task with that title, due date
   and label, and the line has its link. A second leave and return writes
   nothing.

## Step 6: CUJ 3 (the same field changed on both sides)

1. Pick two linked tasks from the fixtures, A and B. Write their titles down.
2. For A: in Thymer set the due date to 3 March. In the Vikunja web app set
   it to 5 March. Run `Sync now`.
   **Pass:** each side keeps its date, and the conflict log
   (`Open conflict log`) shows both values to pick from.
3. In the settings set "preferred side" to Vikunja and **Save**.
4. For B do the same two edits and run `Sync now`.
   **Pass:** both sides show 5 March, and the log has 3 March as a history
   line.

## Step 7: CUJ 4 (a task deleted by mistake)

1. Pick a linked task C. Delete its line in Thymer. Run `Sync now`.
2. **Pass:** in Vikunja, C has the label `thymer-deleted` and still exists.
   The settings panel lists C under **Deleted tasks**.
3. Run `Restore deleted task` and choose **Restore** on that entry. A sync
   starts.
   **Pass:** the line is back, linked to the same Vikunja task, and the label
   is gone.

## Step 8: CUJ 5 (a mass deletion)

1. In the settings set the delete mode to "delete". **Save.**
2. Claude deletes 15 linked tasks in Vikunja with the script (1 list request,
   15 delete requests).
3. Run `Sync now`.
   **Pass:** before any deletion, a pop-up lists the deletions and asks for
   one confirmation, and the status bar names the reason. Choose **Cancel**.
   Claude checks that all 15 lines still exist in Thymer.
4. Run `Sync now` again and choose **Confirm**. The 15 lines go.

## Also verified live

These came out of the build and no test can show them. Claude records each
result on the ticket.

| Item | How it is checked |
| --- | --- |
| Vikunja honors `sort_by=updated&sort_by=id` | One list request on the fixtures. Tasks created in the same second must come back in id order. |
| A deleted label does not look like an auth error | Delete the label `vslive` in Vikunja, run `Sync now`. The status must not say "auth". |
| `getActivePanel().getActiveRecord()` returns the open record | Step 4.3 |
| Toaster buttons (**Confirm**, **Cancel**, **Create**) | Steps 4 and 8 |
| Settings panel, icons, status bar item | Step 1 |
| Load delay of 3 seconds | Reload Thymer. The first run starts about 3 seconds after load. |
| `visibilitychange` and focus events | Step 5 |
| `navigator.locks` with `ifAvailable` | Only with two windows or devices. Open the same workspace in a second window and run `Sync now` in both at once. One must say it is already running. |
| Q3 open part: an undone delete keeps the line's GUID | Before step 7: delete a fixture line in Thymer, undo it at once, and Claude compares the GUID and the link before and after. If the GUID changes, deletion stays gated and Claude files a finding. |
| Q2 open part: meta reaches a second device | Needs the second window or device. The link of a line must appear there within a minute. |
| Whether Thymer's duplicate of a line copies the plugin's link data (thymer-todo-h1o) | Duplicate a line of a task that has a start date and no due date. The copy's new Vikunja task must have the same start date. If it has none, the copy lost the data, and only a date range on the line keeps a start. |
| Thymer adapter on the real SDK (record visibility, line order, move, fresh props, ref segments) | All steps. Any wrong order or lost meta shows in Audit. |

## Request budget measurement (optional, 1 hour)

The design asks for requests per visible hour with 2 pairs on 2 devices.
It needs a second pair, a second device, and the access log of your reverse
proxy. Count the requests from the token's source in that hour, for example
`grep -c ' /api/v1/' access.log` over that hour's lines. If you cannot do
this, Claude records the figure as "not measured" and gives the design's
formula value: per device and pair, 11 incremental runs plus the full-run
pages, so 12 per hour here.

## Platforms and the release

Q1 passes on a platform when **Test connection** says "Connection ok" there.
Run it on each platform you have (web, desktop, iOS, Android). The README then
lists exactly those platforms as supported. Version 0.1.0 is released for
them only. Claude updates the README and prepares the tag. Claude does not
push without your approval, and runs the `git ls-files` audit first.

## Step 9: Clean up (Claude, you revoke)

1. Run `Diagnostics: clean up`. It deletes every recorded object and looks
   each one up. Claude lists anything left.
2. Claude blanks `custom.token` in the diagnostics configuration and
   removes the sync plugin's stored token on this device (settings: click
   **Clear token**).
3. You revoke the API token `thymer-live-run` in Vikunja.
4. You decide whether to trash the Thymer collection "VS-Test" and the
   plugin "Vikunja Sync diagnostics". Claude does it on your word.

## Stop rules

* Stop at the first server error, timeout or slow reply.
* A failed CUJ is a finding: Claude files one ticket per finding, and the
  run continues only for CUJs that do not depend on it.
* A recorded failure of Q2 or Q3 stops the build. Today both are "partial"
  in the design, and the gate for deletion stays open until the undo of a
  deleted line is run (see the table above).
