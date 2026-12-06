import * as fs from "node:fs/promises";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { buildAssets, project } from "./scripts/build.mjs";

if (process.platform !== "win32") throw Error("This installer targets Spotify desktop on Windows.");
const cmd = (exe, args) => execFileSync(exe, args, { encoding: "utf8", windowsHide: true }).trim();
const cli = (args) => cmd("spicetify.exe", args);
const base = cli(["path", "-a", "lyrics-plus"]);
const userApps = path.resolve(path.dirname(cli(["-c"])), "CustomApps");
const destination = path.join(userApps, "lyrics-plus");
const helperHome = path.resolve(process.env.LOCALAPPDATA, "LyricsPlusTimer");
const checkOnly = process.argv.includes("--check");
const tokenFile = path.join(helperHome, "key");
let token;
try { token = (await fs.readFile(tokenFile, "utf8")).trim(); }
catch (error) { if (error.code !== "ENOENT") throw error; token = randomBytes(32).toString("hex"); }
const assets = await buildAssets(base, token);
console.log("Verified Lyrics Plus integration points in " + base);
if (checkOnly) process.exit(0);

const exists = async file => fs.access(file).then(() => true, () => false);
const stage = path.join(userApps, ".lyrics-timer-stage-" + randomUUID());
const backup = path.join(userApps, ".lyrics-timer-previous-" + randomUUID());
function checkChild(dir) {
  if (path.dirname(path.resolve(dir)) !== userApps) throw Error("Unexpected custom app location.");
}
for (const location of [destination, stage, backup]) checkChild(location);
if (await exists(destination) && path.resolve(base).toLowerCase() !== destination.toLowerCase())
  throw Error("Spicetify is using a different app than the existing user copy. Check its configuration first.");

// The original bundled app stays available. An existing user-customized app
// is retained as a backup before switching in the fully assembled directory.
await fs.mkdir(userApps, { recursive: true });
await fs.cp(base, stage, { recursive: true, errorOnExist: true, force: false });
let replaced = false;
let installed = false;
try {
  for (const [name, content] of assets) await fs.writeFile(path.join(stage, name), content);
  await fs.mkdir(helperHome, { recursive: true });
  if (!await exists(tokenFile)) await fs.writeFile(tokenFile, token, { flag: "wx", mode: 0o600 });
  await fs.copyFile(path.join(project, "helper/file-helper.mjs"), path.join(helperHome, "file-helper.mjs"));
  const launcher = path.join(helperHome, "Start file helper.vbs");
  const quoteVbs = value => '"' + value.replaceAll('"', '""') + '"';
  const command = '"' + process.execPath + '" "' + path.join(helperHome, "file-helper.mjs") + '"';
  await fs.writeFile(launcher, Buffer.concat([Buffer.from([255, 254]), Buffer.from('CreateObject("WScript.Shell").Run ' + quoteVbs(command) + ", 0, False\r\n", "utf16le")]));
  const key = "HKCU\\Software\\Classes\\lyricsplus-timer";
  const reg = (sub, args) => cmd("reg.exe", ["ADD", key + sub, ...args, "/f"]);
  reg("", ["/ve", "/d", "URL:Lyrics Plus timer"]);
  reg("", ["/v", "URL Protocol", "/d", ""]);
  const wscript = path.join(process.env.SystemRoot, "System32", "wscript.exe");
  // The URL is deliberately never passed to the program or the script.
  reg("\\shell\\open\\command", ["/ve", "/d", '"' + wscript + '" "' + launcher + '"']);
  if (await exists(destination)) { await fs.rename(destination, backup); replaced = true; }
  await fs.rename(stage, destination);
  installed = true;
  if (path.resolve(cli(["path", "-a", "lyrics-plus"])).toLowerCase() !== destination.toLowerCase())
    throw Error("Spicetify did not select the new user app.");
  const enabled = cli(["config", "custom_apps"]).split(/[|\s]+/).includes("lyrics-plus");
  if (!enabled) cli(["config", "custom_apps", "lyrics-plus"]);
  // Refresh is enough on an already configured installation. Verify the bundle
  // because some versions return success even when a route needs a full apply.
  let root = cli(["config", "spotify_path"]);
  if (!path.isAbsolute(root)) throw Error("Cannot identify the configured Spotify installation.");
  const route = path.join(root, "Apps/xpui/spicetify-routes-lyrics-plus");
  const bundle = route + ".js";
  const applied = async () => {
    try {
      const [js, css] = await Promise.all([fs.readFile(bundle, "utf8"), fs.readFile(route + ".css", "utf8")]);
      return js.includes("LyricTimer.toolbar(this)") &&
        ["timing", "files", "editor"].every(name => js.includes(assets.get("LyricTimer-" + name + ".js").trim())) &&
        css.includes(assets.get("style.css").trim());
    } catch { return false; }
  };
  if (enabled) cli(["refresh", "-a", "-n"]);
  if (!await applied()) cli(["apply", "-n"]);
  if (!await applied()) throw Error("Spotify's generated Lyrics Plus bundle did not pass verification.");
  console.log("Installed and verified the timing editor in " + bundle);
  if (replaced) console.log("Previous user app retained in " + backup);
} catch (error) {
  if (installed) await fs.rename(destination, stage);
  if (replaced) await fs.rename(backup, destination);
  if (installed) { try { cli(["refresh", "-a", "-n"]); } catch {} }
  throw error;
} finally {
  checkChild(stage);
  await fs.rm(stage, { recursive: true, force: true });
}
