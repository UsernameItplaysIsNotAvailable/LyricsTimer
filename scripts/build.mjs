import * as fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const project = fileURLToPath(new URL("../", import.meta.url));
const marker = "// Lyrics Plus line timing integration v1";
const styleMarker = "/* Lyrics Plus line timing */";

function replaceOnce(source, before, after) {
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + before.length) >= 0)
    throw Error("Unsupported Lyrics Plus version. Could not identify the integration point: " + before.trim().slice(0, 70));
  return source.slice(0, start) + after + source.slice(start + before.length);
}

export function integrate(source) {
  if (source.includes(marker)) return source;
  let code = source.replace(/\r\n/g, "\n").replace(/^\t+/gm, tabs => "  ".repeat(tabs.length));
  function insert(before, addition) { code = replaceOnce(code, before, addition + before); }
  // Hooks live in the app so disk imports, React state and the in-memory cache
  // all use the same URI even when Spotify changes tracks during a file dialog.
  insert("  async tryServices(trackInfo, mode = -1) {\n", "  " + marker + "\n");
  code = replaceOnce(code, "  async tryServices(trackInfo, mode = -1) {\n", [
    "  timedLocal(uri, mode) {",
    "    if (mode !== -1 && mode !== SYNCED) return null;",
    "    const entry = LyricTiming.imported(uri);",
    '    return entry?.timerFinished ? { ...entry, provider: "local", uri, mode: SYNCED } : null;',
    "  }",
    "",
    "  async tryServices(trackInfo, mode = -1) {",
    "    const timed = this.timedLocal(trackInfo.uri, mode);",
    "    if (timed) return timed;",
    "",
  ].join("\n"));
  code = replaceOnce(code, "const resp = await this.tryServices(info, mode);",
    "const fetched = await this.tryServices(info, mode);\n      const resp = this.timedLocal(info.uri, mode) || fetched;");
  insert("    let tempState;\n    // if lyrics are cached", "    const timedLocal = this.timedLocal(info.uri, mode);\n    if (timedLocal) CACHE[info.uri] = timedLocal;\n");
  insert("      this.currentTrackUri = queue.current.uri;", [
    "      if (queue.current.uri !== this.currentTrackUri) {",
    "        this.timerImportTask?.abort();",
    "        if (this.state.timerUri) this.setState({ timerUri: null });",
    "      }", "",
  ].join("\n"));
  code = replaceOnce(code, "  componentWillUnmount() {\n", "  componentWillUnmount() {\n    this.timerImportTask?.abort();\n");
  insert("        showTranslationButton &&", "        LyricTimer.toolbar(this),\n");
  insert("      activeItem,\n", "      LyricTimer.editor(this),\n");
  const fileMethodStart = code.indexOf("  processLyricsFromFile(event) {");
  const fileMethodEnd = code.indexOf("  initMoustrap() {", fileMethodStart);
  if (fileMethodStart < 0 || fileMethodEnd < 0 || !code.slice(fileMethodStart, fileMethodEnd).includes("reader.readAsText(file[0])"))
    throw Error("Unsupported Lyrics Plus file importer.");
  code = code.slice(0, fileMethodStart) + code.slice(fileMethodEnd);
  const input = /onClick: \(\) => \{\s*document\.getElementById\("lyrics-file-input"\)\.click\(\);\s*\},\s*\},\s*react\.createElement\("input", \{[\s\S]*?onChange: this\.processLyricsFromFile\.bind\(this\),[\s\S]*?\}\),/;
  const match = code.match(input);
  if (!match) throw Error("Unsupported Lyrics Plus import button.");
  return replaceOnce(code, match[0], "onClick: () => LyricTimer.importFile(this),\n            },");
}

export async function buildAssets(base, token) {
  if (!/^[a-f\d]{64}$/i.test(token)) throw Error("Invalid file helper pairing key.");
  const read = file => fs.readFile(path.join(base, file), "utf8");
  const index = integrate(await read("index.js"));
  new vm.Script(index);
  const manifest = JSON.parse(await read("manifest.json"));
  const assets = new Map([["index.js", index]]);
  for (const file of ["timing", "files", "editor"]) {
    const dest = "LyricTimer-" + file + ".js";
    const source = await fs.readFile(path.join(project, "src", file + ".js"), "utf8");
    const js = source.replace("__LYRIC_TIMER_INSTALL_TOKEN__", token);
    new vm.Script(js);
    assets.set(dest, js);
    if (!manifest.subfiles.includes(dest)) manifest.subfiles.push(dest);
  }
  const css = (await read("style.css")).split(styleMarker)[0].trimEnd();
  assets.set("style.css", css + "\n\n" + styleMarker + "\n" + await fs.readFile(path.join(project, "src/editor.css"), "utf8"));
  assets.set("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  return assets;
}
