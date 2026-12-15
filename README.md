# Vikunja task sync for Thymer

Vikunja Sync is a plugin for [Thymer](https://thymer.com) that keeps the tasks
of a collection in step with a project in [Vikunja](https://vikunja.io), the
open-source task manager that you can run yourself. Add, edit, complete or
delete a task on either side, and the plugin carries the change to the other.

* Syncs titles, completion, due and start dates, labels and descriptions.
  Also syncs subtasks, priority and attachments.
* Merges field by field. If the same field changes on both sides, you pick the
  value, or the plugin follows the side you prefer.
* Stops before a mass deletion, and records each deletion so you can restore
  the task.
* Sends your tasks only to your Vikunja server. The API token stays on your
  device.

It runs in the Thymer desktop and web apps. iOS and Android are not supported
yet. Plugin ID: `davdittrich.vikunja-sync`. License: [MIT](LICENSE).

## Status

This is version 0.2.0. The live run covers tag v0.1.0 only. No feature or
behaviour change after that tag has run live; the unit tests pass for all of
them. The list follows below, under
[Not run live since v0.1.0](#not-run-live-since-v010).

Tag v0.1.0 passed its live run against a Vikunja 2.8.0 server. All six journeys
of the [live-run script](docs/live-run.md) passed: first sync, a Thymer task
reaching Vikunja, the same field changed on both sides, a task deleted by
mistake, a mass deletion and a server that blocks the plugin.

The first five journeys ran again on 2026-12-13 in the desktop app, with a
script that drove the plugin. Tag v0.1.0 differs from that build only in the
redraw of an open settings panel and in the status text after an audit. The
sixth journey and the web app were last checked on 2026-12-12.

Not verified:

* a second device reading the links (Q2);
* a lock shared between two real browser tabs (the plugin sandbox took the lock
  option correctly);
* the number of requests per hour.

The "Results" tables of the [design](docs/designs/vikunja-sync.md) list the
rest.

### Not run live since v0.1.0

These changes came after tag v0.1.0 (`git log v0.1.0..HEAD`). None of them ran
against a live Thymer workspace or Vikunja server.

New features:

* One note per Vikunja task, and the move of old task lines into notes at load
  (76a1ef1).
* The plugin's own data collection for its records (39b62a4).
* Table and board views with their fields (9a07244), and the calendar view
  (93eb3f5).
* Priority both ways (0555aa7), assignees from Vikunja (89d766b) and
  attachments both ways (c51655d).
* History lines in the settings panel (6dca0f5).
* A single date on a line is the due date (8b47538).

Notes, fields and views:

* The note follows its task after a title conflict (05ab383). An emptied note
  stays when it holds your field values (8937f05), or when something links to
  it (cc64cfb).
* No empty note stays after a crash while a note is made or a migration runs
  (cb73a64, 12cb935, d5c2d8d).
* The meta is written when the note cannot be renamed (574d364). Link writes
  continue when a status field cannot be set (543397d).
* Fields are stamped when a conflict is logged (201cb26). A returning line
  does not read another task's field values (f0175e6).
* Your own status choices (5273123), your own fields with a `vs_` ID
  (4f7ac83) and the views and fields you delete (202f61b) stay as they are.
* A refused field write stays pending and its field stays editable (7938ae8).
* A note's fields go to the task that stays when its main task moves out
  (ec098b2).

Migration, records and leases:

* Plugin records stay out of your collection (39b62a4). Lines indented under
  the old reserved line stay (adb5f4b).
* The winning state claim survives migration (c7282b7). An unmarked data
  collection is found by its role claims (36373c1). Every role record is read,
  not only the winning one (304cecf).
* Old conflict and deletion entries are written again as text lines
  (7642d69). Half-done log rewrites show each entry once (988257c), and old
  log lines go only after their copy holds the entry (3141093, bffd64f).
* A load takes the pair lease only when something must move (6d5aa2b), and a
  long migration renews it (80f24fd). A migration that another holder blocks
  is retried and reported (bbe5ba8).
* What two devices each logged is acted on once (409fb90).
* After a torn scan, a read takes its lines from the second scan (bb2bf3f).

Dates and priority:

* A lone date keeps its role, its field and its other role apart
  (2058c64, 27cc93a, c709db2, c889757).
* A start that the line cannot show stays in its field (6bd7620). The start
  stays on a parked line (75060ce), in a stopped restore (f318b14) and when
  the links are forgotten (4e0bd56).
* A start that 0.1.0 cleared stays cleared (a413ec5). A 0.1.0 line that
  Thymer refused to mark is not written (9a765ef).
* A due time in the repeated hour of a clock change keeps its instant
  (fd5d537).
* Every created task states its priority (a231f43). The priority stays on a
  line whose link is dropped (fa4ca3d) and in a restore's mark (6b75cab).
  A waiting conflict's base keeps the start and the priority (042ea72).

Sync rules:

* A task that is still there is never treated as deleted (9a9b333). A gone
  line that turns up elsewhere is parked, not deleted (c29590e).
* A missing line waits for a time after a migration, never for good
  (bc13aa9, 3df913f). The wait ends when a read shows the line, and an Audit
  keeps it (fa325b8, c4ca9cb, 9a22b74, 6ffd6b5).
* In delete mode, a task whose line this load never saw waits before it is
  deleted (c2bbdbd). A stale removal keeps its link, so the next run deletes
  at once (12a3b47). A delete-mode removal compares the task first (e89b284).
* Vikunja's assignees overwrite an edit in their field (676b2ed). A created
  task's base states empty assignees (ef1c172).
* The survivor of a task lost in Vikunja keeps its parent (fe13b95). A base
  parent that left the pair reads as no parent (8c5d9a3).
* History rows are trimmed by the time they were logged (396c952).
* An interrupted create is adopted without a label or parent conflict
  (88a8974).
* A marker is written alone, whatever fields changed meanwhile (aeb5a1e).

Descriptions:

* A Thymer edit keeps links, images and checklists in the Vikunja text
  (7b15853).
* HTML entities are decoded in a description with no tag (6b618ce).
* A plain description is written whole when a partial rewrite reads back
  otherwise (1b0ae48).

Attachments:

* A file line is stamped with the file it was made from (96aea34). An
  attachment is claimed only when its bytes match (e5e0b35).
* No attachment goes to a task outside the pair's project (19a4346), and none
  comes from a task moved to another project (4f6bc63).
* An attachment is deleted only for a line this device saw go (f015d8c).
* A note with a file below it stays in the description (5d471fb).
* Downloads stop at 20 MB, and a too big file is not fetched again
  (28661cf, 6b80fd8).
* An attachment that a file replaced stays until that file is up (e1d6f6a).
* The file plan is checked again under the lease (88ca1ac, 1e23756, bf15898),
  and the lease is checked after each upload and answer (1ee2f5f, 45a5f33).
  No stamp follows a lost lease, and a late upload is claimed (16262e5).
* A run writes only its own changes to a task's known attachments (db9a6a5). A
  file moved to another task stays when a stale delete runs (4105c5b).
* The cached attachment keys of a task whose link is gone are dropped
  (50d053b).
* Fewer reads: each same-named file once (4063e39), each attachment once for
  a dry run and its apply (334f3ba), the pair once per run (50e8589).

Read-only projects, the panel and the timer:

* A write that a read-only project refuses is skipped, not a halt (4612b59).
  The pair still links (c098e48). The write is not tried again until its task
  changes (7c70b22), and this holds for unparks and attachments too
  (4fde604).
* The project picker sends no rejected token (2c2cd38).
* One run starts per return to the window (c1d1578).

## One note per task

Each new task that comes from Vikunja gets its own note in the collection,
named as the task. The task line is the first line of the note, and subtasks
are lines under it. A task that you type in any note stays where you typed it.

* The note follows the task's title. A note that you renamed keeps your name.
  A subtask never renames the note of its parent.
* A note that keeps only empty lines, after its task was deleted or moved
  out, goes to the trash. So a trashed task note counts as deleted
  tasks. A note with a field value that you set stays, and so does a note
  that something links to.
* Lines that you type in a task note below the task line, at the same level,
  are not synced. Indent them under the task.

**Upgrade from an earlier build:** update every device before the first load.
An older build stops syncing once this build has written a link.
A load takes a start date with no due date off its task line.
On load, the plugin moves each top-level task line of the old target record
into a note of its own. It also moves its old state and log records out of
your collection.

## Table, board and calendar views

Activate pair adds these fields to the collection:

* "Vikunja status";
* "Vikunja due" and "Vikunja start";
* "Vikunja labels";
* "Vikunja priority" and "Vikunja assignees".

It also adds the views "Table", "Board" and "Calendar", with the board grouped
by status and the calendar set to "Vikunja due".
After an upgrade, a load does the same for a collection that has none of these
fields. A collection that has the older fields gets the newer two, once, also
in those views. A load adds no view to it, so a collection made before the
calendar view gets that view only from Activate pair.

Your own fields and views stay as they are. A view or field of the plugin that you delete stays deleted
at the next load. Activate pair adds it again.

One more field, "Vikunja line", stands in no view: it records which task the
other fields show. Leave it alone.

The fields show the first top-level task of each note. An edit in a field, for
example a card that you drag to Done, goes to the task line and to Vikunja on
the next run. Subtasks and other tasks in a note have no fields.

You can add your own status choices, for example "Doing". Such a card stays
where you put it while the task is open, and nothing syncs for it.

Known limits:

* If you change a value on the task line and in the field between two runs,
  the line wins.
* A task line cannot state a priority. Only the field of a note's first
  top-level task sets it. Every other task keeps Vikunja's priority.
* A new title typed in a table cell renames the note and does not sync.
* A card that you add with "+ New" has no task line and does not sync.
* These views have not run in a live Thymer workspace yet.

## Plugin data

The plugin keeps its own data in a collection named "Vikunja Sync data",
which it creates and hides from the sidebar and the command palette. It holds
the state record (lease and server address), the conflict log and the
deleted tasks. Its lines are plain text, so they do not show in Journal,
Upcoming or Tasks. Do not edit or delete it.

## Requirements

* A Vikunja server that you reach over HTTPS. Plain HTTP works only for
  `localhost`, `127.x.x.x` and `[::1]`.
* The server must allow the origin that Thymer sends (CORS). See
  [CORS](#cors).
* A Vikunja API token. See [The API token](#the-api-token).
* The plugin tests against Vikunja v2.8.0. An older server shows a warning in
  the status bar.

## Install

A plugin runs with your own access to the workspace, so read the code before
you install it. Only workspace admins can install plugins. See
[Plugins in the Thymer docs](https://thymer.com/docs/plugins).

### From the link

1. In Thymer, open the **Plugins** panel.
2. On the **Global Plugins** tab, open **Add plugin** and choose
   **Install from URL**.
3. Paste `https://github.com/davdittrich/thymer-vikunja-sync`.
4. Click **Load Plugin**, review the details, then click **Install**.

**Check for updates** in the same panel finds newer versions.

### From the source

1. Build the plugin: `npm install`, then `npm run build`. This writes
   `dist/plugin.js`. Node 20.19 or newer is required.
2. In Thymer, open **Plugins** and create a global plugin.
3. Paste `dist/plugin.js` into **Custom Code**.
4. Paste `plugin.json` into **Configuration**.
5. Choose **Preview**, then **Save**.

Either way, the plugin adds a **Vikunja** item to the status bar and the
commands below to the command palette. Click the status bar item to open the
settings, make an [API token](#the-api-token), then run
[Activate pair](#first-run-activate-pair).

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
| `tasks_attachments` | read one, create, delete |

Without the last group, tasks sync and attachments do not. The plugin says so
once.

Revoke the token when you stop using the plugin.

## A project you may only read

If the project is shared with your Vikunja user read-only, Vikunja refuses the
plugin's writes there. The plugin skips each refused task, and the run goes on.
Once per load, the status bar warns that Vikunja refused a write and names the
project.

* Changes made in Vikunja still reach Thymer, and the line still links to its
  task.
* A refused field keeps its last synced value as the base, so your Thymer edit
  stays and no history line is written for it. A conflict you resolved for
  that field stays resolved and is applied once Vikunja accepts the write.
* A refused delete or park removes nothing and writes no tombstone.
* After a refused unpark, a new line that matches the parked task stays
  unlinked, and a restore keeps its tombstone. Once Vikunja accepts the unpark,
  the plugin links the line or ends the restore.
* Uploads and deletions of attachments for the task are skipped too.
* The plugin does not try a refused task again until the task changes in
  Vikunja or the plugin loads again. A refused new task waits until its line
  changes in Thymer.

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

## First run: Activate pair

1. Add a pair in the settings and save.
2. Choose **Activate** next to the pair in the settings. (The command
   `Vikunja Sync: Activate pair` does the same.)
3. If the pair has no target record yet, the plugin asks to create its sync
   records in its [data collection](#plugin-data): "Vikunja sync: state" (the
   target record), "Vikunja sync: conflicts" and "Vikunja sync: tombstones".
4. The plugin runs a dry run and shows its plan, for example "3 create in
   Vikunja, 2 create in Thymer". Below that it lists the writes by task title
   (20 at most, then "and N more"). A line that parks a duplicate or an
   unmatched task says which, for example "park (unmatched) in Thymer". It
   writes nothing before you choose **Confirm**.
5. After the run succeeds, the pair becomes active.

If Activate creates the target record, a marked Vikunja task whose
Thymer line is gone gets a line again. This rebuilds a lost target record. It
also brings back a line you deleted before that Activate. The confirm list
shows it as a create in Thymer. This stays on until one complete run finishes
without errors.

## Commands

All commands are in the command palette. A command acts on the pair of the
open collection, or of the open record when the panel shows one record and no
collection. If no pair matches, Sync now, Dry run and Audit act on every
pair. Open conflict log and Restore deleted task open the settings panel,
which lists the entries of every pair. Activate pair takes the first one that is inactive, has lost its
target record, or has links to another or an unknown server address.

| Command | What it does |
| --- | --- |
| `Vikunja Sync: Sync now` | Runs a full sync. |
| `Vikunja Sync: Dry run` | Shows what a full sync would write. Writes nothing. |
| `Vikunja Sync: Activate pair` | See above. |
| `Vikunja Sync: Audit` | Shows counts: linked tasks, tasks on each side, double claims, unlinked tasks, parked tasks. |
| `Vikunja Sync: Test connection` | Checks the address, the token and CORS. |
| `Vikunja Sync: Open conflict log` | Opens the settings panel (see [Conflicts](#conflicts)). |
| `Vikunja Sync: Restore deleted task` | Opens the settings panel (see [Restore](#restore)). |
| `Vikunja Sync: Settings` | Opens the settings panel. |

## When it syncs

The plugin runs at load (after 3 seconds), when Thymer gets focus, when the
window becomes visible, and on a timer. A return to the window starts at most
one sync a minute, unless a full run is due or a run is waiting. The timer runs only while Thymer is
visible. Nothing runs while Thymer is closed, hidden or minimized. Changes
made in Vikunja arrive when the window is visible again. Incremental runs read
only the Vikunja tasks that changed. A full run reads all of them. Requests
go one after another, at about three per second, so a small server keeps up.

The status bar item shows the result of the latest run. If a pair's run
fails, the item shows that failure, after the name of the pair's collection,
until the pair syncs again or you switch it off.

A **Sync now**, or the apply step of **Activate**, covers a run that was still
waiting. A dry run or an audit does not. A last full run that lies in the
future (the clock went back) counts as due.

## Dates on a line

A single date on a task line is the due date. A range states both the start and
the due. A task with a start and no due has nothing on its line: the "Vikunja
start" field shows the start.

Changing or removing the line's date keeps the start. To remove a start date,
clear that field, or remove it in Vikunja. A subtask has no fields, so remove its
start date in Vikunja.

## What syncs

Both ways:

* title (plain text);
* done (a canceled Thymer task counts as done);
* due date and start date ([how a line shows them](#dates-on-a-line));
* labels that are valid hashtags
  (letters and their combining marks, digits, `-` and `/`);
* description (plain note lines directly under the task). Thymer drops many
  invisible characters: tabs, no-break and other special spaces, line
  separators, zero-width characters and control characters. The plugin turns
  them into a space or a line break, or removes them. An emoji made of several
  parts shows as separate parts in Thymer. Vikunja keeps your characters until
  you change that text in Thymer;
* subtasks (task lines under task lines);
* attachments ([file lines](#attachments));
* priority, in the field "Vikunja priority" ([views](#table-board-and-calendar-views)).
  An empty field changes nothing.

A description edit in Thymer rewrites the Vikunja paragraphs whose lines
changed, and leaves the rest as it is. A changed part can hold more than plain
text: a link target, an image, a heading or a checklist. Then the plugin keeps
the Vikunja text and shows a conflict, whatever side the pair prefers. "Keep
Thymer" writes your text, and the changed parts lose their formatting.

In rare cases the rewritten paragraphs would not read back as your text, for
example after an indent change. Then the plugin writes the whole description
anew if it holds only plain paragraphs. Otherwise it shows the conflict, and
"Keep Thymer" writes the whole description as plain text.

From Vikunja to Thymer only:

* assignees, in the text field "Vikunja assignees" of a note's first top-level
  task. The field shows each name, or the username where there is no name.
  The plugin does not send an edit in this field, and overwrites it at the
  next run.

Not synced:

* Vikunja-only fields: reminders, percent done, repeat rule, color and
  favorite. They stay in Vikunja. Every update keeps them.
* Labels that are not valid hashtags. They stay in Vikunja. A Thymer hashtag
  with another character, such as `_`, stays on its line and is not sent.
* Comments. The plugin does not touch them.
* Thymer task statuses other than done and canceled. They stay local.
* Relations to tasks in projects that are not paired.

## Attachments

Each attachment of a Vikunja task is a file line under its task line. A file
that you add under a task line goes to Vikunja on the next run. A file may also
sit under one of the task's note lines; the note stays part of the description.
Any other line below a note takes the note out of the description.

* Only file lines sync. An image that you paste as an image line does not.
* A file over 20 MB does not sync, in either direction. The plugin says so
  once.
* If you delete a file line or an attachment, the pair's [deletion
  mode](#deletions) applies. In **delete** mode the other side is removed too.
  In **flag** mode the other side stays, and the plugin does not add the file
  again.
* A file line that you move or copy to another task is uploaded there.
* A deleted task takes its file lines with it, as it takes its note lines.
* The plugin reads a task's attachments only when the run reads the task. A
  change to the attachments alone can wait for the next full run.
* In **delete** mode, a device that has the task line and not yet its file
  lines can remove attachments, and no test with two devices has checked how
  likely that is.
* File lines made by the plugin have not run in a live Thymer workspace yet.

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
  one level first. A Thymer line that this load of the plugin never linked,
  for example one deleted while the plugin was off, reaches Vikunja only after
  this load has found it missing for 10 minutes. Until then, the line may still
  be on its way from another device. A reload starts the wait again.

For a day after a load moved task lines into notes, a missing line waits the
same 10 minutes in both modes.

**Breaker.** If one run would delete or park more than
`max(3, 10 % of the linked tasks)` tasks, the run stops before it writes.
Automatic runs never confirm. `Vikunja Sync: Sync now` lists the writes by task
title (20 at most, then "and N more") and asks you to confirm.

## Conflicts

A conflict is the same field changed on both sides since the last sync. The
plugin never decides by clock time.

* With no preferred side, the field waits in the conflict log. The settings
  panel lists each entry under **Conflicts** with the task title, the field
  and both values. Choose **Keep Thymer** or **Keep Vikunja**. A sync starts
  and applies the value to both sides.
* With a preferred side, that side wins. The other value goes to the log as a
  history line. The newest 500 per pair are kept. The settings panel lists
  them under **History**, newest first.

A parent pick that would make a cycle of subtasks is not applied. It stays in
the conflict log, and the status bar warns about the parent cycle.

While a conflict waits, the plugin reads its Vikunja task once per load, then
again only when the task changes. If the task is deleted in Vikunja meanwhile,
the next full run notices it.

Open the panel with `Vikunja Sync: Open conflict log`.

## Restore

The settings panel lists each tombstone under **Deleted tasks**, with the title
and the reason (`Vikunja Sync: Restore deleted task` opens it). A tombstone
holds the surviving task and, where it applies, the last synced state. Choose
**Restore** to restore the task, and a sync starts.

A restored Thymer line goes back to its note, or gets a new note when that one
is gone. A line deleted while the plugin was off also gets a new note: the
plugin remembers notes only while it runs. A task restored in Vikunja gets a new ID and loses its Vikunja-only
fields. The newest 500 tombstones per pair are kept.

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

## How it works

```mermaid
flowchart LR
    T[(Thymer collection)] <--> S[Task store]
    S <--> E[Sync engine]
    E <--> C[Vikunja client]
    C <--> V[(Vikunja project)]
    P[Plugin: triggers, commands, settings] --> D[Scheduler]
    D --> P
    P --> E
```

The plugin asks the scheduler what to do with each event: a timer tick, a
focus change, a command. For each pair that is due, the engine reads both
sides, matches the tasks and compares every field with the value of the last
sync. That value is stored on the Thymer line. A field that changed on one side
is copied to the other. A field that changed on both sides is a conflict.
The engine then plans all writes, stops if the breaker trips, takes the lease
of the pair and writes.

| Part | File | Main symbols |
| --- | --- | --- |
| Plugin | `plugin.js` | `Plugin` |
| Scheduler | `src/schedule.js` | `decide` |
| Sync engine | `src/engine.js` | `sync`, `audit`, `takeLease` |
| Task store | `src/thymer.js` | `createTaskStore`, `readMeta` |
| Vikunja client | `src/vikunja.js` | `createRemote`, `normalizeBaseUrl` |

To work on the code, run `npm test` and `npm run check`.

## Pinned SDK commit

The build uses the Thymer plugin SDK files from commit
`b77b884ef812de13b523e5305cb1ba61502290bc` of
[thymerapp/thymer-plugin-sdk](https://github.com/thymerapp/thymer-plugin-sdk).

## Known limits

* **Not run live.** Nothing after tag v0.1.0 ran live, as
  [Status](#status) says. Nothing ran on iOS or Android. Three SDK uses are still
  unverified or partly verified: reading the open collection and setting the
  calendar view's date field are marked "unverified SDK call", and of the focus
  and visibility events one fired live, which one is not recorded. See the
  Milestone 0 results in the [design](docs/designs/vikunja-sync.md).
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
* **One note per task.** A large project makes many notes, and each full run
  reads every note.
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
* **Rejected writes.** Vikunja rejects some writes as invalid, such as a tag
  over 250 characters. The plugin skips that task, warns once per load, and
  syncs the other tasks. It sends the write again only after the write or the
  task changes.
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
* Diagnostics plugin (Milestone 0): [diagnostics/README.md](diagnostics/README.md)
* License: [LICENSE](LICENSE)
