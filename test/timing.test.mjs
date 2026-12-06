import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { project } from "../scripts/build.mjs";
import { createService, createServer } from "../helper/file-helper.mjs";

const storage = new Map();
const core = vm.runInNewContext(await fs.readFile(path.join(project, "src/timing.js"), "utf8") + "\nLyricTiming", {
  localStorage: { getItem: key => storage.get(key) || null },
});

test("LRC rounding, trailing timestamps, nudges and order validation", () => {
  assert.equal(core.format(499), "0:00.50");
  assert.equal(core.format(3000), "0:03.00");
  assert.equal(core.format(59995), "1:00.00");
  assert.equal(core.format(600000), "10:00.00");
  const d = { lines: ["First", "Repeat", "Repeat"], times: [null, null, null], selected: 0 };
  const next = core.change(d, 0, 499, true);
  assert.equal(next.selected, 1);
  assert.equal(next.times[0], 500);
  assert.equal(d.times[0], null);
  assert.equal(core.change(next, 0, -500).times[0], 0);
  for (const times of [[null, 10], [20, 10], [10, NaN], [0, -10], []]) assert.equal(core.ready(times), false);
  assert.equal(core.serialize({ ...d, times: [500, 3000, 60000] }), "First [0:00.50]\r\nRepeat [0:03.00]\r\nRepeat [1:00.00]\r\n");
  assert.equal(core.outputName("moth&mice.txt", []), "moth&mice.lrc");
  assert.equal(core.outputName("My song.txt", ["MY SONG.LCR"]), "MY SONG.LCR");
  assert.equal(core.outputName("My song.lcr", []), "My song.lcr");
});

test("source provenance and draft isolation use the track URI and original line order", () => {
  const raw = { synced: null, unsynced: [{ text: "a" }, { text: "b" }], karaoke: null };
  storage.set("lyrics-plus:local-lyrics", JSON.stringify({ A: raw, B: { ...raw, genius: null } }));
  assert.ok(core.imported("A"));
  assert.equal(core.imported("B"), null);
  assert.equal(core.imported("other"), null);
  storage.set(core.draftKey("A"), JSON.stringify({ lines: ["a", "b"], times: [200, null], selected: 1 }));
  assert.equal(core.restore("A", raw).selected, 1);
  assert.equal(core.restore("B", raw).selected, 0);
  assert.equal(core.restore("A", { ...raw, unsynced: [{ text: "different" }] }).times[0], null);
});

test("helper grants, file boundaries, atomic replacement and persistence", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lyric-timer-fs-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const lyrics = path.join(tmp, "lyrics");
  await fs.mkdir(lyrics);
  await fs.writeFile(path.join(lyrics, "Track.txt"), "First");
  const dispatch = await createService(tmp, async () => lyrics);
  const { folder } = await dispatch({ op: "folder" });
  const call = (op, args) => dispatch({ op, id: folder.id, ...args });
  assert.deepEqual((await call("list")).names, ["Track.txt"]);
  await assert.rejects(call("write", { name: "../other.lrc", text: "bad" }));
  await assert.rejects(call("write", { name: "Track.txt", text: "bad" }));
  await call("write", { name: "Track.lcr", text: "old" });
  await call("write", { name: "Track.lcr", text: "First [0:00.00]" });
  const restarted = await createService(tmp);
  assert.equal((await restarted({ op: "read", id: folder.id, name: "Track.lcr" })).text, "First [0:00.00]");
  assert.equal((await call("read", { name: "Track.txt" })).text, "First");
  const server = createServer("local-test-key", dispatch, 0);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/timer";
  const post = (origin, key) => fetch(url, { method: "POST", headers: { Origin: origin, Authorization: "Bearer " + key }, body: '{"op":"ping"}' });
  assert.equal((await post("https://xpui.app.spotify.com", "wrong")).status, 403);
  assert.equal((await post("https://example.org", "local-test-key")).status, 403);
  assert.equal((await post("https://xpui.app.spotify.com", "local-test-key")).status, 200);
});

test("native picker remembers the selected source and limits exports to the song's timed files", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lyric-timer-picker-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, "lyrics");
  await fs.mkdir(dir);
  const selected = path.join(dir, "Mäuse & Motten.txt");
  await fs.writeFile(selected, "Lyric");
  await fs.writeFile(path.join(dir, "Another.txt"), "Other lyric");
  const dispatch = await createService(tmp, () => assert.fail("Unexpected folder picker"), async () => selected);
  const { source, text } = await dispatch({ op: "file" });
  assert.equal(source.name, path.basename(selected));
  assert.equal(text, "Lyric");
  const restored = await createService(tmp);
  const call = (op, args) => restored({ op, id: source.folder.id, ...args });
  assert.equal((await call("read", { name: source.name })).text, "Lyric");
  await assert.rejects(call("read", { name: "Another.txt" }));
  await assert.rejects(call("write", { name: "Another.lrc", text: "Other" }));
  await call("write", { name: "Mäuse & Motten.lrc", text: "Lyric [0:01.00]" });
  assert.equal(await fs.readFile(path.join(dir, "Mäuse & Motten.lrc"), "utf8"), "Lyric [0:01.00]");
});
