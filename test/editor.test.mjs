import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { JSDOM } from "jsdom";
import { buildAssets, project } from "../scripts/build.mjs";
import { createService } from "../helper/file-helper.mjs";

let base = process.env.LYRICS_PLUS_SOURCE;
if (!base) {
  try { base = execFileSync("spicetify", ["path", "-a", "lyrics-plus"], { encoding: "utf8", windowsHide: true }).trim(); } catch {}
}
const key = "a".repeat(64);
const songA = "spotify:track:A";
const songB = "spotify:track:B";
const cache = "lyrics-plus:local-lyrics";
const plain = (...lines) => ({ synced: null, unsynced: lines.map(text => ({ text })), karaoke: null });
const pause = ms => new Promise(done => setTimeout(done, ms));

async function until(check, message) {
  for (let i = 0; i < 200; i++) { const value = check(); if (value) return value; await pause(10); }
  throw Error("Timed out: " + message);
}

async function mount(dispatch, storage) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://xpui.app.spotify.com", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const doc = w.document;
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  w.HTMLElement.prototype.scrollIntoView = function () {};
  for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
  for (const file of ["react/umd/react.production.min.js", "react-dom/umd/react-dom.production.min.js"])
    w.eval(await fs.readFile(path.join(project, "node_modules", file), "utf8"));
  const state = { uri: songA, playing: true, time: 0, notifications: [], folderPicks: 0 };
  const events = new w.EventTarget();
  const fire = name => events.dispatchEvent(new w.Event(name));
  const player = {
    get data() { return { item: { uri: state.uri, metadata: { title: "Same title", artist_name: "Test" } } }; },
    getProgress: () => state.time, getDuration: () => 180000, isPlaying: () => state.playing,
    seek: ms => { state.time = ms; }, play: () => { state.playing = true; fire("onplaypause"); },
    togglePlay: () => { state.playing = !state.playing; fire("onplaypause"); },
    addEventListener: (...args) => events.addEventListener(...args),
    removeEventListener: (...args) => events.removeEventListener(...args),
  };
  w.Spicetify = { Player: player, ReactComponent: { TooltipWrapper: ({ children }) => children }, showNotification: msg => state.notifications.push(msg) };
  w.fetch = async (_, opts) => {
    assert.equal(opts.headers.Authorization, "Bearer " + key);
    const args = JSON.parse(opts.body);
    if (args.op === "folder") state.folderPicks++;
    try { const obj = await dispatch(args); return { ok: true, json: async () => obj }; }
    catch (err) { return { ok: false, json: async () => ({ error: err.message }) }; }
  };
  const assets = await buildAssets(base, key);
  const globals = 'const react=React, {useRef,useEffect,useState}=react, CACHE={}, SYNCED=1, emptyState={};';
  w.eval([globals, await fs.readFile(path.join(base, "Utils.js"), "utf8"),
    ...["timing", "files", "editor"].map(name => assets.get("LyricTimer-" + name + ".js")),
    "window.api={LyricTimer, LyricTiming, Utils, CACHE};"].join("\n"));
  const root = w.ReactDOM.createRoot(doc.querySelector("#root"));
  const host = {
    state: {}, get currentTrackUri() { return state.uri; },
    setState(patch) { Object.assign(this.state, patch); render(); },
    saveLocalLyrics(uri, entry) { const records = JSON.parse(w.localStorage.getItem(cache)); records[uri] = entry; w.localStorage.setItem(cache, JSON.stringify(records)); },
  };
  function render() { root.render(w.React.createElement(w.React.Fragment, null, w.api.LyricTimer.toolbar(host), w.api.LyricTimer.editor(host))); }
  render();
  const byLabel = label => doc.querySelector('button[aria-label="' + label + '"]');
  const click = async label => { (await until(() => byLabel(label), label)).click(); await pause(10); };
  const pick = async label => { (await until(() => [...doc.querySelectorAll(".lt-picker button")].find(b => b.textContent === label), label)).click(); await pause(10); };
  function keyboard(code, type, options = {}) {
    return w.dispatchEvent(new w.KeyboardEvent(type, {
      code, key: code === "Space" ? " " : code, bubbles: true, cancelable: true, ...options,
    }));
  }
  const switchTo = async uri => { state.uri = uri; fire("songchange"); render(); await pause(10); };
  const stop = () => { root.unmount(); dom.window.close(); };
  return { w, doc, state, host, byLabel, click, pick, keyboard, switchTo, stop };
}

test("editor stamps, nudges, seeks, resumes, retries disk failures and updates Synced", { skip: !base }, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lyric-timer-editor-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, "First device");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "Demo.txt"), "One\nTwo\nTwo");
  const dispatch = await createService(tmp, async () => dir);
  const data = { [songA]: plain("One", "Two", "Two"), [songB]: { ...plain("Online"), genius: null } };
  let ui = await mount(dispatch, { [cache]: JSON.stringify(data) });
  t.after(() => ui.stop());
  await ui.click("Time lyrics");
  assert.ok(ui.byLabel("Finish").disabled);
  ui.state.time = 499;
  const stamp = ui.byLabel("Stamp line");
  stamp.dispatchEvent(new ui.w.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  stamp.dispatchEvent(new ui.w.MouseEvent("click", { bubbles: true, detail: 1 }));
  ui.state.time = 2996;
  ui.keyboard("Space", "keydown"); ui.keyboard("Space", "keydown", { repeat: true });
  ui.keyboard("Space", "keydown"); ui.keyboard("Space", "keyup");
  await pause(15);
  const times = () => [...ui.doc.querySelectorAll("time")].map(el => el.textContent);
  assert.deepEqual(times(), ["0:00.50", "0:03.00", "–:––.––"]);
  for (const [label, expected] of [["Later by 1 s", "0:01.50"], ["Earlier by 1 s", "0:00.50"], ["Later by 0.1 s", "0:00.60"], ["Earlier by 0.1 s", "0:00.50"]]) {
    await ui.click(label); assert.equal(times()[0], expected); assert.equal(times()[1], "0:03.00");
  }
  await ui.click("Pause song"); assert.ok(ui.byLabel("Stamp line").disabled);
  await ui.click("Play from line 1"); assert.equal(ui.state.time, 500); assert.equal(ui.state.playing, true);
  await ui.switchTo(songB);
  assert.equal(ui.byLabel("Time lyrics"), null); assert.equal(ui.doc.querySelector(".lt-editor"), null);
  const saved = { ...ui.w.localStorage };
  ui.stop(); ui = await mount(dispatch, saved);
  await ui.click("Time lyrics");
  assert.equal(ui.doc.querySelector(".lt-row.selected .lt-text").getAttribute("aria-label"), "Select line 3");
  ui.state.time = 59995; await ui.click("Stamp line");
  assert.equal(times()[2], "1:00.00"); assert.equal(ui.byLabel("Finish").disabled, false);
  await ui.click("Select line 1"); ui.state.time = 6000; await ui.click("Stamp line");
  assert.equal(ui.byLabel("Finish").disabled, true);
  await ui.click("Select line 1"); ui.state.time = 500; await ui.click("Stamp line");
  await fs.mkdir(path.join(dir, "Demo.lrc")); // An unwritable export destination.
  await ui.click("Finish"); await ui.pick("Choose folder");
  await until(() => ui.byLabel("Retry"), "save failure");
  assert.match(ui.doc.querySelector(".lt-status").textContent, /Demo\.lrc/);
  assert.equal(JSON.parse(ui.w.localStorage.getItem(cache))[songA].synced, null);
  assert.ok(ui.w.localStorage.getItem("lyrics-plus:timer:draft:" + songA));
  await fs.rmdir(path.join(dir, "Demo.lrc"));
  await ui.click("Retry");
  await until(() => !ui.doc.querySelector(".lt-editor"), "finished editor");
  const written = await fs.readFile(path.join(dir, "Demo.lrc"), "utf8");
  assert.equal(written, "One [0:00.50]\r\nTwo [0:03.00]\r\nTwo [1:00.00]\r\n");
  const synced = [{ text: "One", startTime: 500 }, { text: "Two", startTime: 3000 }, { text: "Two", startTime: 60000 }];
  assert.deepEqual(JSON.parse(JSON.stringify(ui.w.api.Utils.parseLocalLyrics(written).synced)), synced);
  assert.deepEqual(JSON.parse(ui.w.localStorage.getItem(cache))[songA].synced, synced);
  assert.equal(ui.host.state.explicitMode, 1);
  assert.equal(ui.w.api.CACHE[songA].provider, "local");
  assert.equal(ui.w.localStorage.getItem("lyrics-plus:timer:draft:" + songA), null);
  assert.equal(ui.state.folderPicks, 1);
});

test("arrow buttons and keyboard shortcuts stamp and revert one line per press, including the final line", { skip: !base }, async t => {
  const records = { [songA]: plain("First", "Middle", "Last") };
  let ui = await mount(() => assert.fail("Timing should not access files"), { [cache]: JSON.stringify(records) });
  t.after(() => ui.stop());
  const undo = "Revert previous line";
  const draft = () => JSON.parse(ui.w.localStorage.getItem("lyrics-plus:timer:draft:" + songA));
  async function press(code) {
    assert.equal(ui.keyboard(code, "keydown"), false);
    ui.keyboard(code, "keyup");
    await pause(10);
  }
  await ui.click("Time lyrics");
  assert.ok(ui.byLabel(undo).disabled);
  assert.ok(ui.byLabel(undo).querySelector("kbd"));
  assert.ok(ui.byLabel("Stamp line").querySelector("kbd"));
  assert.ok(ui.byLabel(undo).querySelector("svg"));
  assert.ok(ui.byLabel("Stamp line").querySelector("svg"));
  ui.state.time = 500;
  await press("ArrowDown");
  assert.deepEqual(draft().times, [500, null, null]);
  assert.equal(draft().selected, 1);
  ui.state.time = 2000;
  await press("Space");
  await ui.click("Pause song");
  await press("ArrowUp");
  assert.deepEqual(draft().times, [500, null, null]);
  assert.equal(draft().selected, 1);
  await ui.click("Play song");
  await press("ArrowDown");
  ui.state.time = 3000;
  await ui.click("Stamp line");
  assert.equal(ui.byLabel("Finish").disabled, false);

  // The final stamp cannot advance to another row. It still gets undone first,
  // including when the user closed Spotify between stamping and reverting.
  const saved = { ...ui.w.localStorage };
  ui.stop();
  ui = await mount(() => assert.fail("Timing should not access files"), saved);
  await ui.click("Time lyrics");
  await ui.click(undo);
  assert.deepEqual(draft().times, [500, 2000, null]);
  assert.equal(draft().selected, 2);
  assert.ok(ui.byLabel("Finish").disabled);
  ui.keyboard("Backspace", "keydown");
  ui.keyboard("Backspace", "keydown", { repeat: true });
  ui.keyboard("Backspace", "keyup");
  assert.deepEqual(draft().times, [500, null, null]);
  assert.equal(draft().selected, 1);

  await ui.click("Select line 3");
  await press("ArrowUp");
  assert.deepEqual(draft().times, [null, null, null]);
  assert.equal(draft().selected, 0);
  assert.ok(ui.byLabel(undo).disabled);
  await ui.click("Close editor");
  assert.equal(ui.keyboard("Backspace", "keydown"), true);
  assert.equal(ui.keyboard("ArrowDown", "keydown"), true);
});

test("native file selections link each song to its own folder and cancellation preserves the import", { skip: !base, timeout: 8000 }, async t => {
  const parent = await fs.realpath(process.env.LYRIC_TIMER_SECONDARY_TEMP || os.tmpdir());
  const tmp = await fs.mkdtemp(path.join(parent, "lyric-timer-laptop-"));
  assert.equal(path.dirname(tmp), path.normalize(parent));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dirs = [path.join(tmp, "Old library"), path.join(tmp, "Another library")];
  for (const dir of dirs) await fs.mkdir(dir);
  await fs.writeFile(path.join(dirs[0], "Original.txt"), "Other words");
  await fs.writeFile(path.join(dirs[1], "In another life.txt"), "Only line");
  await fs.writeFile(path.join(dirs[1], "In another life.lcr"), "Only line [0:00.50]");
  const selections = [path.join(dirs[0], "Original.txt"), path.join(dirs[1], "In another life.txt"), ""];
  const dispatch = await createService(tmp, () => assert.fail("Unexpected folder picker"), () => selections.shift());
  const ui = await mount(dispatch, { [cache]: "{}" });
  t.after(() => ui.stop());
  ui.w.showOpenFilePicker = () => { throw new ui.w.DOMException("Picker unavailable", "SecurityError"); };
  ui.w.showDirectoryPicker = () => assert.fail("Unexpected browser folder picker");
  await ui.w.api.LyricTimer.importFile(ui.host);
  assert.deepEqual(JSON.parse(ui.w.localStorage.getItem(cache))[songA].unsynced, [{ text: "Other words" }]);
  await ui.switchTo(songB);
  await ui.w.api.LyricTimer.importFile(ui.host);
  const imported = ui.w.localStorage.getItem(cache);
  assert.deepEqual(JSON.parse(imported)[songB].unsynced, [{ text: "Only line" }]);
  await ui.w.api.LyricTimer.importFile(ui.host);
  assert.equal(ui.w.localStorage.getItem(cache), imported);
  assert.equal(selections.length, 0);
  await ui.click("Time lyrics");
  ui.state.time = 1234; await ui.click("Stamp line"); await ui.click("Finish");
  await until(() => !ui.doc.querySelector(".lt-editor"), "second finish");
  assert.deepEqual((await fs.readdir(dirs[1])).sort(), ["In another life.lcr", "In another life.txt"]);
  assert.equal(await fs.readFile(path.join(dirs[1], "In another life.lcr"), "utf8"), "Only line [0:01.23]\r\n");
  assert.equal(await fs.readFile(path.join(dirs[1], "In another life.txt"), "utf8"), "Only line");
  assert.deepEqual(await fs.readdir(dirs[0]), ["Original.txt"]);
  assert.equal(ui.state.folderPicks, 0);
});

// jsdom does not implement OS file handles or their IndexedDB serialization.
// Keep identities stable across transactions just as isSameEntry would on disk.
function browserHandleDB() {
  const handles = new Map();
  const store = {
    get: id => ({ result: handles.get(id) }),
    getAllKeys: () => ({ result: [...handles.keys()] }),
    put: (handle, id) => { handles.set(id, handle); return { result: id }; },
  };
  const db = {
    transaction() {
      const tx = { objectStore: () => store };
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };
  return { open() { const request = { result: db }; setTimeout(() => request.onsuccess(), 0); return request; } };
}

function browserFolder(name, initialFiles) {
  const files = new Map();
  function newFile(name, contents) {
    const handle = {
      name, kind: "file", isSameEntry: async other => other === handle,
      getFile: async () => ({ name, size: Buffer.byteLength(contents), text: async () => contents }),
      createWritable: async () => ({
        write: async text => { contents = text; }, close: async () => {}, abort: async () => {},
      }),
    };
    files.set(name, handle);
    return handle;
  }
  for (const [filename, text] of Object.entries(initialFiles)) newFile(filename, text);
  return {
    name, kind: "directory", queryPermission: async () => "granted",
    resolve: async file => files.get(file.name) === file ? [file.name] : null,
    entries: () => files.entries(),
    async getFileHandle(filename, options = {}) {
      if (files.has(filename)) return files.get(filename);
      if (options.create) return newFile(filename, "");
      throw new DOMException("File missing", "NotFoundError");
    },
  };
}

test("Chromium file picker opens on click and remembers the source folder for subsequent songs", { skip: !base, timeout: 8000 }, async t => {
  const ui = await mount(() => assert.fail("Chromium import should not start the Windows helper"), { [cache]: "{}" });
  t.after(() => ui.stop());
  ui.w.indexedDB = browserHandleDB();
  const lyrics = browserFolder("Music", { "First.txt": "First line", "Second.txt": "Second line" });
  const other = browserFolder("Other", { "First.txt": "First line" });
  const sources = [await lyrics.getFileHandle("First.txt"), null, await lyrics.getFileHandle("Second.txt")];
  let opens = 0;
  ui.w.showOpenFilePicker = async () => {
    opens++;
    const file = sources.shift();
    if (!file) throw new ui.w.DOMException("Cancelled", "AbortError");
    return [file];
  };
  const directories = [other, lyrics];
  ui.w.showDirectoryPicker = async () => directories.shift();
  const first = ui.w.api.LyricTimer.importFile(ui.host);
  // A synchronous call preserves Chromium's activation from the + button.
  assert.equal(opens, 1);
  await first;
  assert.equal(ui.doc.querySelector(".lt-picker"), null);
  assert.equal(directories.length, 2);
  const prior = ui.w.localStorage.getItem(cache);
  await ui.w.api.LyricTimer.importFile(ui.host);
  assert.equal(ui.w.localStorage.getItem(cache), prior);
  await ui.click("Time lyrics"); await ui.click("Stamp line"); await ui.click("Finish");
  await ui.pick("Choose folder");
  await until(() => ui.byLabel("Retry"), "reject the wrong parent directory");
  await assert.rejects(other.getFileHandle("First.lrc"));
  await ui.click("Retry");
  await ui.pick("Choose folder");
  await until(() => !ui.doc.querySelector(".lt-editor"), "native Chromium save");
  assert.equal(await (await (await lyrics.getFileHandle("First.lrc")).getFile()).text(), "First line [0:00.00]\r\n");
  await ui.switchTo(songB);
  await ui.w.api.LyricTimer.importFile(ui.host);
  await ui.click("Time lyrics"); ui.state.time = 1500; await ui.click("Stamp line"); await ui.click("Finish");
  await until(() => !ui.doc.querySelector(".lt-editor"), "write in a previously selected directory");
  assert.equal(await (await (await lyrics.getFileHandle("Second.lrc")).getFile()).text(), "Second line [0:01.50]\r\n");
  assert.equal(directories.length, 0);
});

test("ambiguous old imports require one source choice and keep the link across edits", { skip: !base }, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lyric-timer-link-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const lyrics = path.join(tmp, "lyrics");
  await fs.mkdir(lyrics);
  for (const name of ["Demo.txt", "Live.txt"]) await fs.writeFile(path.join(lyrics, name), "Same line");
  const dispatch = await createService(tmp, async () => lyrics);
  const ui = await mount(dispatch, { [cache]: JSON.stringify({ [songA]: plain("Same line") }) });
  t.after(() => ui.stop());
  await ui.click("Time lyrics"); await ui.click("Stamp line"); await ui.click("Finish"); await ui.pick("Choose folder");
  await until(() => ui.doc.querySelector("select")?.options.length === 2, "resolve duplicate text");
  ui.doc.querySelector("select").value = "Live.txt";
  await ui.pick("Use selected file");
  await until(() => !ui.doc.querySelector(".lt-editor"), "first save");
  await ui.click("Time lyrics"); await ui.click("Later by 1 s"); await ui.click("Finish");
  await until(() => !ui.doc.querySelector(".lt-editor"), "second save");
  assert.deepEqual((await fs.readdir(lyrics)).sort(), ["Demo.txt", "Live.lrc", "Live.txt"]);
  assert.equal(await fs.readFile(path.join(lyrics, "Live.lrc"), "utf8"), "Same line [0:01.00]\r\n");
  assert.equal(ui.state.folderPicks, 1);
});
