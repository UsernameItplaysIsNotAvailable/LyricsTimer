const LyricTiming = (() => {
  const cacheKey = "lyrics-plus:local-lyrics";
  const draftKey = uri => "lyrics-plus:timer:draft:" + uri;

  function imported(uri) {
    if (!uri) return null;
    const entry = JSON.parse(localStorage.getItem(cacheKey) || "{}")[uri];
    if (!entry?.unsynced?.length || !entry.unsynced.every(line => typeof line.text === "string")) return null;
    // The stock importer saves exactly these three lyric fields. The separate
    // "Cache lyrics" action also saves a genius field, even when it is null.
    if (!entry.timerImport && (!Object.hasOwn(entry, "karaoke") || !Object.hasOwn(entry, "synced") || Object.hasOwn(entry, "genius"))) return null;
    return entry;
  }

  function texts(entry) {
    return entry.unsynced.map(line => line.text);
  }

  function sameLines(left, right) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((line, i) => line === right[i]);
  }

  function validTime(value) {
    return Number.isSafeInteger(value) && value >= 0 && value % 10 === 0;
  }

  function round(ms) {
    return Math.round(ms / 10) * 10;
  }

  function format(ms) {
    const cs = Math.round(ms / 10);
    const pad = n => String(n).padStart(2, "0");
    return Math.floor(cs / 6000) + ":" + pad(Math.floor(cs / 100) % 60) + "." + pad(cs % 100);
  }

  function restore(uri, entry) {
    const lines = texts(entry);
    let draft;
    try { draft = JSON.parse(localStorage.getItem(draftKey(uri))); } catch {}
    if (draft && sameLines(draft.lines, lines) && Array.isArray(draft.times) && draft.times.length === lines.length &&
        draft.times.every(time => time === null || validTime(time)) && Number.isInteger(draft.selected) &&
        draft.selected >= 0 && draft.selected < lines.length) return draft;
    const aligned = Array.isArray(entry.synced) && sameLines(entry.synced.map(line => line.text), lines);
    const times = lines.map((_, i) => {
      const ms = aligned ? entry.synced[i].startTime : null;
      return Number.isFinite(ms) && ms >= 0 ? round(ms) : null;
    });
    return { lines, times, selected: 0 };
  }

  function change(draft, index, time, advance = false) {
    const times = draft.times.slice();
    times[index] = round(Math.max(0, time));
    if (!advance) return { ...draft, times };
    const last = times.length - 1;
    return { ...draft, times, selected: Math.min(index + 1, last), stampedLast: index === last };
  }

  function previousTimedLine(draft) {
    // After the final stamp the highlight stays on the final row.
    const includeSelected = draft.stampedLast === true && draft.selected === draft.times.length - 1;
    for (let i = includeSelected ? draft.selected : draft.selected - 1; i >= 0; i--) {
      if (draft.times[i] !== null) return i;
    }
    return -1;
  }

  function revert(draft) {
    const selected = previousTimedLine(draft);
    if (selected < 0) return draft;
    const times = draft.times.slice();
    times[selected] = null;
    return { ...draft, times, selected, stampedLast: false };
  }

  function ready(times) {
    return times.length > 0 && times.every((ms, i) => validTime(ms) && (!i || times[i - 1] <= ms));
  }

  function serialize(draft) {
    if (!ready(draft.times) || draft.lines.length !== draft.times.length) throw Error("Check the timestamps before saving.");
    return draft.lines.map((text, i) => text + " [" + format(draft.times[i]) + "]").join("\r\n") + "\r\n";
  }

  function outputName(source, names) {
    if (/\.(lrc|lcr)$/i.test(source)) return source;
    const stem = source.replace(/\.txt$/i, "");
    const find = ext => names.find(name => name.toLowerCase() === (stem + ext).toLowerCase());
    return find(".lrc") || find(".lcr") || stem + ".lrc";
  }

  return { imported, texts, sameLines, format, draftKey, restore, change, previousTimedLine, revert, ready, serialize, outputName };
})();
