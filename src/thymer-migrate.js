// @ts-check
// The move of what an older build stored in the pair's collection into the current layout. No cache lives here:
// thymer.js owns every cache and hands in the ones a migration drops (moved out of thymer.js, thymer-todo-he73).

import { META_VERSION, groupBy } from "./engine.js";
import { ENTRY_KEY, FROM_KEY, META_KEY, MIGRATED_KEY, PICK_KEY, ROLES, ROLE_KEY, WAS_KEY, claimJson, claims, createLine, entryOf, inScope, isBlankLine, json, logRows, ok, parentOf, readLine, readMeta, startOnly, storeError, taskEntries, twins, undate } from "./thymer-line.js";
import { FIELDS_ADDED, LINELESS, NEWER_KEY, mainOf, markOf, readFields } from "./thymer-fields.js";

/**
 * @typedef {import("./engine.js").Pair} Pair
 * @typedef {import("./engine.js").Meta} Meta
 * @typedef {import("./thymer-line.js").Sdk} Sdk
 * @typedef {import("./thymer-line.js").Claim} Claim
 * @typedef {import("./thymer-line.js").Scanned} Scanned
 * @typedef {import("./thymer-line.js").Seg} Seg
 * @typedef {{ sdk: Sdk, tails: Map<string, unknown>, mains: Map<string, string>, logTails: Map<string, unknown>, members: Map<string, Set<string>>,
 *   collection: (pair: Pair) => Promise<PluginCollectionAPI>,
 *   dataCollection: (data: DataAPI, op: string) => Promise<PluginCollectionAPI>,
 *   scanPair: (pair: Pair) => Promise<Scanned[]>,
 *   inCollection: (pair: Pair, recGuid: string, fresh?: boolean) => Promise<boolean>,
 *   newRecord: (op: string, col: PluginCollectionAPI, name: string) => PluginRecord,
 *   isSpare: (rec: PluginRecord) => Promise<boolean>,
 *   trashIfEmpty: (rec: PluginRecord) => Promise<boolean>,
 *   dropEntries: (lines: PluginLineItem[], ids: string[], op: string) => Promise<void>,
 *   titleOf: (line: PluginLineItem) => string | null,
 *   addViews: (op: string, pair: Pair, upgrade?: boolean) => Promise<void>,
 *   mirror: (rec: PluginRecord) => Promise<void> }} Store
 */

/** The store's `migrate`. The caches, scans and writes it is given are the store's. @param {Store} store */
export function migrate({ sdk, tails, mains, logTails, members, collection, dataCollection, scanPair, inCollection, newRecord, isSpare, trashIfEmpty, dropEntries, titleOf, addViews, mirror }) {
  const data = sdk.data;
  /** A line that moves into a note of its own: a top-level task line with a title. @param {PluginLineItem} l */
  const movesOut = (l) => parentOf(l) === null && l.getTaskStatus() !== null && titleOf(l) !== null;
  /**
   * Move a line, its meta and the lines below it into a record of its own. A spare record of that name is used first:
   * a crash between an earlier create and its move left one (thymer-todo-tgp). A failed move leaves no new record.
   * @param {PluginLineItem} line @param {PluginCollectionAPI} col @param {string} name
   */
  async function moveOut(line, col, name) {
    /** @type {PluginRecord | undefined} */ let spare;
    for (const r of await col.getAllRecords()) {
      if (r.getName() !== name || !(await isSpare(r))) continue;
      spare = r;
      break;
    }
    const rec = spare ?? newRecord("migrate", col, name);
    try {
      ok("migrate", [await line.move(rec, null)]);
    } catch (e) {
      if (!spare) await trashIfEmpty(rec); // a line that did arrive stays
      throw e;
    }
  }
  /**
   * Write a log line and the lines below it again as text lines, after it (thymer-todo-33l: a line's type cannot be
   * changed). `flip` runs when the copy is whole; the old lines are the caller's to delete, after it (thymer-todo-65i).
   * @param {PluginRecord} rec @param {Map<string | null, PluginLineItem[]>} kids @param {PluginLineItem} line
   * @param {PluginLineItem | null} parent @param {PluginLineItem | null} after @param {PluginLineItemProps | null} props
   * @param {(copy: PluginLineItem) => Promise<void>} [flip] @returns {Promise<PluginLineItem>}
   */
  async function asText(rec, kids, line, parent, after, props, flip) {
    const made = await createLine(rec, parent, after, "text", /** @type {Seg[]} */ (line.segments), props);
    ok("migrate", [made]);
    const copy = /** @type {PluginLineItem} */ (made);
    /** @type {PluginLineItem | null} */ let prev = null;
    for (const k of kids.get(line.guid) ?? []) prev = await asText(rec, kids, k, copy, prev, k.props);
    await flip?.(copy);
    return copy;
  }
  /** The task lines whose 0.1.0 start is still to move: it stands as the line's date, or a move stopped. @param {Scanned[]} all */
  const oldStarts = (all) => all.filter(inScope).flatMap((s) => s.lines).filter((l) => {
    const m = readMeta(l.props?.[META_KEY]);
    if (m?.v !== 1 || !startOnly(m) || l.getTaskStatus() === null) return false;
    const { start, due } = readLine(sdk, l, []).task;
    return due === null ? m.moving !== undefined : start === null && due === m.base.start;
  });
  /** The records of the pair's collection whose main task has no stamp for the fields it sits in. @param {Scanned[]} all */
  const unfilled = (all) => all.filter(inScope).filter((s) => {
    const line = mainOf(s.lines);
    if (!line) return false;
    const mark = markOf(line, s.rec);
    // only the fields a line states: the others come with the link, at its next sync
    return Object.keys(readFields(s.rec, sdk.DateTime)).some((k) => !mark || (!LINELESS.has(k) && !(k in mark)));
  });

  /**
   * What an older build left in the pair's collection. Each top-level task line of the old target record moves into a
   * record of its own; the claim line, with lease and server, into a record of the data collection; the log records
   * move there whole. One move per claim, so there are never zero or two of them.
   * @param {Pair} pair @param {() => Promise<void>} [hold] @param {() => number} [now]
   */
  return async (pair, hold = async () => {}, now = Date.now) => {
    tails.clear();
    mains.clear();
    logTails.clear();
    const col = await collection(pair);
    let all = await scanPair(pair);
    // A claim line names the record it left until that one is dealt with, so a crash between the two is repaired.
    const left = (/** @type {Scanned[]} */ from) => claims(from, pair, "target").map((s) => /** @type {Claim} */ (s.claim).line).filter((l) => l.props?.[FROM_KEY] !== undefined);
    // An older build's records may sit in the data collection already, their lines still tasks.
    const logRecords = (/** @type {Scanned[]} */ from) => [...claims(from, pair, "conflicts"), ...claims(from, pair, "tombstones")];
    // 0.2.0 moved the claim out and left the task lines in the old target record on a collection with none of the fields
    // (thymer-todo-jx4g). Such a record is told by the stamp that only `migrate` writes on the claim in the data collection;
    // a record that Activate pair adopted in 0.1.0 is not.
    const stuck = (/** @type {Scanned[]} */ from) => {
      const stamped = claims(from, pair, "target").find((s) => !s.inPair && s.claim?.line.props?.[MIGRATED_KEY] !== undefined);
      const notes = stamped ? from.filter((s) => {
        if (!s.inPair || s.claim || !s.rec.getName().startsWith("Vikunja: ")) return false;
        const moving = s.lines.filter(movesOut);
        return moving.length > 0 && moving.every((l) => typeof readMeta(l.props?.[META_KEY])?.vikunjaId === "number")
          && !s.lines.some((l) => parentOf(l) === null && l.type === "text" && !isBlankLine(l))
          // a task's own note named like one: its line would move into a new note at every load
          && !(moving.length === 1 && titleOf(moving[0]) === s.rec.getName());
      }) : [];
      return { stamped, notes };
    };
    // At load the fields and views go only into a collection that has none of the fields: a view or field the user
    // deleted stays deleted, and Activate pair adds it again (thymer-todo-au1).
    const conf = /** @type {any} */ (col.getConfiguration());
    const bare = !(conf.fields ?? []).some((/** @type {any} */ f) => FIELDS_ADDED.some((x) => x.id === f.id));
    // A collection with the older fields gets the newer ones, once.
    const older = !bare && conf.custom?.[NEWER_KEY] !== 2;
    // Nothing an older build left and every field filled: no hold, so a load writes no lease.
    if (!bare && !older && !unfilled(all).length && !oldStarts(all).length && !left(all).length && !ROLES.some((role) => claims(all, pair, role).some((s) => s.inPair)) && !logRecords(all).some((s) => taskEntries(s.lines).length || twins(s.lines).length) && !stuck(all).notes.length) return;
    await hold();
    all = await scanPair(pair); // another device may have moved it while the hold was taken
    /** @param {PluginLineItem} line the claim line @param {PluginRecord | null} rec the record it left */
    const leave = async (line, rec) => {
      if (rec) await trashIfEmpty(rec); // the user's own lines keep it
      ok("migrate", [await line.setMetaProperty(FROM_KEY, null)]);
    };
    for (const line of left(all)) {
      const from = json(line.props?.[FROM_KEY]);
      await leave(line, typeof from === "string" && (await inCollection(pair, from, true)) ? data.getRecord(from) : null);
    }
    /** A restore mark names its tombstone by the line's guid. @param {string} from @param {string} to */
    const repoint = async (from, to) => {
      for (const l of all.filter(inScope).flatMap((x) => x.lines)) {
        const mark = json(l.props?.[META_KEY]);
        if (mark?.restores === from) ok("migrate", [await l.setMetaProperty(META_KEY, JSON.stringify({ ...mark, restores: to }))]);
      }
    };
    for (const s of logRecords(all)) {
      const kids = groupBy(s.lines, (l) => l.parent_guid);
      const gone = new Set();
      for (const [old, copy] of twins(s.lines)) {
        await hold();
        await repoint(old.guid, copy.guid);
        await dropEntries(s.lines, [old.guid], "migrate");
        gone.add(old.guid);
      }
      for (const old of taskEntries(s.lines).filter((l) => !gone.has(l.guid))) {
        const e = entryOf(old);
        // the old line's tick is its pick
        const picked = logRows(s.lines, e.kind).find((r) => r.id === old.guid)?.picked;
        const { [ENTRY_KEY]: entry, ...props } = old.props ?? {};
        if (picked === true || picked === "local" || picked === "remote") props[PICK_KEY] = JSON.stringify(picked);
        props[WAS_KEY] = JSON.stringify(old.guid);
        await hold();
        // A copy a crash left before it took the entry may lack lines: it goes, and the old lines are written again.
        await dropEntries(s.lines, s.lines.filter((l) => !entryOf(l) && json(l.props?.[WAS_KEY]) === old.guid).map((l) => l.guid), "migrate");
        // The old line gives up the entry last: until then a crash leaves both, and `twins` tells them apart. Its lines
        // go after that, so no crash leaves an entry without them (thymer-todo-65i).
        await asText(s.rec, kids, old, null, old, props, async (copy) => {
          ok("migrate", [await copy.setMetaProperty(ENTRY_KEY, /** @type {string} */ (entry))]);
          await repoint(old.guid, copy.guid);
          ok("migrate", [await old.setMetaProperty(ENTRY_KEY, null)]);
        });
        await dropEntries(s.lines, [old.guid], "migrate");
      }
    }
    for (const role of ROLES) {
      let todo = claims(all, pair, role);
      const [winner] = todo;
      // A moved line gets a new record GUID and with it a new rank, so one target claim stays, and the others give up
      // theirs first: a crash never leaves a loser to take over (thymer-todo-khb).
      todo = role === "target" && todo.some((x) => x.inPair) ? todo.reverse() : todo.filter((x) => x.inPair);
      for (const s of todo) {
        const claim = /** @type {Claim} */ (s.claim);
        if (role === "target" && s.inPair) {
          // What the user indented under the reserved line would leave for the data collection with it: up first.
          /** @type {PluginLineItem | null} */ let after = claim.line;
          for (const k of s.lines.filter((l) => l.parent_guid === claim.line.guid)) {
            await hold();
            after = await k.move(s.rec, after);
            ok("migrate", [after]);
          }
          // before the moves: a device that sees a line leave and not yet its note waits (thymer-todo-d9e)
          ok("migrate", [await /** @type {Claim} */ (winner.claim).line.setMetaProperty(MIGRATED_KEY, JSON.stringify(now()))]);
          for (const l of (await s.rec.getLineItems(false)).filter(movesOut)) {
            await hold();
            await moveOut(l, col, /** @type {string} */ (titleOf(l)));
          }
          // A line the moves missed keeps the claim here, so the next load moves it (thymer-todo-jx4g).
          if ((await data.getRecord(s.rec.guid)?.getLineItems(false))?.some(movesOut)) throw storeError("migrate", `a task line is still in "${s.rec.getName()}"`);
        }
        await hold();
        if (role === "target" && s !== winner) {
          ok("migrate", [await claim.line.setMetaProperty(ROLE_KEY, null)]);
          continue;
        }
        if (!s.inPair) continue;
        // On first use this saves the data collection's configuration; that collection is new, so no record read before is its.
        const home = await dataCollection(data, "migrate");
        // the claim names its collection before it leaves it
        ok("migrate", [await claim.line.setMetaProperty(ROLE_KEY, claimJson(role, pair, claim.rebuild))]);
        if (role === "target") {
          ok("migrate", [await claim.line.setMetaProperty(FROM_KEY, JSON.stringify(s.rec.guid))]);
          await moveOut(claim.line, home, "Vikunja sync: state");
          await leave(claim.line, s.rec);
        } else ok("migrate", [await s.rec.moveToCollection(home)]);
      }
    }
    const { stamped, notes } = stuck(all);
    // A new stamp first: until MIGRATE_SETTLE_MS after it, a device that sees a line leave does not read it as deleted.
    if (stamped && notes.length) ok("migrate", [await /** @type {Claim} */ (stamped.claim).line.setMetaProperty(MIGRATED_KEY, JSON.stringify(now()))]);
    for (const s of notes) {
      for (const l of s.lines.filter(movesOut)) {
        await hold();
        await moveOut(l, col, /** @type {string} */ (titleOf(l)));
      }
      await trashIfEmpty(s.rec);
    }
    // After the moves: once a collection saves its configuration, its records read before give no lines (thymer-todo-jx4g).
    // A crash before this runs leaves `bare` or `older` true, so the next load adds the views.
    if (bare || older) await addViews("migrate", pair, older);
    // A 0.1.0 start leaves the line, then the meta gets `v`. A line whose date is not that start, or that has none, was
    // edited since: it keeps `v: 1` and is read as before until a sync.
    for (const l of oldStarts(await scanPair(pair))) {
      await hold();
      const stored = json(l.props?.[META_KEY]);
      if (await undate(sdk, "migrate", l, /** @type {Meta} */ (readMeta(l.props?.[META_KEY])).base.start)) ok("migrate", [await l.setMetaProperty(META_KEY, JSON.stringify({ ...stored, moving: undefined, v: META_VERSION }))]);
    }
    // every main task without a stamp for its record gets its fields filled from the line
    for (const s of unfilled(await scanPair(pair))) {
      await hold();
      await mirror(s.rec);
    }
    members.clear();
  };
}
