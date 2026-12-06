# LyricsTimer

LyricsTimer synchronizes lyrics imported into Lyrics Plus, similar to the Musixmatch synchronization tool.

Open an imported song in Lyrics Plus and click the **stopwatch** at the bottom right. Click **Play**, then tap the white **↓** button at the start of each line. **Space** and the **Down Arrow** key also stamp the highlighted line and advance.

Use **↑**, the **Up Arrow** key, or **Backspace** to clear the previous timed line and select it for another take. You can also click a lyric to select it directly. Beside each line, single arrows adjust its timestamp by 0.10 seconds, double arrows by 1.00 second, and **▶** plays from that timestamp.

The editor remembers unfinished work for each song. **Finish** becomes available when every line is timed in order. It writes a timed file beside the original and opens the song in the **Synced** view. For example, a line recorded 3 seconds into the track ends in `[0:03.00]`.

### Link existing imports

On the first export, choose the folder where you keep your lyric files. The editor compares the song’s imported lines with files in that folder. If several files match, select the original. If a file moved, use **Locate source**. Each device remembers its own folder.

Click **+** to open the file picker and select a `.txt`, `.lrc`, or `.lcr` file. On the first save from a new folder, Spotify may ask you to grant access to the folder containing the file. A `.txt` source gets a sibling `.lrc` file. If the song already has a timed `.lcr` file, the editor keeps that spelling. Further saves update the timed file.

### Installation

Use a desktop Spotify installation with Spicetify and Lyrics Plus, and Node.js 20 or newer. Copy this project to the PC and run the following from the project folder. The installer uses the installed copy of Lyrics Plus and checks that its code is compatible before applying the changes.

```powershell
node install.mjs
```

In Spotify, press **Ctrl+Shift+R** and reopen Lyrics Plus to load the updated page. The installer creates a per-user custom app and retains any earlier user copy at the backup path it prints. You can run `node install.mjs --check` to check compatibility before installation.

The Windows helper provides a fallback when Spotify's own picker is unavailable. It runs on demand and exits after 15 idle minutes. If Windows does not open its link, launch **Start file helper.vbs** in `%LOCALAPPDATA%\LyricsPlusTimer` and retry.

### Run the checks

```powershell
npm ci
npm test
```

*Uni Project with help of Gen AI*

The integration tests use temporary lyrics folders, simulated playback, React, and the installed Lyrics Plus parser. To run them against a separate Lyrics Plus checkout, set `LYRICS_PLUS_SOURCE` to its custom-app directory. The helper connection test uses a temporary loopback port.
