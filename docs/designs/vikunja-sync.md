# Vikunja Sync for Thymer

*   **Author:** davdittrich
*   **Status:** Implemented in 0.1.0
*   **Date:** 2026-12-12
*   **Source:** a concepts brief (not published), whose numbered
    decisions (1–31, "Decided by the author") win over its earlier sections.
    Facts are marked *(verified: source)* or *(unverified)*. Drafted with
    EGM (Elephant-Goldfish Model design workflow).
*   **Later decisions** (from three review rounds):
    *   D1: the Vikunja marker holds the Thymer line GUID.
    *   D2: Vikunja is read incrementally between hourly full runs; Thymer is
        read in full, locally, on every run.
    *   Breaker max(3, 10 %); plain-value merge base; sequential requests;
        date-only at 12:00 UTC; newest 500 tombstones kept; version 0.1.0
        ships for the platforms where Q1 passes; repository
        `davdittrich/thymer-vikunja-sync`; no timer runs while Thymer is
        hidden; restores go to the original record when it exists; the
        per-run scan must stay under 50 ms for 1,000 lines.
    *   Review 4: HTTPS only (plain HTTP only to loopback); ties paged by
        (`updated`, `id`) or read in full, never skipped; version warning
        restored (brief decision 1).

--------------------------------------------------------------------------------

## Overview

Vikunja Sync is a public [Thymer](https://thymer.com/docs/plugins) plugin. It
copies task creations, edits, completions and deletions in both directions
between each Thymer collection and the [Vikunja](https://vikunja.io/docs)
project the user pairs it with. Deletions are flagged on the other side by
default, not carried out. It is one global app plugin (ID
`davdittrich.vikunja-sync`, MIT license), built on the
[Thymer plugin SDK](https://github.com/thymerapp/thymer-plugin-sdk). It runs
only while a Thymer instance is open and calls the Vikunja REST API
(`/api/v1`) with an API token. Prerequisites: a Thymer platform where open
question Q1 passes, and a Vikunja server reachable over HTTPS that allows
the Thymer origin (CORS).

## The Problem

The author wants Vikunja tasks visible in Thymer notes, Thymer tasks pushed to
Vikunja, and both kept in step for chosen collections and projects (brief,
Overview and decisions 7–9). No tool does this today *(unverified: author's
statement)*, so tasks are copied by hand or not at all.

Two failures matter most, because neither shows itself: a task copied twice,
and a task deleted on one side without a trace. So "no duplicates, no lost
tasks" ranks above speed and above field coverage.

**How Thymer stores tasks.** A workspace holds *collections*; a collection
holds *records* (pages); a record holds *line items* (lines), which can nest.
A *task* is a line with a task status. *(verified: Thymer SDK `types.d.ts`;
Thymer docs `all.md`)* This design adds two terms: a pair's *scope* is every
record of the paired collection except the plugin's two *log records*
(conflicts and tombstones). The *target record* (the "state record") holds the
pair's lease and server address and receives no tasks: a task created from
Vikunja gets a page of its own, named as the task.

Four facts make the sync hard:

1.  **Thymer has no task object.** The due date is an inline date inside the
    line text, labels are `#hashtag` segments, notes are child lines. There is
    no priority, reminder or description field. *(verified: `types.d.ts`,
    `all.md`)*
2.  **No shared ID exists.** The plugin must store the link itself, on both
    sides, so that it survives a crash, a reinstall, a second device and a
    copied line.
3.  **The plugin runs in a browser context.** Thymer documents no HTTP helper
    or CORS bypass; plugins use plain `fetch` *(verified: SDK weather example;
    absence in `types.d.ts` and `all.md`)*. Vikunja allows cross-origin
    requests only from `localhost` by default *(verified: vikunja.io config
    docs, `pkg/config/config.go`)*, so a default server blocks the plugin in
    Thymer's web app. The live run on 2026-12-12 saw this in the web app; the
    desktop app connected after the server allowed the same origin (see Q1 in
    the results). Mobile: *(unverified: Q1)*.
4.  **A missing task is ambiguous.** It can mean deleted, moved, filtered out,
    not yet loaded, or a failed request. Vikunja's REST API has no trash
    *(unverified)*, so a deleted Vikunja task comes back only as a new task
    with a new ID.

## Goals

Each goal has a check, and a *false pass*: a way the check could pass while
the goal fails. The goal's test must rule out its false pass.

*   **G1. Two-way sync per pair.** A change on either side reaches the other
    side in the next run. A field that fails Q10 reaches it within one
    full-run interval.
    *   Check: after a run with no new edits, the next run makes zero writes.
    *   False pass: zero writes because tasks were skipped. Ruled out by G2's
        count check.
*   **G2. No lasting duplicates, no orphans.** Each task that is not parked
    links to exactly one task on the other side. A duplicate can exist for a
    short time (after two instances create at once, or after a lost create
    response), because neither platform offers an atomic claim
    *(unverified absence)*. The next full run parks the copy for the user. It
    never deletes a copy.
    *   Check: after any fixture and one full run, "Audit" reports linked pairs
        = Thymer tasks = Vikunja tasks (each minus parked), zero double
        claims, zero unlinked tasks, and the parked count.
    *   False pass: tasks hidden by a filter or a paging error. Ruled out by
        comparing "Audit" with counts taken directly from each side.
*   **G3. No lost tasks.** The plugin removes a task only in one case: the
    user turned on real deletion for the pair. Every removal writes a tombstone first (a retried removal
    reuses its unticked one). A tombstone holds
    the surviving side's current task and, when Thymer survives, the last
    synced state. The settings panel lists tombstones; "Restore" picks one and
    restores the task.

    Child tasks of a deleted line are moved up,
    never deleted with it. Limits: an edit made after the last sync and
    deleted on the same side is not recoverable by the plugin (Thymer's undo
    covers the Thymer side); a task restored in Vikunja gets a new ID and
    loses its Vikunja-only fields; the newest 500 tombstones per pair are
    kept.
    *   Check: after deletions on both sides, every original task is present
        or has a tombstone, and restoring each tombstone recreates it.
    *   False pass: a tombstone that lacks the fields needed to restore. Ruled
        out by restoring every tombstone in the test.
*   **G4. No silent overwrite.** If both sides changed the same field since the
    last sync, no value is discarded: by default the field waits in the
    conflict log until the user picks a value; with a preferred side, that
    side wins and the other value is kept in the log. Clock time never
    decides. Limit: an edit that lands inside the stale-write window (see
    "One sync run") can still be overwritten.
    *   Check: an edit to one field on both sides leaves both values present.
    *   False pass: a field that differs only through lossy conversion shows
        up as a conflict on every run. Ruled out by G1's check.
*   **G5. Field coverage.** Synced both ways: title (plain text), done (a
    canceled Thymer task counts as done), due date, start date (from a date
    range, else the "Vikunja start" field and the link data), labels (those that are valid hashtags), description (plain leaf
    note lines under the task), and subtasks (task lines under task lines).

    Priority syncs both ways through the "Vikunja priority" field. Assignees go
    to the "Vikunja assignees" field and never back. Vikunja-only fields
    (reminders, percent done, repeat rule, color, favorite) and non-hashtag
    labels stay in Vikunja and are kept by every update. Each mapping ships only after its open question passes.
    *   Check: per field, a round trip edits it on each side and compares.
    *   False pass: a Vikunja-only field silently reset by an update. Ruled
        out by checking those fields after every update test.
*   **G6. Works without author-specific setup.** "Test connection" reports one
    outcome (works, network or CORS problem, bad token, rate limit, server
    error, missing endpoint) and, for a network or CORS problem, the origin and
    the exact fixes. A server older than the newest tested Vikunja version
    gets a warning and keeps syncing; only a missing required endpoint stops
    it (brief decision 1).
    *   Check: one test per outcome, and the version warning, against a stub
        server.
    *   False pass: a CORS block reported as a bad token. Ruled out by the
        per-outcome tests.
*   **G7. Private token.** The token stays on the device, never in the shared
    plugin configuration (readable by every workspace member *(verified:
    Thymer docs)*), never in logs. It is bound to the server address it was
    entered for: if the shared configuration names another address, nothing
    is sent until the user confirms the new address on that device. The
    plugin stops at the first rejected token (at plugin load it checks the
    connection before the first run, so one rejected request halts every
    pair), so it never repeats failed
    logins *(Vikunja's failed-login limit: verified, vikunja.io/help/caldav,
    for CalDAV; unverified for REST)*. The token travels only over HTTPS, or
    over plain HTTP to the device itself (loopback). Boundary: other plugins
    running in the same Thymer origin can read device storage.
    *   Check: the token appears in no configuration write and no log line; a
        rejected token causes exactly one request; a changed address, or a
        plain-HTTP address that is not loopback, causes none.
    *   False pass: a token sent once to a new address before the check runs.
        Ruled out by asserting zero requests in that test.
*   **G8. Bounded load.** A run plans before it locks anything; only a run with
    planned writes takes the pair lease, so an idle run makes no synced
    writes. The lease is best effort: Thymer offers no atomic claim, so sync
    delay can let two claims overlap; the join and the duplicate repair keep
    the data right when that happens.
    *   Check: idle runs make zero synced writes; two instances with writes
        never execute writes for one pair at the same time while the lease
        is valid.
    *   False pass: no overlap because only one instance had writes. Ruled out
        by a fixture in which both have edits.
*   **G9. Safe first run.** A new pair does nothing until the user confirms a
    dry run that lists tasks to create, link and skip. Existing tasks with the
    same title and due date are linked only in that run. An ambiguous match is
    parked on both sides with an `unmatched` tag or label. When the user
    removes the tag from one task, the plugin links it to the one tagged task
    on the other side with the same title and due date, if exactly one
    exists; otherwise it creates the partner.
    *   Check: an unconfirmed pair makes zero writes from every automatic
        trigger; an ambiguous fixture produces zero links; removing a tag
        never creates a duplicate.
    *   False pass: zero writes because the pair was never run. Ruled out by
        running the confirmed apply in the same test.
*   **G10. Low cost per run.** Work grows with the number of changes, not with
    the number of tasks, except in the periodic full run.
    *   Check: request counts match the budget in
        [Full and incremental runs](#full-and-incremental-runs).
    *   False pass: a cheap run that misses a change. Ruled out by running the
        same edits through incremental runs and through full runs and
        requiring identical end states.

## Non-Goals

*   Sync while no Thymer instance runs. No server component.
*   Sync after each edit. Syncs start at plugin load, on focus, on "Sync now"
    and on a timer (default 5 minutes) that runs only while Thymer is
    visible.
*   Sync while Thymer is hidden or minimized: changes made in Vikunja arrive
    when the window becomes visible again.
*   CalDAV, unless a REST gap that CalDAV closes appears.
*   A relay or proxy shipped with the plugin.
*   Comments: not synced, not touched.
*   Editing Vikunja-only fields in Thymer.
*   Thymer statuses other than done and canceled: they stay local.
*   Vikunja relations to unpaired projects: such a subtask shows as a
    top-level Thymer task, and its Vikunja relation stays as it is.
*   More than one collection per project, or the reverse.
*   Moving a task between pairs: it counts as moved out of scope.
*   Correct date-only display in Vikunja for time zones UTC+12 to UTC+14.
*   Plain-HTTP servers other than loopback.

## Open Questions

The diagnostics plugin (milestone 0) answers each question on real Thymer and
Vikunja instances. Each answer is pass, fail, or untested. A *common* gate is
answered once on the web app and blocks the engine and the adapters; the
result, and the rule it fixes, is written into this document first. A
*platform* gate blocks only the support claim for that platform.

| ID | Question | Pass means | Gate | Blocks |
| --- | --- | --- | --- | --- |
| Q1 | Does plain `fetch` reach Vikunja on web, desktop, iOS and Android? Which origin does each platform send? Do plugins run on mobile? | An authenticated request succeeds | Platform | That platform |
| Q2 | How is a line's meta property read? Does it survive move, indent, reload and a second device? Does copy and paste copy it? Do records accept meta properties? What size round-trips? How long does a meta change take to reach a second device? | Survives all but copy; copy behavior, record support, size and sync delay recorded | Common | Link, base, lease, logs |
| Q3 | Does a line keep its GUID across move, indent and an undone delete? | Same GUID | Common | Link, deletion |
| Q4 | Does `createLineItem` set meta and task status in the call that creates the line? | Meta readable right after the call | Common | Creating tasks in Thymer |
| Q5 | Does a Vikunja task update reset fields the request leaves out? | Behavior recorded | Common | Every Vikunja update |
| Q6 | Which marker form survives the Vikunja web editor: hidden comment, last-line token, or only a label? | First surviving form chosen | Common | Crash recovery |
| Q7 | Endpoints, view lookup, page size, sorting and filtering by `updated`, time precision, listing-versus-`GET` field parity, and `GET` on moved and deleted tasks | Listing reproduces direct counts; parity holds; each behavior recorded | Common | Listing, change and delete detection |
| Q8 | Does Vikunja keep the sample HTML over two round trips? The probe does not run the plugin's text converter; the converter's gate is its unit tests | Two round trips, no difference | Common | Description |
| Q10 | Does every synced change raise `updated`? | Each change moves it | Common | Incremental runs |
| Q11 | Does Vikunja refuse a core update carrying an outdated `updated` value? | Outdated update refused | Common | Stale-write window |
| Q12 | Does a due date at 12:00 UTC show as that calendar day in Vikunja's UI? | Correct day | Common | Date encoding |
| Q13 | Which SDK calls add a command, a status bar item, a settings panel and a prompt; open a record; save configuration; and is the `refresh` icon valid? | Each works | Common | Plugin UI |
| Q14 | Does `delete()` on a line remove its children? Which characters may a hashtag hold? | Behavior and character set recorded | Common | Deletion, labels |
| Q15 | Device storage and Web Locks: do `localStorage` values persist and does `navigator.locks` exist? How long does reading 1,000 lines take? | Both present; reading under 50 ms on the slowest supported device | Common | Concurrency, per-run scan |

**Decided:** the circuit breaker limit (formerly Q9) is max(3, 10 %) of a
pair's links.

## Critical User Journeys (CUJs)

### CUJ 1: Pair and first sync

*   **Given**: Thymer collection "Work" holds 40 task lines. Vikunja project
    "Work" holds 35 tasks; 30 match a Thymer task by title and due date.
*   **When**: The user enters the address and token, runs "Test connection",
    pairs the two and runs "Activate pair".
*   **Then**: The dry run lists 30 to link, 10 to create in Vikunja, 5 to
    create in Thymer, and any ambiguous matches. Nothing is written before
    confirmation. After the confirmed sync, "Audit" reports 45 linked pairs,
    zero double claims, zero unlinked tasks, and the next sync writes nothing.

### CUJ 2: A Thymer task reaches Vikunja

*   **Given**: A paired collection after a finished sync.
*   **When**: The user types a task line with a date and a `#hashtag`, leaves
    Thymer and comes back.
*   **Then**: The focus sync creates one Vikunja task with that title, due
    date and label, and links both. The next focus sync writes nothing.

### CUJ 3: The same field changed on both sides

*   **Given**: A linked task due 1 March.
*   **When**: The user sets 3 March in Thymer and 5 March in Vikunja, then runs
    "Sync now".
*   **Then**: By default each side keeps its date and the conflict log shows
    both values to pick from. With "prefer Vikunja", both sides show 5 March
    and the log keeps 3 March as history.

### CUJ 4: A task deleted by mistake

*   **Given**: A linked task; real deletion is off (the default).
*   **When**: The user deletes the line in Thymer and syncs.
*   **Then**: The Vikunja task gets the label `thymer-deleted` and is parked,
    not removed. A tombstone appears. Restoring it recreates the Thymer line,
    links it to the same Vikunja task and removes the label.

### CUJ 5: A mass deletion

*   **Given**: Real deletion is on for a pair with 200 linked tasks.
*   **When**: The user deletes 60 tasks in Vikunja at once, and a sync runs.
*   **Then**: The circuit breaker stops the run before any deletion. The
    status bar names the reason; "Sync now" lists the deletions and asks for
    one confirmation. A listing that fails halfway never reaches this point:
    the run ends with no writes.

### CUJ 6: A server that blocks the plugin

*   **Given**: A Vikunja server with default CORS settings.
*   **When**: The user runs "Test connection".
*   **Then**: The result is "network or CORS problem", with the origin Thymer
    sends, the line `VIKUNJA_CORS_ORIGINS=<origin>`, and a proxy-header
    snippet. After the user applies one, the test passes.

## Technical Plan (Architecture)

### Shape

Five roles in nine modules; sync decisions live in `engine.js`, run-timing
decisions in `schedule.js`:

```text
 plugin.js     Thymer UI, timers, device storage
     │         schedule.js: when to run what (pure function)
     │         settings.js: the settings screen
     │         device.js: the stored token, redaction, UI timeouts
     ▼
 engine.js     sync and audit: every decision; no SDK, no fetch
     │                    │
     ▼                    ▼
 thymer.js            vikunja.js
 task store:          task remote:
 Thymer data access   Vikunja network access
 thymer-line.js:   the task line, its keys and role claims
 thymer-fields.js: record fields and views
 thymer-migrate.js: the move of older layouts
```

*   **`engine.js`** lists both sides, joins them, merges, plans, applies the
    breaker and the lease, writes in a safe order and reports. It receives a
    task store and a task remote as arguments and exports the normalizer both
    adapters use. It reads the clock only through an injected `now`.
*   **`thymer.js`** and **`vikunja.js`** translate between their side and the
    neutral task. Each has an in-memory fake for the tests. `thymer.js` owns
    every cache of the store; `thymer-line.js`, `thymer-fields.js` and
    `thymer-migrate.js` hold its line, field and migration code and keep no
    cache.
*   **`plugin.js`** owns the UI, the timers and device storage, and calls the
    engine. It decides nothing about sync. Its run decisions (which run kind,
    when to skip, what to save) come from **`schedule.js`**, a pure function
    tested without the SDK. **`settings.js`** draws the settings screen;
    **`device.js`** holds what both need: the token stored on this device, the
    one function that hides the token in a message, and the timeout of a UI
    call.

### The neutral task

Both adapters convert to one plain object; every comparison uses its normal
form, so a value that converts the same way on both sides never looks changed.

| Field | Thymer source | Vikunja source | Normal form |
| --- | --- | --- | --- |
| title | line text without the date and the hashtags | `title` | blank characters as below, trimmed, inner whitespace collapsed |
| done | status `done` or `canceled` | `done` | true or false |
| due, start | first date in the line; a range gives start and due | `due_date`, `start_date` | a date, a UTC date-time to the second, or none |
| labels | hashtag segments, reserved tags excluded | labels whose titles are valid hashtags (Q14), reserved labels excluded | lower-case, unique, sorted by code point |
| description | plain leaf note lines directly under the task | `description` as plain text, marker removed; a write replaces only the top-level blocks whose lines changed, and refuses (`"refused"`) a block that is not one plain `<p>`: a description conflict that waits for a pick under any `prefer`, whose "Keep Thymer" forces the write (thymer-todo-7gj) | trimmed, line breaks as `\n`, no trailing blank on a line; blank characters as below |
| parent | nearest ancestor task line in scope | the parent relation to a task in the pair | the parent's Vikunja ID, or none |
| priority | the `vs_priority` field of a note's main task; every other line takes the link's | `priority` | 0 to 5, or not stated; never a default |
| assignees | the link's; a main task's is the `vs_assignees` field's, and Vikunja's value always wins, so an edit there is written over at the next run | `assignees` names, else usernames | sorted, comma separated, or not stated |

**Blank characters.** A live probe of every code point in planes 0 and 1 (and
the tag characters) showed what Thymer drops from a line: `00`-`1F`, `7F`-`A0`,
`1680`, `180E`, `2000`-`200D`, `2028`, `2029`, `202F`, `205F`, `3000`, `FEFF`
and `FFFC`. The plain space, accents, variation selectors and emoji stay. So the
normal form, for titles, labels and descriptions:

* reads `85`, `2028` and `2029` as a line break;
* turns tab, form feed, vertical tab and every space separator into a space;
* removes the rest of the list.

The zero-width joiner is in the list, so a joined emoji shows as its parts in
Thymer. Vikunja keeps the original text until the sync writes that field, which
happens when it changes in Thymer.

**Dates.** A date without a time is stored in Vikunja at 12:00 UTC, which
falls on the same calendar day from UTC−12 to UTC+11, so Vikunja's UI shows
the intended day there (Q12). Users in UTC+12 to UTC+14 see the next day in
Vikunja (a Non-Goal). A time of exactly 12:00:00 UTC, on either side, reads
as a date without time. `normalize` does this for both sides, so they agree and
no run writes a date over the time: each side keeps what it shows until the date
changes.

**Reserved tags and labels** carry state, never content: `vikunja-deleted`,
`vikunja-moved`, `vikunja-duplicate` and `vikunja-unmatched`
in Thymer; `thymer-deleted`, `thymer-moved`, `thymer-duplicate`,
`thymer-unmatched` and `thymer-sync:<guid>` in Vikunja.

### Identity: the link

The link uses the two IDs that already exist (D1):

*   **Thymer:** one meta property on the task line holds the Vikunja task ID
    and the merge base: the plain normal form of each synced field after the
    last successful sync.
*   **Vikunja:** a marker names the Thymer line GUID. Tried in order (Q6): the
    hidden comment `<!-- thymer-sync:<guid> -->` at the end of the
    description; a last description line `[thymer:<guid>]`; the label
    `thymer-sync:<guid>`. The plugin writes the token only. It reads the other
    two forms. It removes the label, and before that it writes the token to the
    description, because the label may be the only marker.

Each create writes one side, then the other, in an order that lets the next
run finish an interrupted create instead of repeating it:

| Creating | First write | Then | A crash in between leaves | The next run |
| --- | --- | --- | --- | --- |
| Vikunja task from a Thymer line | the task, with the marker | the line's meta, with the full base | a marked task; its line has no meta | adopts it |
| Thymer line from a Vikunja task | the line with its meta in one call (Q4); the base's `done` false and description empty | the done status, the note lines, the full base, then the marker (thymer-todo-rw32) | a line whose meta names an unmarked task; the done status may be missing, and at most part of the description | adopts it; a missing done status takes the Vikunja value; any written note text counts as a Thymer change |

A create sends labels and the parent after the task. The adoption of a line
with no meta therefore uses the base `{ labels: [], parent: null }`, so an
interrupted create sends them and opens no conflict. The plugin cannot tell
such a line from one whose link was forgotten or that was moved back. There
too, a side with no labels or no parent takes the other side's value instead
of a conflict. Nothing is lost.

Writing the full base last means a crash can never make an empty local
description look like a deliberate deletion of the Vikunja description.

Q4 passed: the line and its meta appear in one call, so no fallback tag
exists.

**Duplicates.** Three rules keep them rare and short-lived:

1.  One instance writes per pair at a time (see
    [Concurrency](#concurrency)).
2.  A create request is retried only when the server refused it (rate
    limit). After a timeout, network error or server error, the run ends; a
    task the server did create is adopted by its marker next time.
3.  Every full run checks double claims:
    *   Several Thymer lines name one Vikunja task: the line the Vikunja
        marker names keeps the link. A copied line carries its original's
        meta under a new GUID, so a copy always loses: its stale meta is
        removed and it counts as new. If the marker names none of them (an
        interrupted concurrent create), the lowest GUID keeps the link and
        the others are parked `duplicate`.
    *   Several Vikunja tasks name one line: the lowest ID keeps the link.
        Every other task is parked `duplicate`, never deleted, even when it
        equals the winner: Vikunja holds fields the sync does not see.

### Task states

The join gives each task the first state that matches:

1.  **Parked**: it carries a reserved tag or label. It gets no writes.
2.  **Double claim**: see "Duplicates".
3.  **Linked**: the meta and the marker name each other.
4.  **Adopt-local**: a marker names an in-scope line without meta.
5.  **Adopt-remote**: a meta names a Vikunja task without a marker.
6.  **Moved**: the partner exists outside the pair's scope.
7.  **Deleted**: the partner no longer exists, or the Thymer line lost its
    task status. One case waits first: a marked Vikunja task whose line this
    device does not hold, and has not linked since load, is left alone while
    its `updated` is less than 10 minutes old (`ORPHAN_GRACE_MS`), and is
    judged again at the next full run. The line may still be on its way from
    another device. The age is measured with the device clock, so a clock
    more than 10 minutes ahead turns the grace off. In flag mode, a line that
    sync delivers later than the grace counts as deleted (a restore undoes the
    park).

    **Delete mode.** An old task whose line this load has not linked waits
    longer: the run deletes it after this load has found the line missing for
    10 minutes, at a later full run (thymer-todo-9xv). A deletion made while
    the plugin was off reaches Vikunja up to one full interval later.

    **Migration.** The grace measures the task's age. It does not cover an old
    task that `migrate` on another device moves into a new note: a device that
    receives the move before the note finds it nowhere. `migrate` stores the
    time on the target claim line before it moves task lines. While an older
    build's claim is in the pair's collection, or for 24 hours after that time
    (`MIGRATE_SETTLE_MS`), a marked task whose line is missing counts as
    deleted only once this load has found it missing for `ORPHAN_GRACE_MS`.
    A claim in a collection that is no longer paired does not count.

    **Rebuild.** When Activate creates the target record, the target's
    role carries `rebuild`. The record was lost, so this repairs damage. While
    the flag is set, a marked task whose line is gone counts as new. It gets a
    Thymer line again, with no grace wait.

    This also brings back a line the user deleted before that Activate, and the
    confirm list shows the create. A moved line is still parked. The flag
    clears after one run with a complete listing that finishes without errors,
    as a write under the pair lease. So an idle complete run with the flag takes
    the lease once. A cancelled or failed run keeps it.
8.  **New**: no link.

Every park (moved, deleted, duplicate, unmatched) removes the task's link
(meta or marker), so removing the reserved tag or label by hand un-parks it
for good. At the next run, an un-parked task joins as new, which creates its
partner. An un-parked `unmatched` task first looks for its partner: it is
linked to the one other-side task still tagged `unmatched` with the same
title and due date, whose tag is then removed; with no such task, or more
than one, it is new.

### Full and incremental runs

| Aspect | Full run | Incremental run |
| --- | --- | --- |
| When | plugin load, "Sync now", "Dry run", "Audit", and every full-run interval (default 60 minutes, kept per device), checked on each visible timer tick and on becoming visible | focus, becoming visible, and the timer (default 5 minutes) while visible |
| Thymer input | every task line in scope (local, no request) | every task line in scope (local, no request) |
| Vikunja input | every task, all pages | tasks changed since the watermark |
| Notices a Vikunja deletion | yes | only on one-page pairs (below), or when the join or an update reads the task and finds it gone |
| Notices a Thymer deletion | yes | yes |

*   **Thymer side.** Reading the whole scope is local and costs no request; Q15
    measures it. Deleted lines are found by comparing with the links seen in
    the previous run (kept in memory; every load starts with a full run).
*   **Changed Vikunja tasks** are read with keyset paging: tasks with
    `updated` at or after a cursor, sorted by `updated`, first page only; the
    cursor moves to the last task's `updated` and the request repeats until a
    page is short. Tasks seen twice are deduplicated by ID. A task changed
    during the listing moves to a later page, so none is skipped. The cursor
    is the pair (`updated`, `id`): the plugin filters
    `updated > T || (updated = T && id > I)` sorted by `updated` then `id`,
    which pages tied tasks exactly. If the server rejects this filter (400),
    it pages by `updated >= T` and remembers that for the server address until
    the plugin reloads, and more tied tasks than a page holds make the
    run a full run.
*   **Watermark.** The largest `updated` value in the listing, kept per pair on
    the device. It comes from the server, never from the device clock, and
    moves only after a run without errors. It never moves past a tie: while
    more than a page of tasks share the newest timestamp (after a bulk import,
    for example) and Q7's composite filter is unavailable, each run is a full
    run, which is complete; the first later edit ends this.
*   **One-page pairs.** When the last full listing fit on one page, an
    incremental run lists the whole project instead, in the same one request,
    and notices deletions at once. If that page comes back full, paging
    continues.
*   **Echo.** The plugin's own writes come back as changed tasks; the next run
    compares them, finds them equal, and writes nothing.
*   **Scheduling** (`schedule.decide`). No automatic run starts while the window
    is hidden or for an inactive pair. A due full run replaces a pending
    incremental one, and at most one run is pending. The last full run is saved
    only after a full apply run without an error or a halt; a saved time ahead
    of the clock counts as due. An `auth` error halts the pair until the token
    changes. One return to the window fires two events: an incremental run asked
    by a focus or visible event within 60 s of the last such request is dropped,
    unless a run is pending (thymer-todo-2gt7).

Request budget, counted at the network boundary:

| Run or task | Requests |
| --- | --- |
| Incremental run, nothing changed | 1 |
| Full run, nothing changed | ⌈tasks ÷ page size⌉ |
| Label lookup, once per run that changes any label | 1 per page of labels |
| Each new label | 1 |
| Each task updated in Vikunja | 1 read + 1 update, + 1 if labels changed, + 1 if the parent changed (2 when an old parent is removed) |
| Each task created in Vikunja | 1 create, + 1 if it has labels, + 1 if it has a parent |
| Each task deleted in Vikunja | 1 read + 1 delete, + 1 lookup if the run did not list it |
| Incremental run: each linked task not listed since the watermark whose line differs from its base (parent included if the parent line is linked) or that has an open conflict | + 1 read in the join, before the update's own read |
| Server hides `X-Pagination-Total-Pages` (CORS) | + 1 empty page per listing: idle incremental run 2, idle full run ⌈tasks ÷ page size⌉ + 1 |

Pairs run one after another on each device. Per visible hour, idle, with the
defaults of 5 and 60 minutes and without focus runs: devices × pairs ×
(11 incremental runs + 1 full run of ⌈tasks ÷ page size⌉ requests). The live
run measures this with 2 pairs on 2 devices and records it
here *(unmeasured)*.

### One sync run

1.  **List** both sides for the run kind. Any failed read ends the run here,
    so no decision rests on partial data.
2.  **Join** both sides into task states. A partner that seems missing is
    looked up before any conclusion: moved, deleted, or an error that ends the
    run.
3.  **Merge** each linked pair, field by field, against the base:
    *   local = remote ≠ base: nothing to send; refresh the base.
    *   local = base: send the remote value to Thymer.
    *   remote = base: send the local value to Vikunja.
    *   both changed and differ: a conflict. With a preferred side, that side
        wins and the other value goes to the log as history; otherwise the
        field waits in the log.
    *   no base (meta lost or unreadable): every differing field is a
        conflict.
4.  **Plan** the writes, including the user's conflict picks and picked
    tombstones. Each planned write records the values it expects on both
    sides. A dry run returns the plan here.
5.  **Gate.** A plan without writes ends here, unless the run must still clear
    `rebuild` or store the server address. The breaker comes first: a plan
    that deletes or parks more than max(3, 10 % of the pair's links) tasks
    stops the run. Then the run takes the pair lease.
6.  **Execute**: creates (parents first), updates, parent changes, then
    deletions and parks. Per task, the Thymer write comes first. The Vikunja
    calls follow in sequence: task fields, labels, parent. The base is written
    once, from what landed (see [Early exits](#early-exits)). Before each update the adapter re-reads the task and compares it
    with the expected values; on a difference it skips the write and leaves
    the task for the next run. A task found gone during an update is also
    left for the next run, whose join and breaker handle it. A park or delete
    whose target left the pair's scope writes nothing and counts as `stale`; its
    new tombstone is dropped. The lease is
    renewed between steps and before each Vikunja request attempt; a lost
    lease halts the run.
7.  **Report** counts, conflicts, parked tasks and errors.

**Validation before any request.** `configProblem(config, authBaseUrl)` checks
the configuration. The intervals must be in range and each pair complete. No
pair ID, collection or project may repeat. The address must be the one the token
is bound to, over HTTPS or to loopback. A failure, or a pair that is not in the
configuration, sets `halted: "config"` and `reason`. An inactive pair without
`allowInitialMatch` gets `halted: "inactive"`. Meta with a `v` above
`META_VERSION` (2) halts as `config` before the Vikunja listing. Unparsable meta
counts as lost.

**Stale-write window.** The Thymer adapter reads the line's tree, then reads
the line again (one `await`). Then it compares and starts the setters in one
JavaScript task. So the compare sees the line itself as it is now, but a change
to a note line during that one `await` is not seen. New note lines and a parent
move are written after later `await`s.

When `getLineItem` misses the line, the adapter reads the record once and takes
the line from that read. On the Vikunja side, an edit between
the re-read and the update can be overwritten unless Q11 passes.

### Early exits

A step can end before its last write lands (re-diagnosis of
thymer-todo-wur6, thymer-todo-8v0f, thymer-todo-cm5u):

| Exit | What happened |
| --- | --- |
| stale | the task or the line changed, moved or went since the run read it; that side writes nothing |
| forbidden, invalid | Vikunja refused the write (403, or 400, 412, 413, 422); that request did not land |
| missing | the task is gone (404) |
| partial | one of these after an earlier request of the same write landed; the error's `written` holds what landed |
| thrown | a network, server, rate, auth or store error; the failed request may or may not have landed |
| halt | the lease is lost, the plugin unloads, or the server moved; no Thymer write may follow |

The records a step can leave behind are the Vikunja task, the Thymer line, the
base in the line's meta, history rows, conflict rows and tombstones. These rules
hold at every exit:

1.  An overwritten value keeps a record until the user drops it. A conflict
    loser keeps its history row once the write of its side may have landed.
    A parked or deleted task keeps its tombstone.
2.  The base records only what both sides are known to hold. A field whose
    write landed takes the value the written side holds now; a parent write
    that ended between its two requests leaves no parent, and the base says
    so. A field whose write did not land keeps its base. So a later edit on
    one side alone syncs with no conflict.
3.  A tombstone goes when its task is restored or a live line links it again,
    and at no other time.
4.  A run reports a conflict only once its row is in the log (thymer-todo-2ite);
    a dry run reports the ones it would log. A conflict row and its pick go
    when the two sides agree, or once the picked value landed on both.

One owner keeps rules 1, 2 and 4 for a pair step: `settle` in `mergeSteps`, which
every end of the step goes through. The Thymer write comes first: its stale
check can end the step, and then no Vikunja write has landed yet.

| End of a pair step | History rows | Base | Meta |
| --- | --- | --- | --- |
| done (a refused Vikunja write also ends here) | dropped for the losers left unwritten | fields that landed move, refused ones keep theirs | written |
| Thymer write stale | all dropped: nothing landed | unchanged | not written |
| Vikunja write stale | Vikunja losers dropped | Thymer's fields move | written for a link that exists |
| task missing | dropped for the losers left unwritten | unchanged | not written |
| thrown | all kept: the failed request may have landed | fields that landed move | written for a link that exists, best effort |
| halt | all kept | unchanged | not written |

A link the step makes (a match) is written only once the step is done. A park
or delete logs its tombstone first and drops it only when nothing was removed:
the write was stale, or refused before any request landed. A create that fails
after its task landed links the line at once, with the base of what landed: the
task's fields, and its labels only if they landed (thymer-todo-chus). A task
that is gone again gets no link, and the next run creates it anew. A line made
for a new Vikunja task takes the base of the whole task once its create
returns, before the marker write (thymer-todo-rw32).

**Limit.** A halt writes no base, and links no task a create made. The next run reads a field that landed as
agreed, but an edit of it on either side before then reads as a conflict, or
the preferred side wins and the other value goes to the history. A parent write
halted between its requests leaves no parent in Vikunja, which the next run
reads as a Vikunja edit in the same way. No value is lost.

### Deletion

Each pair chooses a mode; both write a tombstone first.

| Mode | Thymer line deleted | Vikunja task deleted |
| --- | --- | --- |
| flag (default) | park the Vikunja task with `thymer-deleted` | park the Thymer line with `#vikunja-deleted` |
| delete (opt-in) | delete the Vikunja task | move the line's child task lines up one level, then delete the line and its leaf note lines |

A tombstone records the two IDs, the deleted side, the time, the reason, the
surviving side's current task and, when Thymer survives, the base. A deleted
line gets one tombstone while that tombstone is unticked. A retried park or
delete adds no second one.

A Thymer task counts as deleted only when its line is gone or is no task any
more. A task line that the listing missed but `locate` finds in scope is left
for the next run, since another device may have moved it during the listing.
The same look is taken again under the lease, before anything is parked or
deleted.

Restoring first checks whether the survivor has meanwhile gained a new link.
If so, the tombstone is only marked as resolved. A parked survivor has no
link, even when a park that ended after its label left the marker of the lost
line in place (thymer-todo-wur6). Nor has a survivor whose marker still names
the lost line because its park or delete has not landed yet: the restore links
it to a new line, and that run does not park or delete it (thymer-todo-1i5a).
Otherwise a flag-mode restore
recreates the deleted side and un-parks the survivor. A Thymer line goes back
to the record it was deleted from, or to a record of its own if that record
is gone. A delete-mode restore recreates every missing side.

After a deletion in Vikunja, the restore un-parks the line first and creates
its task after. A create that lands in part leaves the line live, the next run
adopts the new task by its marker, and no second one appears
(thymer-todo-fhz4). A live line with no link waits for the task its join
makes. A tombstone goes when its task is restored or a live line links it
again, and at no other time.

**Limit (thymer-todo-hsm).** The record a deleted line lived in comes from
`Cache.knownRecords`, which lives in memory. A line deleted before the first
run of a load has no record in its tombstone, so its restore makes a record
of its own even where the old one exists. No stored data covers this, by
the user's decision.

When both sides are gone, the restore creates the Thymer line first, drops the
tombstone, then creates the Vikunja task with the marker. The new line carries
a restore mark instead of meta: `{ v, restores: <tombstone entry ID> }`. So it
still counts as new, and the task's meta replaces the mark.

If the tombstone is still there on a later run, that run finds the marked line
and makes no second one. It restores the done status and description if they
are still at their create values. Then it drops the tombstone and creates the
task. If the user edits the line during this repair, the mark and the tombstone
stay for the next run.

A tombstone whose line already exists is only resolved. A restore recreates the
task only. Its former child tasks stay where they were moved, and nesting them
again by hand syncs as a parent change.

At the end of each full run that holds the pair lease, tombstones beyond the
newest 500 per pair are removed, and history lines the same way, in chunks of
50 with a lease renewal before each. A run with no planned writes holds no
lease and removes nothing, unless it must clear `rebuild` or store the server
address.

### Attachments

Each attachment of a Vikunja task is a `file` line under its task line. A task
row carries `attachments`, so no run lists them per task.

*   Only a row that was read in this run says an attachment is gone. A row built
    from the stored base carries none, and the run skips that task's files. A
    task with a file line outside its known set is read once to plan.
*   A file line holds its stamp: the attachment's ID and the ID of the Thymer
    file it was made from. A line that holds another file now has no stamp, so
    the new file is uploaded, and a delete takes only the file the stamp names.
    In delete mode the attachment it replaced goes only once the replacement is
    up: one too big, or not taken, keeps it.
    The task line holds the known set `{vid, ids}` in a key of its own. A set
    for another `vid` counts as empty.
*   A stamp counts only if its ID is known or among the task's attachments. Any
    other line is new, so a moved, copied or restored line is uploaded.
*   One pass per task: claim new lines by name, size and content, upload the
    rest, add the missing lines, then delete. A stop between an upload and its
    stamp therefore uploads nothing twice. The plan reads both files of a
    possible claim: two files with one name and size but other bytes stay two.
*   The pass reads the task's file lines again under the lease, as another
    device may have written since the plan. It leaves out as stale a claim or
    upload of a line whose file or stamp changed, and an add or delete of an
    attachment that a line now holds. It writes only its own changes to the
    known set read then, so the IDs another device added stay.
*   A stamp asks the lease first: an upload may outlast it. Before an upload
    the pass reads the task in Vikunja again and claims an attachment that came
    since, by name, size and content. That is another device's upload whose
    stamp a lost lease stopped, and it does not go up twice.
*   A deleted line, or a deleted attachment: delete mode removes the other side.
    Flag mode removes nothing and keeps the ID known, so it is not added again.
    A known ID with no line is a deleted line only for a device that saw the
    line in this load, or once the known set is 10 minutes old: another device
    may have the set before the line.
*   The writes are planned writes. Deletions count for the breaker. Vikunja's
    attachment calls name no project, so each upload, delete and import reads
    its task first. It writes nothing to a task in another project, and imports
    no file of one.
*   A refused token stops the attachment calls of the run, not the task sync. A
    file over 20 MB is neither moved nor remembered. Each is told once per load.
*   A stated size is only a hint. A download stops once the body passes 20 MB.
    A file found too big that way, on either side, is not read again in this
    load.

### One record per task

*   A top-level task from Vikunja gets a record of its own, named as the task,
    with the task line first. Subtasks and the description go under it. If the
    line or its status cannot be written, that record goes to the trash. An
    empty record of the same name that the run listed is taken first, so a crash
    between the two writes leaves none behind.
*   The record follows the task's title: when the synced title changes, the
    record is renamed if it still has the old title and the line is its first
    top-level task. A record that the user renamed keeps its name. While a title
    conflict waits, the stored values hold none, so the line keeps the last
    synced one (`named`) for that comparison.
*   After a removal or a move, a source record that holds only empty lines and
    is named as the task goes to the trash. A record with a role never does, nor
    one with a field value of the user's (the title, read-only fields and the
    plugin's five fields do not count), nor one with back references. The same
    rule decides which empty record a new task may take.
    An unparented line stays at the top level of its record.
*   A trashed record reads as "gone": Thymer returns neither it nor its lines.
*   On load, `migrate` moves each top-level task line of an old target record
    into a record of its own, under the pair's lock and lease. It takes the
    lease only when it has something to move, reads again, renews it between
    moves and stops when another device holds it. It is idempotent. A pair held
    by another window or device is told to the user and tried again after two
    minutes, until it runs.
*   The claim line leaves the old target record only when a fresh read of that
    record finds no top-level task line with a title in it. Otherwise `migrate`
    stops with a store error, the claim stays, and the next load moves the rest.
    One test (`movesOut`) decides which lines move, for the moves and this check.
*   `migrate` adds the fields and views only after the moves. Once a collection
    saves its configuration, the records read before the save give no lines
    (seen live, thymer-todo-jx4g): 0.2.0 added them first, so on a collection
    with none of the fields it moved the claim and left the task lines behind.
*   A load repairs a record that 0.2.0 left so. It moves the record's top-level
    task lines into notes of their own, as above, when each of these holds: the
    record is in the pair's collection and holds no claim; its name starts with
    "Vikunja: "; every such line is linked; it has no top-level text line that
    is not blank; and the pair's target claim in the data collection carries
    the migration stamp, which only `migrate` writes. A record whose one such
    line has the record's name is a task's own note and stays. Before the moves
    the stamp is written again, so another device waits `MIGRATE_SETTLE_MS`
    before it reads a moved line as deleted.
    Limit: a record that Activate pair adopted in 0.1.0, whatever its name, is
    not repaired; its tasks stay where they are and keep syncing.

### Record fields (table, board and calendar views)

`ensureRecords(activate)` adds the fields and three views to the pair's
collection, each only when its ID is missing. `migrate` does so for a
collection with none of the fields. A collection with the older fields gets
`vs_priority` and `vs_assignees`, once: the collection's custom key
`vikunjaSyncFields` records it, so a deletion by the user holds. The fields are
`vs_status` (choice: Open or Done), `vs_due`, `vs_start`, `vs_labels` and
`vs_priority` (choice: IDs 0 to 5) and `vs_assignees` (text).

The views are `vs_table`, `vs_board` and `vs_calendar`, whose
`group_by_field_id` is `vs_due` (not checked live); the newer field IDs are added to them
where missing. The user's own fields and views never change. One more field,
`vs_line`, is in no view: it names the line whose values the others hold. A stamp counts only while that token names its line, so a
line that left the record and returned reads as unmirrored.

A record's *main task* is its first top-level task line. Its line meta
`davdittrich.vikunja-sync.fields` holds the stamp `{rec, status, due, start,
labels}`: what the fields held, read back, after the last write.

*   `list` and `update` read a main task the same way: a field that differs from
    a stamp of this record wins while the line still equals that stamp. Else the
    line wins. Without a stamp for the record, fields are ignored. A status choice
    of the user's own is no edit, stands in the stamp as open and is kept while
    the line is open.
*   `setMeta` mirrors: it gives line and fields that one value and writes the
    stamp. `create` and `update` write no fields. When line and field were both
    edited, the line's value goes to the field too.
*   A field write that does not take leaves the meant value in the stamp and,
    under `pending`, what the field still holds. That value is no edit, another
    one is. The next `setMeta` of the task, under the pair lease, tries the write
    again. Until then the field shows the old value. No read writes.
*   A waiting conflict writes no meta, so `log` mirrors the task of a conflict
    it records. A later field edit then counts against that stamp.
*   The stamp's dates are what the line reads as after the write. A start that
    the line cannot set or clear therefore stays an edit in its field.
*   `migrate` mirrors every main task without a stamp for its record, and
    `remove` mirrors a promoted task from its line alone.
*   A line states no priority. The field wins when it differs from the stamp;
    there is no "line equals stamp" clause. The stamp holds the link's priority
    and none while the link has none. So a waiting conflict keeps the field's
    value, and `mirrorNow` does not write the field then. A field without a
    stamp counts as the line's value while `vs_line` is empty or names it.
    `update` writes the field when the engine changes the priority.
*   A task the plugin creates in Vikunja always gets a priority, 0 where the
    line has none. Vikunja gives such a task 0, and a base without it would
    read a later edit as a conflict.

### Dates on a line

A single date on a task line is the due date. A range states the start and the
due date. A start with no due stays off the line.

*   A line that is no range states no start. `list` and `update` take it from the
    link data, and `list` takes a main task's from its field where the user
    edited it. Typing one day on such a line sets the due; the start stays.
    Removing what the line shows removes the due only.
*   To remove a start, the user clears the "Vikunja start" field or removes it in
    Vikunja.
*   `update` writes the line alone. A stop before `setMeta` leaves a line that
    agrees with Vikunja, or one whose start reads from the older link data.
    Neither sends Vikunja a wrong value.
*   Meta `v: 1` (0.1.0) wrote a start with no due as the line's date. A `v: 1`
    link of that kind reads a lone date as that value, and no date as a removal
    by the user. `migrate` moves it off the line and then writes `v: 2`, under
    the lease. While it does, `moving` names the value, so a stop between
    changes no reading. `update` writes no line that Thymer refused to mark. A line
    that differs from the link was edited since: it
    stays `v: 1` until a sync writes its meta. A build that knows only `v: 1`
    stops on a `v: 2` link.
*   Where a link is dropped (`park`, `forgetLinks`), the meta keeps `{v, start}`,
    which reads as no link. It keeps the priority the same way, so a restore
    of a parked line that is not a note's main task makes the task with it. A restore mark holds the start and the priority the same way until the
    task's link replaces it.
*   A waiting conflict leaves the link's base without the field. Where that is
    a start the line does not state, or a priority, `setMeta` keeps the value
    the line read as beside the base, in the same `start` and `priority` keys,
    and reads take it from there while the base has none. Else a match after
    `forgetLinks`, or a subtask, would lose the local value.

### Conflicts

The conflict log is the only conflict state. Each open conflict is a line in
the pair's conflict record, one per task and field, with two text lines below
it: the Thymer value and the Vikunja value as they were when logged. The pick
is line meta on the entry (`pick`); an older build's ticked task reads as a
pick too. Log lines are text lines, so no log entry shows as a task. On each
run:

*   a side is picked, and both sides still hold the logged values: apply it to
    both sides and remove the entry;
*   picked, but a side changed since: rewrite the entry with the current values,
    without the pick;
*   no pick: the entry stays;
*   the two sides now agree (edited by hand): remove the entry.

With a preferred side, losing values are written as plain history lines,
newest 500 per pair. An open conflict leaves the log only when you pick a side,
when the two sides agree, or when a preferred side settles it (the history keeps
both values).

The settings panel lists three things per pair. Open conflicts show the task
title, the field and both values, with "Keep Thymer" and "Keep Vikunja". Deleted
tasks show the title and the reason, with "Restore". A button stores the pick
and starts a sync. "History" shows each overwritten field with both values,
newest first. "Open conflict log" and
"Restore deleted task" open the panel.

### Plugin data

The role records live in a *data collection*, marked by the configuration field
`custom.vikunjaSyncData`. The plugin creates it on first use
(`data.createCollection`, `saveConfiguration`) as "Vikunja Sync data", hidden
from the sidebar and the command palette. No pair can select it.

The marker can reach a second device after the collection. Where no collection
is marked, one that holds a role record whose claim names another collection
counts as plugin data, so the device makes no second one. A device that sees
the collection before its claim lines still makes one.

A scan reads the pair's records and the plugin data. Only the pair's own records
hold tasks. A role claim names its pair (`collectionGuid`). A claim that an
older build wrote has no such field and counts only in the pair's records.

`migrate` moves an older build's state claim line into a fresh page of the data
collection. Lines indented under it move up one level first and stay with the
user. Of several state claims only the winning one moves; the others give up
their tasks and then their role. The two log records move there whole. The claim line names the
record it left (`from`) until that record is trashed or kept, so a load after a
crash finishes the step.

A move first takes an empty record of the same name, if one exists, so a crash
between a create and its move leaves none behind.

While a rewrite runs, the old line and its copy can both claim one entry. The
copy names the old line (`was`), so the log reads the copy only, and the next
load deletes the old line. A log entry that an older build wrote as a task is
written again as a text line with its choices and meta; a tick becomes the
pick.

The task store (`src/thymer.js` with `thymer-line.js`, `thymer-fields.js` and
`thymer-migrate.js`) is the only access to Thymer task data.

*   **Status.** `getTaskStatus()` `null` means no task; `done` and `canceled`
    mean done. Writing done sets `done`. Writing not-done sets `none` only on a
    done or canceled line. Every other local status, such as `started`, is kept.
*   **Reading.** The title comes from the text segments, including formatted
    text, links and references (`TITLE_TYPES`). The first `datetime` segment that holds a date
    is due (a range gives start and due). `hashtag` segments are labels;
    reserved ones go to `reserved`. The description is the child text lines with
    no task status and no children other than file lines. A file line under a
    note is the task's file: it stays when the note's text goes, and goes with
    the task.
*   **Writing** changes only the segments of changed fields; other segments,
    rich formatting and reserved tags stay. Dates are built with `DateTime`.
    Every setter result is checked; `null` or `false` raises `StoreError`. A
    GUID that no longer exists is omitted by `list` and is `"stale"` to
    `update`.

| Port method | SDK calls *(verified in `types.d.ts` unless marked)* |
| --- | --- |
| `list` | `getAllRecords()` of the pair's collection and the data collections, each record's line items; log records skipped by role |
| `locate` | `data.getLineItem(guid)` (on a miss, a scan of the workspace), then `getRecord()` and its collection |
| `create` | `parentLine.getRecord()`, or `createRecord` for a top-level task (a restore reuses its record, and a spare record of the name is used first); `createLineItem(parent, after, "task", segments, properties)` with the meta in `properties` (Q4); `setTaskStatus` for a done task; then one `createLineItem` per note line |
| `update` | re-read and compare with `expect` (synchronous), then `setSegments`, `setTaskStatus`, leaf note lines created, changed or deleted; parent via `move(newParent, after)`, the record as parent and its last top-level line as `after` for the top level |
| `setMeta` | `setMetaProperty("davdittrich.vikunja-sync", json)` |
| `park` | scope check, then a fresh read; `setSegments` adding or removing the reserved hashtag; on parking, `setMetaProperty` leaves only what the line cannot state, or `null` |
| `remove` | with a pair, re-read the collection's records; with an expect, read the line as `update` does and return `"stale"` on a difference; `move` each child task line up one level; `delete()` each leaf note and file line; `delete()` the line |
| `lease`, `setLease` | `setMetaProperty("davdittrich.vikunja-sync.lease", json)` on the reserved first line of the target record (Q2: records take no meta) |
| `server`, `setServer`, `forgetLinks` | `setMetaProperty("davdittrich.vikunja-sync.server", json)` on the same line; `forgetLinks` also clears line meta, rewrites tombstone entries and deletes conflict entries |
| `roles`, `ensureRecords` | scan of the pair's and the data collections for the role property of each reserved line; `createRecord` in the data collection, then `createLineItem` for the reserved line with `davdittrich.vikunja-sync.role` |
| `read` | one scan answers `roles` and `list` together, so a run reads the pair once (thymer-todo-6oa); a scan with no target claim, as another device's migration can leave it, takes its roles from a second scan |
| `log`, `readLog`, `pick`, `dropLog` | `createLineItem`, `setMetaProperty` for the pick and `getTaskStatus` for an old tick in the log records; `delete()` children first *(unverified: Q2 for entry meta)* |

### First run

A new pair is inactive: automatic triggers skip it. "Activate pair" first
asks to create the sync records: the target record ("Vikunja sync: state") and
the two log records ("Vikunja sync: conflicts" and "Vikunja sync:
tombstones"), and stores each record's role. A created target also gets
`rebuild` (see [Task states](#task-states)).

Then it shows a dry run. Confirming authorizes exactly that
plan, breaker included. The confirmation lists the writes by task title, 20 at
most; a park of a duplicate or unmatched task says which. The apply run
recomputes the plan, and if it differs from the one shown (titles included), it stops and shows the new plan for a new confirmation.
Only after the apply succeeds is the pair marked active in the shared
configuration.

At every later run, a missing log record is recreated empty; a missing
target record halts the pair ("target record missing") until the user runs
Activate again; two records claiming one role resolve to the lowest GUID, and
"Audit" reports the other. Ambiguous
matches are parked `unmatched` on both sides (see
[Task states](#task-states) for how they are resolved).

### Server address change

The links belong to the server they were made on. A run whose configured address
differs from the stored one halts as `server` before any request or write. A run
also halts as `server` when the stored address changes after it started: it
checks at the lease confirmation and at each renewal, and releases its lease.
One rule (`serverHalts`) decides at all three points.

A run also halts as `server`, before any request or write, when a line of the
pair is linked and the plugin has stored no server for it (`linksUnplaced`).
The plugin does not know where the links belong, so no run adopts the
configured server. This includes the run of "Activate pair". A run stores the
address under the lease before its first link write, so an interrupted run
leaves no such link. This state exists only if the record that held the value is
no longer the target (for example after you change the project of a pair), or
if an unreleased build made the links.

The stored value can also be one of two markers. `forgetLinks` stores
`FORGETTING` first and `FORGOTTEN` last. `FORGETTING` halts every run.
`FORGOTTEN` halts every run except the one of "Activate pair" (the run with
initial matching).

That run stores the configured address in place of
`FORGOTTEN`, under the lease, after its last step and the log trim. It does
this only when the apply ends without an error or a halt and skips no write,
also with an empty plan. An Activate apply that skips a write (stale or gone
task) halts as `incomplete` and asks for Activate pair again; the pair does
not become active. A dry run, a failed or cancelled apply, or a cancelled confirmation
leaves `FORGOTTEN`, so the automatic runs stay halted. The state lives in the
data only; the configuration and the active flag of the pair do not change.

Save asks "Are the linked tasks on the Vikunja server at this address?" when you change the
address and a pair either stores a different address, or stores none and has a
target record. Activate asks when the stored address differs from the configured
one (an edit outside the settings), or when none is stored and the pair has a
target record and linked lines.

*   **Same server:** the links stay and the new address is stored.
*   **Another server:** `forgetLinks` runs and no task is deleted. The answer
    saves no configuration. "Activate pair" then matches by title and due date.

A pair whose forget was interrupted (`FORGETTING`) is finished without the
question. Save does not ask about a pair that is `FORGOTTEN`: there is nothing
to decide. Another device can write while the question is open, so the value
read under the lease decides each pair: `FORGETTING` finishes the forget and
`FORGOTTEN` gets no write. The other pairs are asked once. Save then stores the new address in
the configuration as usual.

Activate takes a pair whose stored value is a marker. It finishes an
interrupted forget first. After "Another server", or on `FORGOTTEN`, it goes
straight on to the dry run, the plan confirmation and the apply.

The store writes of this question wait for the queued runs. Each takes the Web
Lock of its pair. The plugin takes the leases of all pairs before the first
write, under an owner ID of its own (`<instance>:server`). A run of the same
device therefore cannot take or release that lease. If another window or device
holds one, it changes nothing and says so. It renews a lease before each write
and refuses the write if that lease already ran out; at the end it releases the
leases.

The status texts are "the server of the linked tasks is not confirmed: run Activate pair to decide"
(`server`; with `FORGOTTEN` the reason says the links are forgotten and that
Activate pair matches by title and due date), "activation not finished"
(`incomplete`) and "stopped: the plugin was unloaded" (`cancelled`).

A refused configuration save shows "Thymer did not save the configuration."

### Concurrency

*   **One device:** each run holds a browser lock (Web Locks API) for its pair
    (Q15; without Web Locks the run goes ahead, since the runs of one window
    are chained). A trigger that arrives during a run of the same window leaves
    one pending run, never a queue. A trigger that finds another window holding
    the lock is dropped: the status bar says "Another window runs this pair",
    and a later trigger runs it.
*   **Several devices:** a best-effort lease in a meta property of the reserved
    first line of the target record. A run with planned writes claims it (expiry in 2 minutes), waits
    for the meta sync delay that Q2 measures (2 seconds until then), and
    re-reads it; it executes only if the lease still names
    this instance.

    While it executes, it renews the lease when 30 s have passed. It checks
    between steps and before each Vikunja request attempt. It clears the lease
    at the end. Each renewal and the release first check that the lease still
    names this instance. A run that finds it lost halts at once. The lease read
    also returns the stored server address; if it moved, the run halts as
    `server` (see [Server address change](#server-address-change)).

    A renewal also finds its own expired lease lost: another device may hold it
    and not have written so here yet. A file line that comes from Vikunja
    checks again after its upload to Thymer and before the line.

    A run that finds another instance's valid lease stops with "lease held". A
    lease more than 4 minutes in the future counts as expired, which bounds
    clock skew. A dry run never writes the lease.

    The lease is best effort in time as well. One request with a 60 s
    `Retry-After` wait and a 20 s timeout takes about 80 s. That is below the
    90 s the lease still has at least. A step that spends longer between two
    checks, for example in slow Thymer calls, can outlast it. Another device
    can then claim the pair.
*   **Full-run cadence** is kept per device: each device runs its own hourly
    full run. That costs each open device about ⌈tasks ÷ page size⌉ reads per
    hour and needs no synced write and no clock agreement.

### Vikunja transport

*   One request at a time, a new remote object per run (so caches last
    exactly one run), a 20-second timeout, and no redirects followed, so the
    token is never forwarded to another host by a redirect. The server
    address is normalized (URL form, no trailing slash). Every comparison of
    two addresses uses that form. Another spelling is no move, even one that an
    earlier build stored. Only `https://`, or
    `http://` to loopback (`localhost`, `127.0.0.0/8`, `[::1]`), is accepted:
    any other address is refused when saved and at the start of every run,
    before any request. Request starts are at least 334 ms apart
    (`MIN_GAP_MS`), about 3 per second.
*   Errors have one typed form: network (a `fetch` TypeError, or an answer
    from another origin), auth (401, or 403 on a read: syncing stops until the
    token changes), forbidden (403 on a write: the task's project is shared
    read-only; that task is skipped with one warning, and the run goes on),
    invalid (400, 412, 413 or 422 on a write: the server rejects the write for
    its task, such as a label over 250 characters; skipped like forbidden, and
    not sent again until the write or the task changes; a write of several
    requests that fails after some landed holds what they overwrote in
    `written`, with the value Vikunja holds now, and the engine keeps their
    history rows, their base and a park's tombstone, thymer-todo-3e9m,
    thymer-todo-61xi, thymer-todo-8v0f), rate (429), missing (404), server (every other status, such as
    409 or 5xx, and 400 or 422 on a read; a timeout; an answer of the wrong
    shape). A rejection
    of a token that is replaced by now stops nothing. One
    exception: a 403 on a per-task read (get, update, park, remove) means the
    task is not visible to this token, so it counts as moved. A 403 on
    `/projects` or `/info` is auth.
*   Retries: reads, updates and deletions retry rate errors, and server errors
    with no status or a 5xx status, up to 3 times with exponential backoff and
    full jitter, or as `Retry-After` says (capped at 60 seconds). Creates retry
    only rate errors. A DELETE answered 404 counts as done.
*   An upload is multipart (field `files`) and retries as a create does. An
    upload or a download has a timeout of 60 seconds. A 401 or 403 on one of
    these calls does not stop syncing.
*   `/api/v1/info` (no token needed) is read only by "Test connection" and at
    plugin load; a version older than the tested one adds a warning.
*   **Endpoints** (`src/vikunja.js`, the only `fetch` caller):

    | Port method | Request |
    | --- | --- |
    | `check` | `GET /api/v1/info` (no token), then `GET /api/v1/projects` |
    | `list` (full) | `GET /api/v1/tasks?filter=project = <id>&per_page=50&sort_by=id&order_by=asc&page=<n>` |
    | `list` (incremental) | `GET /api/v1/tasks?filter=project = <id> && updated >= '<since>'&sort_by=updated&sort_by=id&order_by=asc&order_by=asc&per_page=50`; the next pages filter `updated > <u>` or (`updated = <u>` and `id > <i>`), or `updated >= <u>` after a 400 |
    | `get` | `GET /api/v1/tasks/{id}` |
    | `create` | `PUT /api/v1/projects/{id}/tasks` |
    | `update` | `GET /api/v1/tasks/{id}`, then `POST /api/v1/tasks/{id}` with the full task |
    | labels | `GET /api/v1/labels?s=` (cached per run), `PUT /api/v1/labels` for a new one, `POST /api/v1/tasks/{id}/labels/bulk` to set them all at once |
    | parent | `DELETE /api/v1/tasks/{id}/relations/parenttask/{old}`, `PUT /api/v1/tasks/{id}/relations` with `relation_kind: "parenttask"` |
    | `remove` | `GET /api/v1/tasks/{id}`, then `DELETE /api/v1/tasks/{id}` |

*   **Update sequence.** `update` re-reads and compares with `expect`; on a
    difference, or a task in another project, it returns `"stale"`. A marker
    write with no changed field compares nothing and is `"stale"` only on a task
    parked other than `unmatched`. A changed field sends the full task with the
    changed fields (Q5), then the labels, then the parent. Labels that are not
    valid hashtags (Q14) are kept as they are. `remove` compares the same way
    before the DELETE: an edit since the listing keeps the task.
*   **Conversions.** A date-only value is 12:00:00 UTC in Vikunja. Vikunja's
    zero date means none. `htmlToText` and `textToHtml` are pure JavaScript and
    run the same in Node and the browser. They scan the tags once and decode
    entities. The marker is read, stripped and rewritten in the Q6 form. A
    user's `[thymer:` is written with a zero-width space after the `[`. That
    survives the web editor and never reads as the marker. Reserved labels go to
    `reserved`. The named entities are those of HTML 4.01 plus `apos`, and they
    are case-sensitive. The common XML names and `nbsp` also decode in any case.
    An unknown name stays as text.
*   `textToHtml` writes one paragraph per line of normal-form text, which holds
    no tab. `htmlToText` keeps its spaces, so the text round-trips.

### Stored state

| What | Where | Why there |
| --- | --- | --- |
| Pairs, delete mode, preferred side, intervals, server address, active flag | shared plugin configuration | all devices need it; no secret |
| Token with its server address | device storage | secret; bound to the address |
| Last full run, instance ID | device storage | per device; losing them costs one full run |
| Vikunja ID and merge base | meta property on each task line | travels with the task |
| Thymer GUID | marker on each Vikunja task | travels with the task |
| Attachment stamp and known set | meta properties on the file line and the task line | a link write does not rebuild them |
| Record role (target, conflicts, tombstones) and lease | meta properties on a reserved first line of each record (records take no meta, Q2) | shared; found by role, the lowest GUID winning if two claim one role |
| Server address the links belong to | meta property on the reserved first line of the target record | shared; links made on one server name other tasks on another |
| Conflicts, history, tombstones | text lines in the two log records of the data collection | out of the user's notes and task views; the settings panel shows conflicts and tombstones |

### Milestone 0: diagnostics

A separate plugin answers the open questions on the user's own Thymer and
Vikunja. It reads the address, token and a test collection from the `custom`
fields of its configuration (Q13: the SDK has no prompt dialog). It works in
resumable steps ("start", "continue", "clean up"), because
some questions need a reload or a second device. Steps and results are written
as lines into a Thymer record titled `VS-Diag`, which syncs to the second
device and needs no console.

**Results, Vikunja side (2026-12-12, Vikunja v2.8.0).** Run headless from node
against the author's server (no browser, so no CORS test), with two steps in
the Vikunja web UI done by the author. The Thymer rows were run in the author's
desktop app (Thymer 1.0.20) by a script over the app's MCP server and a plugin
configuration trigger. One app restart was done by the author. No second
device, copy and paste, undo, or mobile run was possible.

| Q | Result | Observed | Rule it fixes |
| --- | --- | --- | --- |
| Q1 | web: pass; desktop: pass; iOS: untested; Android: untested | Node (headless, no CORS test): pass (`/info` 200, authenticated list 200). Live run 2026-12-12: the web app first showed a CORS error naming the origin `https://davdittrich.thymer.com`; after the server allowed that origin, Test connection said "Connection ok (Vikunja v2.8.0)" in the web app and in the desktop app (user report, bj6.7). Nothing was run on iOS or on Android | iOS and Android stay untested until run there |
| Q5 | pass (behavior recorded) | A title-only update reset `priority`, `description` and `due_date` | Always send the full task |
| Q6 | pass | Last-line token survived the web editor; the hidden comment did not | Marker form: last-line token (then label) |
| Q7 | pass, one gap | List with `GET /api/v1/tasks?filter=project = <id>`: 58 of 58 tasks, 50 per page. The view listing hid the 10 done tasks. `/tasks/all` returned 400. No field differences from `GET`. Sort by `updated`, `updated >=` and the composite tie filter worked. The tie group had only 4 tasks (bulk call skipped), so the same-second case with many ties is untested. `updated` has second precision and a UTC offset. A moved task `GET`s as `elsewhere`; a deleted task answers 404 | Use the `/tasks?filter` endpoint, page size 50; page ties with the composite filter (tested on 4 ties only); on a 400, page by `updated >=` and run full when the ties fill more than a page |
| Q8 | pass | Vikunja kept the sample HTML over two round trips; entities are stored escaped (`&amp;`). Neither the editor nor the plugin's converter ran | Narrowest converter that keeps the fixtures stable; its gate is the unit tests |
| Q10 | pass | Title, description, done, priority, due date, label and relation each moved `updated`; a plain `GET` did not | Incremental runs as designed |
| Q11 | fail | An update carrying an outdated `updated` was accepted (status 200, title changed) | No conditional update: keep the stated stale-write window |
| Q12 | pass | Due date `2026-07-15T12:00:00Z` was stored as `14:00+02:00`; the author saw day 15 in the web UI | Date encoding as designed |
| Q2 | partial: pass for what ran, untested for the rest | Line meta set with `setMetaProperty` is read through `props` on a freshly fetched line; the cached object that wrote it does not show it. It survived a full restart of the desktop app and a move plus indent (done through MCP `move_line_item`, not by hand). 64 KB round-trips (largest tried). Records have no `setMetaProperty`: record meta is unsupported. Copy and paste, a second device and the sync delay were not run | Read meta only from a fresh line. Record roles and lease use the reserved first line of the record. `LEASE_CONFIRM_MS` stays 2 000 until the delay is measured |
| Q3 | partial | GUIDs stayed the same after a move and an indent (through MCP). Delete and undo were not run | Gate stays open for deletion until the undo is run |
| Q4 | pass (meta); status not set | `createLineItem` with `properties {key: value}` set the meta, readable on a fresh line, right after the call. The `{__mp:{...}}` form also worked. A task made that way had status `none` | Create the line with meta in the call; set task status with `setTaskStatus` afterwards |
| Q13 | partial | Command, status bar item (icon `refresh` accepted without error), custom panel type, creating a panel and opening a record in it all worked. `saveConfiguration` reloaded the plugin and it restarted cleanly. The SDK has no prompt dialog. Whether the `refresh` icon looks right was not checked by eye | Take address, token and collection from the `custom` fields (the fallback of `diagnostics/plugin.json`); icon unverified |
| Q14 | pass (behavior recorded) | `delete()` on a parent with children returned `false` and removed nothing; the children survived. Hashtag text kept whole: `plain`, `a-b`, `a/b`, `1abc`, `été`. Not kept whole: a space, `.`, `_`, `:`, `,`, `!` | Delete or move children first (already planned). Label to hashtag: a label is synced only when its title holds letters, digits, `-` and `/`; any other label stays on the task in Vikunja and is not synced (decided 2026-12-12). Combining marks count as letters; a Thymer hashtag that is no label stays on its line and is not sent |
| Q15 | pass on this device | One `getLineItems` call on a record with 1,000 lines took 2–3 ms warm and 3.5 ms cold after a restart; meta reading and normalising were not timed (Linux desktop app, Thymer 1.0.20, Electron 43.4.1). `localStorage` persisted across the restart. `navigator.locks` exists and ran. The slowest supported device was not tested | Per-run scan and locks as designed |

Request budget note: about 550 requests in a few minutes, with 120-task
fixtures and a 60-task bulk update, exhausted the author's PostgreSQL
connection slots and took Vikunja down. Later runs used about 250 requests at
3 per second and caused no trouble. The author also saw the Vikunja web
interface freeze for several seconds after saving a description. Cause not
investigated.

## Risks and Mitigations

| Risk | Mitigation | Kept guarantee | Goal |
| --- | --- | --- | --- |
| CORS block | ["Test connection"](#vikunja-transport) prints origin and fixes | Clear error, no partial sync | G6 |
| Token read from shared configuration | [device storage](#stored-state) only | Hidden from configuration readers | G7 |
| Server address changed by a member | [token bound to its address](#stored-state) | Never sent unconfirmed | G7 |
| Token sent in clear text | [HTTPS or loopback only](#vikunja-transport) | No plain-HTTP token on a network | G7 |
| Partial listing | [any failed read ends the run](#one-sync-run) | No decision on partial data | G2, G3 |
| Partial write | [the base follows what landed](#early-exits) | Finished tasks stay correct | G2 |
| Interrupted create | [write order and adoption](#identity-the-link) | No duplicate, no erased description | G2, G4 |
| Duplicate create | [lease, create retried only on rate limit, repair](#identity-the-link) | No lasting duplicate | G2 |
| Copy and paste | [marker-named line wins](#identity-the-link) | The original keeps its link | G2 |
| Stale write | [expected values and re-read](#one-sync-run); Q11 | Overwrite only in the stated window | G4 |
| Flagged task coming back | [parking strips the link](#task-states) | No writes to parked tasks | G3 |
| Subtasks deleted with a parent | [children moved up first](#deletion) | No unrecorded deletion | G3 |
| Mass deletion | [breaker before the lease](#one-sync-run) | No mass deletion unconfirmed | G3 |
| Stale conflict pick | [pick checked against logged values](#conflicts) | No intervening edit erased | G4 |
| Clock skew | [server watermark; lease cap; per-device cadence](#concurrency) | At most one extra run (the orphan grace also uses the device clock, see below) | G8 |
| Line not yet synced to a device, or its clock ahead | [10-minute orphan grace](#task-states) | A young task is left alone; a line later than the grace counts as deleted | G3 |
| Page shift | [keyset paging](#full-and-incremental-runs); lookup before deletion | No change skipped, no false deletion | G1, G3 |
| Date shown on wrong day | [12:00 UTC encoding](#the-neutral-task) (Q12) | Correct day from UTC−12 to UTC+11 | G5 |
| Large pairs (1,000+ tasks) | [incremental Vikunja reads; local Thymer reads](#full-and-incremental-runs) | Requests follow changes | G10 |

## Alternatives Considered

Decision numbers point to the brief's decision list; "brief alternatives" means
its Alternatives Weighed section; review decisions are listed in the header.

### A. Transport: CalDAV instead of the REST API

*   **Pros**: A standard protocol; works with other CalDAV servers.
*   **Cons**: Vikunja calls it "early alpha", supports fewer properties, sends
    some only from server to client *(verified: vikunja.io/help/caldav)*, and
    needs XML handling in the plugin.
*   **Reason for Rejection**: Rejected by author (brief alternatives,
    "whatever works best"): fewer properties and XML parsing, for no field
    CalDAV would add.

### B. Link marker: a plugin-made link ID instead of the Thymer line GUID

*   **Pros**: The ID exists before either side is written.
*   **Cons**: A third identifier, a pending state on both sides, two writes to
    the originating side instead of one; it does not remove the need for a
    line and its marker to appear together.
*   **Reason for Rejection**: Rejected by author (D1, round 1 report): a third
    ID and a pending state on both sides, for a crash window that the
    meta in the creating call (Q4) already closes.

### C. Link storage: a table on the device

*   **Pros**: No dependence on meta properties or markers.
*   **Cons**: Each device has its own table; a second device or a reinstall
    creates every task again.
*   **Reason for Rejection**: Rejected in review: breaks G2 by design.

### D. Conflicts: last writer wins by time

*   **Pros**: No conflict log, no user action, the least code.
*   **Cons**: The losing edit is gone; device clocks differ.
*   **Reason for Rejection**: Rejected by author (decision 5): breaks G4.

### E. Triggers: sync after each edit

*   **Pros**: Edits reach Vikunja within seconds.
*   **Cons**: The plugin's own writes trigger new syncs; more requests; edit
    events miss edits from other devices.
*   **Reason for Rejection**: Rejected by author (decision 20); D2 also drops
    edit tracking, because a local scan is free and complete.

### F. Change detection: full Vikunja listing on every run

*   **Pros**: One code path; deletions noticed on every run.
*   **Cons**: With the default page size of 50 *(verified: Vikunja config
    docs)*, a 1,000-task pair costs 20 requests every 5 minutes, about 5,760 a
    day, when nothing changed.
*   **Reason for Rejection**: Rejected by author (D2). One-page pairs still get
    a full listing on every run, at no extra cost.

### G. One-way first release

*   **Pros**: No merge and no conflicts; risk added one direction at a time.
*   **Cons**: The two-way use case waits a release; the merge is needed anyway.
*   **Reason for Rejection**: Rejected by author (decision 2): the merge cost
    is paid either way, and the author needs both directions now.

### H. Fields added one per release

*   **Pros**: Each release adds one conflict surface and its tests.
*   **Cons**: The author waits for fields needed now; each release repeats the
    live verification.
*   **Reason for Rejection**: Rejected by author (decision 14): each field
    already waits for its open question, which limits the same risk.

### I. One collection plugin per paired collection

*   **Pros**: Each plugin sees only its own collection.
*   **Cons**: One install per collection; no single place for the token, the
    timers or the commands.
*   **Reason for Rejection**: Rejected by author (decision 30): one global
    plugin can read and write any collection *(verified: SDK
    navigate-to-journal example)*.

### J. API token in the shared plugin configuration

*   **Pros**: Entered once for all devices.
*   **Cons**: Every workspace member can read it *(verified: Thymer docs)*.
*   **Reason for Rejection**: Rejected by author (decision 11): one entry per
    device is a small price for keeping the token private.

### K. A relay or proxy shipped with the plugin

*   **Pros**: Works when the user cannot change CORS settings.
*   **Cons**: A server to run; a third-party relay would see the token. The
    alternative, Vikunja's CORS setting, needs access to the server's
    configuration or environment and a restart, so it does not help on a
    hosted instance the user does not run.
*   **Reason for Rejection**: Rejected by author (decision 3) as the default.
    For a server the user runs, `VIKUNJA_CORS_ORIGINS` covers the case
    *(verified: Vikunja config docs)*.

### L. Change detection: CalDAV `sync-token`

*   **Pros**: The server reports exactly what changed, deletions included.
*   **Cons**: Vikunja's CORS handling skips `/dav` *(verified: Vikunja
    `pkg/routes/routes.go`)*, so the plugin cannot call it on a default
    server.
*   **Reason for Rejection**: Rejected in review: not reachable.

### M. Marker storage: a label per task first

*   **Pros**: Labels survive any description editor.
*   **Cons**: 1,000 tasks add 1,000 labels to Vikunja's label list.
*   **Reason for Rejection**: Rejected in review 2: kept as the last of three
    marker forms (Q6).

### N. Merge base as hashes

*   **Pros**: Small meta values.
*   **Cons**: The browser's SHA-256 is asynchronous, which breaks the
    synchronous stale-write check; a hash cannot restore deleted content.
*   **Reason for Rejection**: Rejected by author (review 2): plain values need
    no digest at all and keep restores possible.

### O. Parallel paging and write pools

*   **Pros**: Shorter wall time for full runs only if the pacing went too.
    Request starts are 334 ms apart, so an hourly 1,000-task full run (20
    requests) takes at least about 6.3 s; at an assumed 100–200 ms per request
    *(unmeasured; the live run records it)*, parallel requests under the same
    pacing would save little.
*   **Cons**: The same number of requests; needs a page-count header exposed
    through CORS; competes with rate-limit backoff; more code.
*   **Reason for Rejection**: Rejected by author (review 2): an hourly full run
    of a 1,000-task pair is about 20 sequential requests.

### P. One synced state record for all links

*   **Pros**: All links in one place; easy to audit.
*   **Cons**: A second copy of the truth that can drift from the tasks; one
    record written by every run on every device.
*   **Reason for Rejection**: Rejected in review 3: links on the tasks travel
    with them through moves and copies.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Paths are relative to the repository root. The layout follows the Thymer SDK
starter: `dev.js` bundles `./plugin.js` with esbuild into `./dist/plugin.js`
*(verified: SDK `dev.js`, `package.json`)*. The
[Milestone 0 diagnostics](#milestone-0-diagnostics) settled the rows of the
assumptions register.

### Assumptions register

| Assumption | Question | Contract it affects | If it passes | If it fails | Result (2026-12-12) |
| --- | --- | --- | --- | --- | --- |
| Plugins reach Vikunja with `fetch` | Q1 | the whole plugin on that platform | supported | platform listed as unsupported | web and desktop: pass; iOS and Android: untested (see [the results](#milestone-0-diagnostics), Q1) |
| Line meta persists and syncs | Q2 | link, base | as designed | stop the build | persists: pass (app restart, move, indent); syncs to a second device: untested |
| Records take meta | Q2 | roles, lease | record meta | reserved first line in the record | fail: no `setMetaProperty` on records; reserved first line applies |
| GUIDs survive move and undo | Q3 | link, deletion | as designed | stop the build | move and indent: pass; undo: untested |
| Meta set in the creating call | Q4 | Thymer create | as designed | none needed | pass (`properties {key}`); task status not set by the call |
| Updates reset omitted fields | Q5 | Vikunja update | full-task update | full-task update (harmless) | confirmed: priority, description, due_date reset; send the full task |
| Hidden comment survives the editor | Q6 | marker | comment | last-line token, then label | fail; last-line token survived |
| Listing endpoint, paging, `updated` filter, composite tie filter, `GET` lookups | Q7 | the [Vikunja endpoints](#vikunja-transport), keyset paging | as recorded | full listings; ties read in full | pass on `/tasks?filter`; tie filter checked on 4 ties only; the plugin uses it and falls back on a 400 |
| HTML subset of the editor | Q8 | description conversion | smallest converter that passes the fixtures | narrow the description rule | pass: Vikunja keeps the sample HTML; editor and converter not run by the probe (the unit tests gate the converter) |
| Every synced change raises `updated` | Q10 | incremental runs | as designed | that field waits for full runs | pass |
| Conditional update | Q11 | stale-write window | conditional update | window as stated | fail: outdated `updated` accepted; keep the window as stated |
| 12:00 UTC shows the right day | Q12 | date encoding | as designed | choose another hour | pass (day 15) |
| UI calls, prompt, icon, config save | Q13 | `plugin.js`, `diagnostics/plugin.js` | as designed | adjust `plugin.js` | partial: all work except prompt (none); icon unverified by eye |
| `delete()` cascade, hashtag characters | Q14 | deletion, labels | as designed | children moved up (already planned) | delete refused with children; hashtag set recorded |
| Scan under 50 ms, storage, Web Locks | Q15 | per-run scan, locks | as designed | change tracking from edit events; in-window flag | pass on the desktop app (one `getLineItems` call, 1,000 lines, 3.5 ms cold; the rest of the scan not timed); slowest device untested |

The safety tests for G2, G3 and G4 depend on no row: they run against the
fakes.

### Settings schema (shared plugin configuration, `custom`)

```text
custom = {
  baseUrl:         string        // https://, or http:// to loopback only;
                                 // normalized: new URL(), no trailing slash
  intervalMinutes: number        // incremental timer, default 5, 1–60
  fullMinutes:     number        // full run, default 60, 15–1440
  pairs: [ {
    id:             string       // random, made when the pair is added
    collectionGuid: string
    projectId:      number
    deleteMode:     "flag" | "delete"             // default "flag"
    prefer:         "none" | "thymer" | "vikunja" // default "none"
    active:         boolean                       // default false
  } ]
}
```

Validation uses the ranges above. Constants, in `src/engine.js` unless the name
says otherwise:

| Name | Value | Unit | Used by |
| --- | --- | --- | --- |
| `BREAKER` | `max(3, ceil(0.10 × links))` | tasks | step 5 |
| `TOMBSTONE_KEEP` | 500 | entries per pair | full-run cleanup |
| `HISTORY_KEEP` | 500 | entries per pair | full-run cleanup |
| `TRIM_CHUNK` | 50 | entries per `dropLog` call | full-run cleanup |
| `LEASE_MS` | 120 000 | ms | lease expiry |
| `LEASE_RENEW_MS` | 30 000 | ms | lease renewal |
| `LEASE_CONFIRM_MS` | the meta sync delay Q2 measures; 2 000 until then | ms | wait before re-reading a claim |
| `LEASE_FUTURE_CAP_MS` | 240 000 | ms | skew bound |
| `ORPHAN_GRACE_MS` | 600 000 | ms | age before an unknown line's task counts as deleted |
| `MIN_GAP_MS` (`src/vikunja.js`) | 334 | ms | pause between request starts |
| `PAGE` (`src/vikunja.js`) | 50 | tasks | page size of task listings |
| `TIMEOUT_MS` | 20 000 | ms | every request |
| `RETRY_MAX_MS` | 1 000, 4 000, 16 000 | ms | backoff ceilings |
| `RETRY_AFTER_CAP_MS` | 60 000 | ms | `Retry-After` |
| `META_VERSION` | 2 | — | meta validation |
| `TESTED_VERSION` | v2.8.0 (`/api/v1/info` on the author's server, 2026-12-12) | Vikunja version | version warning |

### Storage keys

| Key | Store | Value |
| --- | --- | --- |
| `davdittrich.vikunja-sync.auth` | `localStorage` | `{ baseUrl, token }` |
| `davdittrich.vikunja-sync.instance` | `localStorage` | random ID, made once per device |
| `davdittrich.vikunja-sync.lastFull.<pairId>` | `localStorage` | epoch ms |
| `davdittrich.vikunja-sync.diag` | `localStorage` | diagnostics temporary IDs |
| `davdittrich.vikunja-sync` | line meta | `Meta` JSON |
| `davdittrich.vikunja-sync.role` | meta of the reserved first line of the record (Q2: records take no meta) | `{ role, projectId, collectionGuid, rebuild? }`, role one of `target`, `conflicts`, `tombstones`; `rebuild` only on a target |
| `davdittrich.vikunja-sync.lease` | meta of the reserved first line of the target record | `{ instance, until }` |
| `davdittrich.vikunja-sync.entry` | log line meta | `{ kind, entry }` JSON; `entry` is a `ConflictEntry` (also for history) or a `TombstoneEntry` |
| `davdittrich.vikunja-sync.choice` | meta of a conflict choice line | `"local"` or `"remote"` |
| `davdittrich.vikunja-sync.pick` | meta of a log entry line | `"local"` or `"remote"` (conflict), `true` (tombstone) |

Records take no meta (Q2), so a reserved first line in the record carries this
JSON as line meta. The key `davdittrich.vikunja-sync.server` on the reserved
first line of the target record holds the server address the links belong to.

### Port interfaces (JSDoc in `src/engine.js`)

JSDoc typedefs in `src/engine.js` define the port interfaces: `TaskStore`,
`TaskRemote`, `Deps` and the types they use. `src/vikunja.js` defines
`VikunjaRemote`. The typedefs lack the rules below.

*   `locate` answers `"in-scope"` for a task line in the pair and `"gone"` for
    no line, or a line that is no task any more.
*   `removeFile` answers `"stale"` also for a line that has lines below it.
*   `setMeta` and the log of a conflict also mirror a main task's fields.
*   A log entry's `picked` is `"local"`, `"remote"`, `"both"` or `null` for a
    conflict, and a boolean for a tombstone.

Every port method is `async`: it returns a `Promise`, resolves with the value
shown (including `"stale"`), and rejects only with a `StoreError` or a
`RemoteError`. `test/contract.js` runs the same cases against each fake and
its adapter, so both report failures the same way.

Picked log entries are planned in step 4 and executed only in step 6 of an
`apply` run. `engine.sync` catches `StoreError` and `RemoteError` and returns
`halted: "error"` with them in `errors`.

