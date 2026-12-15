// @ts-check
// Shared port contract cases (design file 24). Each function registers
// node:test cases against one implementation of a port: the fakes here, the
// adapters in files 9 and 10 later. Results are async, rejections are typed,
// and "stale" is a value, never a rejection.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FORGOTTEN, isTyped } from "../src/engine.js";
import { task } from "./fakes.js";

/**
 * @typedef {import("../src/engine.js").Pair} Pair
 * @typedef {import("../src/engine.js").TaskStore} TaskStore
 * @typedef {import("../src/engine.js").TaskRemote} TaskRemote
 * @typedef {import("../src/engine.js").Task} Task
 */

/** Never run: `npm run check` fails here once a safety argument is optional again (thymer-todo-567a).
 * @param {TaskStore} store @param {TaskRemote} remote @param {Pair} pair */
export function safetyArgumentsAreRequired(store, remote, pair) {
  // @ts-expect-error safety argument required
  store.park("g", "deleted");
  // @ts-expect-error safety argument required
  store.remove("g", pair);
  // @ts-expect-error safety argument required
  remote.update(1, {}, task(), null);
  // @ts-expect-error safety argument required
  remote.park(1, "deleted");
  // @ts-expect-error safety argument required
  remote.remove(1, 1);
}

/**
 * @param {string} label
 * @param {(opts?: { noTarget?: boolean }) => Promise<{ store: TaskStore, pair: Pair, away(guid: string, where: "collection" | "log"): Promise<void> }>} make
 *   a fresh store whose pair has all three records (`noTarget`: the two log records only); `away` moves a line into a
 *   record of another collection or into the pair's tombstone record
 */
export function storeContract(label, make) {
  describe(`Contract TaskStore: ${label}`, () => {
    it("every method returns a promise", async () => {
      const { store, pair } = await make();
      for (const p of [store.list(pair), store.locate(pair, "x"), store.lease(pair), store.roles(pair), store.readLog(pair, "conflict")]) {
        assert.ok(p instanceof Promise);
        await p;
      }
    });

    it("create sets the meta in the call; list reads it back", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A", labels: ["x"], description: "d" });
      const guid = await store.create(pair, t, { v: 1, vikunjaId: 7, base: t }, null);
      const [l] = (await store.list(pair)).filter((x) => x.guid === guid);
      assert.ok(l);
      assert.equal(l.meta?.vikunjaId, 7);
      assert.equal(l.task.title, "A");
      assert.deepEqual(l.task.labels, ["x"]);
      assert.equal(await store.locate(pair, guid), "in-scope");
    });

    it("create with null meta makes an unlinked line (bj6.141 restore path)", async () => {
      const { store, pair } = await make();
      const guid = await store.create(pair, task({ title: "U" }), null, null);
      const [l] = (await store.list(pair)).filter((x) => x.guid === guid);
      assert.ok(l);
      assert.equal(l.meta, null);
    });

    it("update returns done, and stale as a value for a wrong expectation or a missing line", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A" });
      const guid = await store.create(pair, t, { v: 1, vikunjaId: 1, base: t }, null);
      assert.equal(await store.update(guid, { title: "B" }, t, undefined, pair), "done");
      assert.equal(await store.update(guid, { title: "C" }, t, undefined, pair), "stale");
      assert.equal(await store.update("missing", { title: "C" }, t, undefined, pair), "stale");
      const l = (await store.list(pair)).find((x) => x.guid === guid);
      assert.equal(l?.task.title, "B");
    });

    it("park removes the link, null un-parks, setMeta writes and clears", async () => {
      const { store, pair } = await make();
      const t = task();
      const guid = await store.create(pair, t, { v: 1, vikunjaId: 1, base: t }, null);
      await store.park(guid, "deleted", pair);
      let l = (await store.list(pair)).find((x) => x.guid === guid);
      assert.deepEqual(l?.reserved, ["deleted"]);
      assert.equal(l?.meta, null);
      await store.park(guid, null, pair);
      await store.setMeta(guid, { v: 1, vikunjaId: 2, base: t });
      l = (await store.list(pair)).find((x) => x.guid === guid);
      assert.deepEqual(l?.reserved, []);
      assert.equal(l?.meta?.vikunjaId, 2);
      await store.setMeta(guid, null);
      l = (await store.list(pair)).find((x) => x.guid === guid);
      assert.equal(l?.meta, null);
    });

    it("thymer-todo-jb2: park keeps a priority the line has only through its link", async () => {
      const { store, pair } = await make();
      const guid = await store.create(pair, task(), { v: 1, vikunjaId: 1, base: task({ priority: 3 }) }, null);
      await store.park(guid, "deleted", pair);
      assert.equal((await store.list(pair)).find((x) => x.guid === guid)?.task.priority, 3);
    });

    it("remove moves child lines up and deletes the line", async () => {
      const { store, pair } = await make();
      const t = task();
      const parent = await store.create(pair, t, { v: 1, vikunjaId: 1, base: t }, null);
      const child = await store.create(pair, t, { v: 1, vikunjaId: 2, base: t }, parent);
      assert.equal((await store.list(pair)).find((x) => x.guid === child)?.parentGuid, parent);
      assert.equal(await store.remove(parent, pair, t), "done");
      const rest = await store.list(pair);
      assert.equal(rest.find((x) => x.guid === parent), undefined);
      assert.equal(rest.find((x) => x.guid === child)?.parentGuid, null);
      assert.equal(await store.locate(pair, parent), "gone");
    });

    it("n19: remove with the listed line as expect deletes it; a line edited since is stale and stays", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A", description: "n" });
      const a = await store.create(pair, t, { v: 1, vikunjaId: 1, base: t }, null);
      const b = await store.create(pair, t, { v: 1, vikunjaId: 2, base: t }, null);
      const listed = /** @param {string} g */ async (g) => /** @type {Task} */ ((await store.list(pair)).find((x) => x.guid === g)?.task);
      const lb = await listed(b);
      assert.equal(await store.update(b, { title: "B" }, lb, undefined, pair), "done");
      assert.equal(await store.remove(b, pair, lb), "stale");
      assert.equal(await store.locate(pair, b), "in-scope");
      assert.equal(await store.remove(a, pair, await listed(a)), "done");
      assert.equal(await store.locate(pair, a), "gone");
    });

    it("6oa: read answers what roles and list answer", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A" });
      await store.create(pair, t, { v: 1, vikunjaId: 1, base: t }, null);
      assert.deepEqual(await store.read(pair), { roles: await store.roles(pair), lines: await store.list(pair) });
    });

    it("lease and log round trips", async () => {
      const { store, pair } = await make();
      assert.equal(await store.lease(pair), null);
      await store.setLease(pair, { instance: "A", until: 5 });
      assert.deepEqual(await store.lease(pair), { instance: "A", until: 5, server: null });
      await store.setLease(pair, null);
      assert.equal(await store.lease(pair), null);
      const entry = { guid: "g", vikunjaId: 1, field: /** @type {const} */ ("title"), local: "a", remote: "b" };
      const id = await store.log(pair, "conflict", entry);
      const rows = await store.readLog(pair, "conflict");
      assert.deepEqual(rows.map((r) => r.id), [id]);
      assert.deepEqual(rows[0]?.entry, entry);
      await store.dropLog(pair, "conflict", [id]);
      assert.deepEqual(await store.readLog(pair, "conflict"), []);
    });

    it("bj6.196: setServer and server round trip", async () => {
      const { store, pair } = await make();
      assert.equal(await store.server(pair), null);
      await store.setServer(pair, "https://v.example/api/v1");
      assert.equal(await store.server(pair), "https://v.example/api/v1");
      // bj6.260, bj6.247: the roles scan and the lease read return it from the same claim line, with no read of their own
      assert.equal((await store.roles(pair)).server, "https://v.example/api/v1");
      await store.setLease(pair, { instance: "A", until: 5 });
      assert.equal((await store.lease(pair))?.server, "https://v.example/api/v1");
      await store.setServer(pair, null);
      assert.equal((await store.roles(pair)).server, null);
      assert.equal(await store.server(pair), null);
    });

    it("bj6.196: forgetLinks clears every line's sync meta but a restore mark (bj6.250), gives tombstones id 0, drops conflicts, keeps history, stores FORGOTTEN last (bj6.267)", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A" });
      const linked = await store.create(pair, t, { v: 1, vikunjaId: 4, base: t }, null);
      const marked = await store.create(pair, task({ title: "R" }), { v: 1, restores: "x" }, null);
      const tomb = { guid: "g", vikunjaId: 9, side: /** @type {const} */ ("thymer"), recordGuid: null, at: 1, reason: /** @type {const} */ ("deleted"), survivor: t, base: null, mode: /** @type {const} */ ("flag") };
      const stone = await store.log(pair, "tombstone", tomb);
      const entry = { guid: linked, vikunjaId: 4, field: /** @type {const} */ ("title"), local: "a", remote: "b" };
      await store.log(pair, "conflict", entry);
      const hist = await store.log(pair, "history", entry);
      await store.setServer(pair, "https://old.example");
      await store.forgetLinks(pair);
      const rows = (await store.list(pair)).filter((l) => l.guid === linked || l.guid === marked);
      assert.deepEqual(rows.map((l) => [l.meta, l.restores]), [[null, undefined], [null, "x"]]);
      assert.deepEqual((await store.readLog(pair, "tombstone")).map((r) => [r.id, r.entry.vikunjaId, r.entry.survivor.title]), [[stone, 0, "A"]]);
      assert.deepEqual(await store.readLog(pair, "conflict"), []);
      assert.deepEqual((await store.readLog(pair, "history")).map((r) => r.id), [hist]);
      assert.equal(await store.server(pair), FORGOTTEN);
    });

    it("bj6.306, bj6.280: writes outside the pair's scope are stale or rejected", async () => {
      const { store, pair, away } = await make();
      const t = task({ title: "A" });
      for (const where of /** @type {const} */ (["collection", "log"])) {
        const guid = await store.create(pair, t, { v: 1, vikunjaId: 1, base: t }, null);
        const home = await store.create(pair, t, { v: 1, vikunjaId: 2, base: t }, null);
        await away(guid, where);
        assert.equal(await store.update(guid, { title: "B" }, t, undefined, pair), "stale", where);
        assert.equal(await store.update(home, { title: "B" }, t, guid, pair), "stale", `${where}: a new parent out of scope`);
        assert.equal(await store.park(guid, "deleted", pair), "stale", where);
        assert.equal(await store.remove(guid, pair, t), "stale", where);
        await assert.rejects(store.create(pair, t, null, guid), (/** @type {unknown} */ e) => isTyped(e) && /** @type {any} */ (e).class === "store", where);
        assert.equal(await store.locate(pair, guid), "elsewhere", where);
        assert.equal((await store.list(pair)).find((x) => x.guid === home)?.task.title, "A", `${where}: the line in scope is unchanged`);
      }
    });

    it("bj6.306: ensureRecords activate makes one state record and sets rebuild; a second call adds none", async () => {
      const { store, pair } = await make({ noTarget: true });
      assert.deepEqual((await store.roles(pair)).target, []);
      const roles = await store.ensureRecords(pair, { activate: true });
      assert.deepEqual([roles.target.length, roles.rebuild], [1, true]);
      assert.deepEqual(await store.ensureRecords(pair, { activate: true }), roles);
    });

    it("a top-level task gets a record of its own; migrate keeps every task and is a no-op the second time", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A" });
      const a = await store.create(pair, t, { v: 1, vikunjaId: 1, base: t }, null);
      const b = await store.create(pair, t, { v: 1, vikunjaId: 2, base: t }, null);
      const sub = await store.create(pair, t, { v: 1, vikunjaId: 3, base: t }, a);
      const at = async () => new Map((await store.list(pair)).map((l) => [l.guid, l]));
      const before = await at();
      assert.notEqual(before.get(a)?.recordGuid, before.get(b)?.recordGuid);
      assert.equal(before.get(sub)?.recordGuid, before.get(a)?.recordGuid);
      await store.migrate(pair);
      await store.migrate(pair);
      assert.deepEqual(await at(), before);
    });

    it("pick marks a conflict with a side and a tombstone for restore; a gone entry is rejected", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A" });
      const tomb = { guid: "g", vikunjaId: 9, side: /** @type {const} */ ("thymer"), recordGuid: null, at: 1, reason: /** @type {const} */ ("deleted"), survivor: t, base: null, mode: /** @type {const} */ ("flag") };
      const stone = await store.log(pair, "tombstone", tomb);
      const id = await store.log(pair, "conflict", { guid: "g", vikunjaId: 9, field: "title", local: "a", remote: "b" });
      for (const side of /** @type {const} */ (["local", "remote"])) {
        await store.pick(pair, "conflict", id, side);
        assert.equal((await store.readLog(pair, "conflict"))[0]?.picked, side);
      }
      await store.pick(pair, "tombstone", stone);
      assert.equal((await store.readLog(pair, "tombstone"))[0]?.picked, true);
      await assert.rejects(store.pick(pair, "tombstone", "gone"), (/** @type {unknown} */ e) => isTyped(e) && /** @type {any} */ (e).class === "store");
    });

    it("attachments: add, read, stamp, remember and remove a file of a task", async () => {
      const { store, pair } = await make();
      const t = task({ title: "A" });
      const guid = await store.create(pair, t, { v: 2, vikunjaId: 1, base: t }, null);
      const data = new TextEncoder().encode("abc").buffer;
      assert.equal(await store.addFile(pair, guid, { id: 7, name: "f.txt", mime: "text/plain", data }), "done");
      const line = async () => (await store.list(pair)).find((x) => x.guid === guid);
      const [f] = (await line())?.files ?? [];
      assert.ok(f);
      assert.deepEqual([f.name, f.size, f.id], ["f.txt", 3, 7]);
      assert.deepEqual([await store.files(pair, guid), await store.files(pair, "missing")], [{ files: [f] }, null]); // thymer-todo-zr8
      const read = await store.readFile(f.guid);
      assert.deepEqual([new TextDecoder().decode(read?.data), read?.blob], ["abc", f.blob]);
      assert.equal(await store.stampFile(pair, f.guid, 8, "another file"), "stale"); // thymer-todo-ce9
      assert.equal(await store.stampFile(pair, f.guid, 8, /** @type {string} */ (f.blob)), "done");
      await store.setKnown(guid, { vid: 1, ids: [8] });
      assert.deepEqual((await line())?.known, { vid: 1, ids: [8] });
      assert.deepEqual((await store.files(pair, guid))?.known, { vid: 1, ids: [8] }); // thymer-todo-57b
      assert.equal(await store.removeFile(pair, f.guid, 7, guid), "stale");
      assert.equal(await store.removeFile(pair, f.guid, 8, "missing"), "stale"); // thymer-todo-7dl
      assert.equal(await store.removeFile(pair, f.guid, 8, guid), "done");
      assert.equal((await line())?.files, undefined);
    });

    it("rejects only with a typed StoreError", async () => {
      const { store } = await make();
      await assert.rejects(store.setMeta("missing", null), (/** @type {unknown} */ e) => isTyped(e) && /** @type {any} */ (e).class === "store");
    });
  });
}

/**
 * @param {string} label
 * @param {() => Promise<{ remote: TaskRemote, projectId: number }>} make
 */
export function remoteContract(label, make) {
  describe(`Contract TaskRemote: ${label}`, () => {
    it("G6: check reports exactly one outcome and the origin", async () => {
      const { remote } = await make();
      const c = await remote.check();
      assert.ok(["ok", "network", "auth", "rate", "server", "missing", "insecure"].includes(c.result));
      assert.equal(typeof c.origin, "string");
    });

    it("create, get and list agree; the marker travels with the task", async () => {
      const { remote, projectId } = await make();
      const t = task({ title: "A", labels: ["x"], due: "2026-03-01" });
      const id = await remote.create(projectId, t, "G1");
      const got = await remote.get(id);
      assert.equal(got.markerGuid, "G1");
      assert.equal(got.task.title, "A");
      assert.deepEqual(got.task.labels, ["x"]);
      assert.equal(got.task.due, "2026-03-01");
      const l = await remote.list(projectId, {});
      assert.deepEqual(l.tasks.map((x) => x.id), [id]);
      assert.equal(l.maxUpdated, got.updated);
      assert.equal(l.onePage, true);
    });

    it("update returns done, and stale as a value", async () => {
      const { remote, projectId } = await make();
      const t = task({ title: "A" });
      const id = await remote.create(projectId, t, null);
      assert.equal(await remote.update(id, { title: "B" }, t, "G2", projectId), "done");
      assert.equal(await remote.update(id, { title: "C" }, t, undefined, projectId), "stale");
      const got = await remote.get(id);
      assert.equal(got.task.title, "B");
      assert.equal(got.markerGuid, "G2");
      assert.equal(await remote.update(id, {}, got.task, null, projectId), "done");
      assert.equal((await remote.get(id)).markerGuid, null);
    });

    it("thymer-todo-jb2: an update that changes nothing leaves updated as it was", async () => {
      const { remote, projectId } = await make();
      const id = await remote.create(projectId, task({ title: "A" }), "G2");
      const before = await remote.get(id);
      assert.equal(await remote.update(id, { title: "A" }, before.task, "G2", projectId), "done");
      assert.equal((await remote.get(id)).updated, before.updated);
    });

    it("park removes the marker, null un-parks", async () => {
      const { remote, projectId } = await make();
      const id = await remote.create(projectId, task(), "G3");
      assert.equal(await remote.park(id, "deleted", projectId), "done");
      let got = await remote.get(id);
      assert.deepEqual(got.reserved, ["deleted"]);
      assert.equal(got.markerGuid, null);
      await remote.park(id, null, projectId);
      got = await remote.get(id);
      assert.deepEqual(got.reserved, []);
    });

    it("bj6.201, bj6.281: with the pair's project named, update and park of another project's task are stale and write nothing", async () => {
      const { remote, projectId } = await make();
      const t = task({ title: "A" });
      const away = await remote.create(projectId + 1, t, "G4");
      assert.equal(await remote.update(away, { title: "B" }, t, undefined, projectId), "stale");
      assert.equal(await remote.park(away, "deleted", projectId), "stale");
      assert.equal(await remote.remove(away, projectId, t), "stale"); // bj6.239
      const got = await remote.get(away);
      assert.deepEqual([got.task.title, got.reserved, got.markerGuid], ["A", [], "G4"]);
      const home = await remote.create(projectId, t, "G5");
      assert.equal(await remote.update(home, { title: "B" }, t, undefined, projectId), "done");
      assert.equal(await remote.park(home, "deleted", projectId), "done");
      assert.deepEqual((await remote.get(home)).reserved, ["deleted"]);
      assert.equal(await remote.remove(home, projectId, (await remote.get(home)).task), "done");
    });

    it("n19: remove with the listed task as expect deletes it; a task edited since is stale and stays", async () => {
      const { remote, projectId } = await make();
      const t = task({ title: "A", labels: ["x"], due: "2026-03-01" });
      const a = await remote.create(projectId, t, "G6");
      const b = await remote.create(projectId, t, "G7");
      const listed = (await remote.get(b)).task;
      assert.equal(await remote.update(b, { title: "B" }, listed, undefined, projectId), "done");
      assert.equal(await remote.remove(b, projectId, listed), "stale");
      assert.equal((await remote.get(b)).task.title, "B");
      assert.equal(await remote.remove(a, projectId, (await remote.get(a)).task), "done");
    });

    it("bj6.323: park of a task that is gone is done", async () => {
      const { remote, projectId } = await make();
      const id = await remote.create(projectId, task(), null);
      assert.equal(await remote.remove(id, projectId, (await remote.get(id)).task), "done");
      assert.equal(await remote.park(id, "deleted", projectId), "done");
    });

    it("attachments: a task row lists them; attach, download and detach", async () => {
      const { remote, projectId } = await make();
      const id = await remote.create(projectId, task(), null);
      const data = new TextEncoder().encode("abc").buffer;
      const file = /** @type {number} */ (await remote.attach(id, { name: "f.txt", mime: "text/plain", data }, projectId));
      assert.deepEqual((await remote.get(id)).attachments, [{ id: file, name: "f.txt", mime: "text/plain", size: 3 }]);
      assert.equal(new TextDecoder().decode(/** @type {ArrayBuffer} */ (await remote.download(id, file))), "abc");
      // another project's task is not the pair's (thymer-todo-x56, thymer-todo-7y1)
      assert.deepEqual([await remote.detach(id, file, projectId + 1), await remote.attach(id, { name: "g", mime: "", data }, projectId + 1), await remote.download(id, file, projectId + 1)], ["stale", "stale", "stale"]);
      assert.equal(new TextDecoder().decode(/** @type {ArrayBuffer} */ (await remote.download(id, file, projectId))), "abc");
      assert.equal(await remote.detach(id, file, projectId), "done");
      assert.deepEqual((await remote.get(id)).attachments, []);
    });

    it("remove, then get rejects missing", async () => {
      const { remote, projectId } = await make();
      const id = await remote.create(projectId, task(), null);
      await remote.remove(id, projectId, (await remote.get(id)).task);
      await assert.rejects(remote.get(id), (/** @type {unknown} */ e) => isTyped(e) && /** @type {any} */ (e).class === "missing");
    });

    it("bj6.256: with the pair's project named, remove of a task that is gone already is done (a retry after a lost answer, bj6.149)", async () => {
      const { remote, projectId } = await make();
      const id = await remote.create(projectId, task(), null);
      const listed = (await remote.get(id)).task;
      assert.equal(await remote.remove(id, projectId, listed), "done");
      assert.equal(await remote.remove(id, projectId, listed), "done");
    });
  });
}
