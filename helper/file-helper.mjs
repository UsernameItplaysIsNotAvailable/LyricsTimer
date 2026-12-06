import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const helperPort = 43874;
const maxFile = 1024 * 1024;
const lyricName = /\.(txt|lrc|lcr)$/i;
const origins = new Set(["https://xpui.app.spotify.com", "https://open.spotify.com"]);

async function atomicWrite(target, data) {
  const tmp = path.join(path.dirname(target), ".lyrics-plus-" + randomUUID() + ".tmp");
  try {
    await fs.writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    await fs.rename(tmp, target);
  } finally { await fs.rm(tmp, { force: true }); }
}

async function showPicker(settings, selectedProperty, initialDir, signal) {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    ...settings,
    "$owner = New-Object Windows.Forms.Form",
    "$owner.TopMost = $true",
    "try { if ($picker.ShowDialog($owner) -eq 'OK') { [Console]::Write($picker." + selectedProperty + ") } } finally { $picker.Dispose(); $owner.Dispose() }",
  ].join("\n");
  const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await exec(shell, ["-NoProfile", "-STA", "-Command", script], {
    windowsHide: true, encoding: "utf8", signal,
    env: { ...process.env, LYRIC_TIMER_INITIAL_DIRECTORY: initialDir || "" },
  });
  return stdout;
}

function pickDirectory(initialDir, signal) {
  return showPicker([
    "$picker = New-Object Windows.Forms.FolderBrowserDialog",
    "$picker.Description = 'Choose the folder containing your lyric files'",
    "$picker.ShowNewFolderButton = $false",
  ], "SelectedPath", initialDir, signal);
}

function pickFile(initialDir, signal) {
  return showPicker([
    "$picker = New-Object Windows.Forms.OpenFileDialog",
    "$picker.Title = 'Open lyric file'",
    "$picker.Filter = 'Lyric files (*.txt, *.lrc, *.lcr)|*.txt;*.lrc;*.lcr'",
    "$picker.RestoreDirectory = $true",
    "if ($env:LYRIC_TIMER_INITIAL_DIRECTORY) { $picker.InitialDirectory = $env:LYRIC_TIMER_INITIAL_DIRECTORY }",
  ], "FileName", initialDir, signal);
}

async function grantRegistry(filename) {
  let entries;
  try { entries = JSON.parse(await fs.readFile(filename, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; entries = {}; }
  return {
    get(id) { return typeof id === "string" && Object.hasOwn(entries, id) ? entries[id] : undefined; },
    async remember(value) {
      const existing = Object.keys(entries).find(key => entries[key] === value);
      if (existing) return existing;
      const id = randomUUID();
      const next = { ...entries, [id]: value };
      await atomicWrite(filename, JSON.stringify(next));
      entries = next;
      return id;
    },
  };
}

async function readLyric(file) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === "ENOENT") throw Error("The lyric file has moved.");
    throw error;
  });
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error("Choose a regular lyric file.");
  if (stat.size > maxFile) throw Error(path.basename(file) + " is larger than 1 MB.");
  return fs.readFile(file, "utf8");
}

export async function createService(home, choose = pickDirectory, chooseFile = pickFile) {
  const folders = await grantRegistry(path.join(home, "folders.json"));
  const sources = await grantRegistry(path.join(home, "sources.json"));
  let picking = false;
  return async function dispatch({ op, id, name, text }, signal) {
    if (op === "ping") return { ok: true, filePicker: true };
    const source = sources.get(id);
    const dir = source ? path.dirname(source) : folders.get(id);
    if (op === "folder" || op === "file") {
      if (picking) throw Error("A Windows picker is already open.");
      picking = true;
      try {
        const selected = await (op === "file" ? chooseFile : choose)(dir, signal);
        if (!selected) return { cancelled: true };
        signal?.throwIfAborted();
        if (op === "file") {
          if (!lyricName.test(selected)) throw Error("Choose a .txt, .lrc or .lcr file.");
          const label = await fs.realpath(path.dirname(selected));
          const name = path.basename(selected);
          const file = path.join(label, name);
          const text = await readLyric(file);
          const id = await sources.remember(file);
          return { source: { folder: { kind: "helper", label, id }, name }, text };
        }
        const label = await fs.realpath(selected);
        if (!(await fs.stat(label)).isDirectory()) throw Error("Choose a folder.");
        return { folder: { id: await folders.remember(label), kind: "helper", label } };
      } finally { picking = false; }
    }
    if (!dir) throw Error("Locate your lyrics folder again.");
    if (await fs.realpath(dir) !== dir) throw Error("Your lyrics folder moved. Locate it again.");
    // A file pick authorizes the source and its timed siblings. Only an
    // explicit folder pick authorizes library-wide matching of older imports.
    const sourceName = source && path.basename(source).toLowerCase();
    const stem = sourceName && sourceName.replace(lyricName, "");
    const inScope = filename => !source || [sourceName, stem + ".lrc", stem + ".lcr"].includes(filename.toLowerCase());
    if (op === "list") {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      return { names: entries.filter(e => e.isFile() && lyricName.test(e.name) && inScope(e.name)).map(e => e.name).sort() };
    }
    if (typeof name !== "string" || !lyricName.test(name) || /[<>:"/\\|?*\x00-\x1f]/.test(name) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw Error("Invalid lyric filename.");
    const file = path.join(dir, name);
    if (!inScope(name)) throw Error("File is outside the selected song.");
    if (op === "read") return { text: await readLyric(file) };
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw Error("Choose a regular lyric file.");
    if (op !== "write" || !/\.(lrc|lcr)$/i.test(name) || typeof text !== "string" ||
        Buffer.byteLength(text) > maxFile * 2) throw Error("Invalid timed lyric export.");
    await atomicWrite(file, text);
    return { ok: true };
  };
}

export function createServer(token, dispatch, port = helperPort) {
  const auth = Buffer.from("Bearer " + token);
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    function reply(status, obj) {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(obj));
    }
    if (req.headers.host !== "127.0.0.1:" + (port || req.socket.localPort) || !origins.has(req.headers.origin) || req.url !== "/timer")
      return reply(403, { error: "Invalid client." });
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    res.setHeader("Vary", "Origin");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
      return reply(200, {});
    }
    const supplied = Buffer.from(req.headers.authorization || "");
    if (req.method !== "POST" || supplied.length !== auth.length || !timingSafeEqual(supplied, auth))
      return reply(403, { error: "File helper authorization failed." });
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 5 * maxFile) return reply(413, { error: "Lyric file is too large." });
        chunks.push(chunk);
      }
      const waiting = new AbortController();
      res.once("close", () => waiting.abort());
      const data = await dispatch(JSON.parse(Buffer.concat(chunks).toString("utf8")), waiting.signal);
      if (!res.destroyed) reply(200, data);
    } catch (error) { reply(400, { error: error.message }); }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = path.dirname(fileURLToPath(import.meta.url));
  const token = (await fs.readFile(path.join(home, "key"), "utf8")).trim();
  if (!/^[a-f\d]{64}$/i.test(token)) throw Error("Reinstall the Lyrics Plus file helper.");
  const server = createServer(token, await createService(home));
  // A second launch reuses the already-running helper. Exit after idle time.
  let lastUse = Date.now();
  let requests = 0;
  server.on("request", (_req, res) => {
    requests++;
    res.once("close", () => { requests--; lastUse = Date.now(); });
  });
  server.on("error", error => { if (error.code !== "EADDRINUSE") throw error; });
  server.listen(helperPort, "127.0.0.1");
  setInterval(() => { if (!requests && Date.now() - lastUse > 15 * 60000) server.close(); }, 60000).unref();
}
