const LyricTimer = (() => {
  const h = react.createElement;
  const player = () => Spicetify.Player;
  const playingUri = () => player().data?.item?.uri;
  const hint = error => error?.message || String(error);
  const notify = (message, failed = false) => Spicetify.showNotification(message, failed);
  const button = (label, props, child = label) => h("button", { type: "button", title: label, "aria-label": label, ...props }, child);
  const timingKeys = new Set(["Space", "ArrowDown", "ArrowUp", "Backspace"]);

  function arrowWithHint(direction, shortcut) {
    return h(react.Fragment, null,
      h("svg", { width: 22, height: 22, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
        strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("path", { d: direction === "up" ? "M12 20V4m-7 7 7-7 7 7" : "M12 4v16m-7-7 7 7 7-7" })),
      h("kbd", { "aria-hidden": true }, shortcut));
  }

  async function importFile(host) {
    const uri = playingUri();
    if (!uri || uri !== host.currentTrackUri || host.timerImportTask) return;
    const controller = new AbortController();
    host.timerImportTask = controller;
    try {
      const { source, text } = await LyricFiles.chooseImport(controller.signal);
      controller.signal.throwIfAborted();
      if (playingUri() !== uri || host.currentTrackUri !== uri) return;
      const parsed = Utils.parseLocalLyrics(text);
      if (!parsed.unsynced?.length) throw Error("The file contains no lyric lines.");
      const entry = { ...parsed, timerImport: true };
      LyricFiles.remember(uri, source);
      host.saveLocalLyrics(uri, entry);
      CACHE[uri] = { ...entry, provider: "local", uri };
      host.setState({ ...CACHE[uri], explicitMode: -1, isLoading: false, timerUri: null });
      notify("Loaded " + source.name);
    } catch (error) { if (error.name !== "AbortError") notify(hint(error), true); }
    finally { if (host.timerImportTask === controller) host.timerImportTask = null; }
  }

  function toolbar(host) {
    const uri = host.currentTrackUri;
    if (!uri || uri !== playingUri() || !LyricTiming.imported(uri)) return null;
    return h(Spicetify.ReactComponent.TooltipWrapper, { label: "Time lyrics" },
      button("Time lyrics", { className: "lyrics-config-button", onClick: () => host.setState({ timerUri: uri }) },
        h("svg", { width: 17, height: 17, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, "aria-hidden": true },
          h("circle", { cx: 12, cy: 14, r: 7.5 }), h("path", { d: "M9 2h6M12 2v4M19.5 5.5l-2 2M12 9v5l3 1.5" }))));
  }

  function editor(host) {
    const uri = host.state.timerUri;
    if (!uri || uri !== host.currentTrackUri || uri !== playingUri()) return null;
    const entry = LyricTiming.imported(uri);
    return entry && h(Editor, { key: uri, host, uri, entry });
  }

  function Editor({ host, uri, entry }) {
    const dialog = useRef(null);
    const selectedRow = useRef(null);
    const session = useRef(null);
    const pending = useRef(false);
    const heldKeys = useRef(new Set());
    const [draft, setDraft] = useState(() => LyricTiming.restore(uri, entry));
    const latest = useRef(draft);
    const [playing, setPlaying] = useState(() => player().isPlaying());
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [destination, setDestination] = useState("");
    const [retry, setRetry] = useState(false);
    const close = () => host.setState({ timerUri: null });
    const current = () => playingUri() === uri && host.currentTrackUri === uri && !session.current?.signal.aborted;
    function persist(next) {
      latest.current = next;
      setDraft(next);
      try { localStorage.setItem(LyricTiming.draftKey(uri), JSON.stringify(next)); setError(""); }
      catch { setError("Spotify could not store this draft. Keep the editor open until you finish."); }
    }
    function stamp() {
      if (pending.current || !current() || !player().isPlaying()) return;
      const time = player().getProgress();
      if (!Number.isFinite(time)) return;
      const prev = latest.current;
      persist(LyricTiming.change(prev, prev.selected, time, true));
    }
    function revert() {
      if (pending.current || !current()) return;
      const prev = latest.current;
      const next = LyricTiming.revert(prev);
      if (next !== prev) persist(next);
    }
    function onTimingKey(event) {
      const code = event.code;
      if (!timingKeys.has(code)) return;
      if (event.type === "keyup") {
        if (heldKeys.current.delete(code)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      if (!current() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          document.querySelector(".lt-picker[open]") || !dialog.current?.open) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat || heldKeys.current.has(code)) return;
      heldKeys.current.add(code);
      if (code === "Space" || code === "ArrowDown") stamp();
      else revert();
    }
    useEffect(() => {
      const controller = new AbortController();
      session.current = controller;
      const modal = dialog.current;
      modal.showModal();
      const onPlay = () => setPlaying(player().isPlaying());
      const onChange = () => { if (playingUri() !== uri) close(); };
      const onBlur = () => heldKeys.current.clear();
      player().addEventListener("onplaypause", onPlay);
      player().addEventListener("songchange", onChange);
      window.addEventListener("keydown", onTimingKey, true);
      window.addEventListener("keyup", onTimingKey, true);
      window.addEventListener("blur", onBlur);
      return () => {
        controller.abort();
        modal.close();
        player().removeEventListener("onplaypause", onPlay);
        player().removeEventListener("songchange", onChange);
        window.removeEventListener("keydown", onTimingKey, true);
        window.removeEventListener("keyup", onTimingKey, true);
        window.removeEventListener("blur", onBlur);
      };
    }, [uri]);
    useEffect(() => { selectedRow.current?.scrollIntoView({ block: "nearest" }); }, [draft.selected]);

    const count = draft.times.filter(ms => ms !== null).length;
    const complete = LyricTiming.ready(draft.times);
    const duration = player().getDuration();
    function nudge(i, delta) {
      const prev = latest.current;
      if (!current() || pending.current || prev.times[i] === null) return;
      const limit = duration > 0 ? Math.floor(duration / 10) * 10 : Infinity;
      persist(LyricTiming.change(prev, i, Math.min(limit, prev.times[i] + delta)));
    }
    function preview(i) {
      if (!current() || pending.current) return;
      player().seek(latest.current.times[i]);
      if (!player().isPlaying()) player().play();
    }
    async function finish(relocate = false) {
      if (pending.current || !current() || !complete) return;
      pending.current = true;
      setSaving(true);
      setError("");
      const snapshot = latest.current;
      const signal = session.current.signal;
      function checkSource() {
        const stored = LyricTiming.imported(uri);
        if (!stored || !LyricTiming.sameLines(LyricTiming.texts(stored), snapshot.lines)) throw Error("The imported lyrics changed. Reopen the editor.");
        return stored;
      }
      try {
        checkSource();
        const path = await LyricFiles.exportFile(uri, snapshot, signal, setDestination, checkSource, relocate);
        const stored = checkSource();
        const synced = snapshot.lines.map((text, i) => ({ text, startTime: snapshot.times[i] }));
        const saved = { ...stored, synced, timerImport: true, timerFinished: true };
        const records = JSON.parse(localStorage.getItem("lyrics-plus:local-lyrics") || "{}");
        records[uri] = saved;
        localStorage.setItem("lyrics-plus:local-lyrics", JSON.stringify(records));
        CACHE[uri] = { ...saved, provider: "local", uri, mode: SYNCED };
        localStorage.removeItem(LyricTiming.draftKey(uri));
        if (current() && !signal.aborted) host.setState({ ...emptyState, ...CACHE[uri], explicitMode: SYNCED, isLoading: false, isCached: true, timerUri: null });
        notify("Timed lyrics saved to " + path);
      } catch (err) {
        if (!signal.aborted && err.name !== "AbortError") { setError(hint(err)); setRetry(true); }
      } finally {
        pending.current = false;
        if (!signal.aborted) setSaving(false);
      }
    }
    const meta = player().data.item.metadata || {};
    let previous = null;
    const rows = draft.lines.map((line, i) => {
      const ms = draft.times[i];
      const selected = draft.selected === i;
      const outOfOrder = ms !== null && previous !== null && ms < previous;
      if (ms !== null) previous = ms;
      const steps = [[-1000, "«"], [-100, "‹"], [100, "›"], [1000, "»"]];
      function select() { if (!pending.current && current()) persist({ ...latest.current, selected: i, stampedLast: false }); }
      return h("li", { key: i, className: "lt-row" + (selected ? " selected" : "") + (outOfOrder ? " misordered" : ""),
        ref: selected ? selectedRow : null, onClick: select, "aria-current": selected ? "step" : undefined },
        h("div", { className: "lt-clock", onClick: event => event.stopPropagation() },
          ...steps.slice(0, 2).map(([step, glyph]) => button("Earlier by " + Math.abs(step / 1000) + " s", { key: step, disabled: saving || ms === null, onClick: () => nudge(i, step) }, glyph)),
          h("time", { title: outOfOrder ? "Earlier than the preceding line" : undefined }, ms === null ? "–:––.––" : LyricTiming.format(ms)),
          ...steps.slice(2).map(([step, glyph]) => button("Later by " + step / 1000 + " s", { key: step, disabled: saving || ms === null, onClick: () => nudge(i, step) }, glyph))),
        button("Play from line " + (i + 1), { className: "lt-preview", disabled: saving || ms === null,
          onClick: event => { event.stopPropagation(); preview(i); } }, "▶"),
        button("Select line " + (i + 1), { className: "lt-text", disabled: saving }, line));
    });
    return h("dialog", { ref: dialog, className: "lt-dialog lt-editor", "aria-labelledby": "lt-heading",
      onCancel: event => { event.preventDefault(); if (!pending.current) close(); } },
      h("header", null, h("div", null, h("h2", { id: "lt-heading" }, "Time lyrics"), h("p", null, [meta.title, meta.artist_name].filter(Boolean).join(" · "))),
        button("Close editor", { className: "lt-close", disabled: saving, onClick: close }, "×")),
      h("ol", { className: "lt-lines", "aria-label": "Lyric lines" }, ...rows),
      h("footer", null,
        h("div", { className: "lt-status", role: "status" },
          h("span", null, count + " / " + draft.lines.length + " lines timed" + (count === draft.lines.length && !complete ? " · Check the line order" : "")),
          destination && h("small", null, destination), error && h("strong", null, error)),
        h("div", { className: "lt-actions" },
          button(playing ? "Pause song" : "Play song", { disabled: saving, onClick: () => { if (current()) player().togglePlay(); } }, playing ? "Pause" : "Play"),
          h("div", { className: "lt-timing-buttons" },
            button("Revert previous line", { disabled: saving || LyricTiming.previousTimedLine(draft) < 0, onClick: revert,
              title: "Revert previous line (↑ or Backspace)", "aria-keyshortcuts": "ArrowUp Backspace" }, arrowWithHint("up", "⌫")),
            button("Stamp line", { className: "lt-stamp", disabled: saving || !playing,
              title: "Stamp line (↓ or Space)", "aria-keyshortcuts": "ArrowDown Space",
              onPointerDown: event => { if (event.button === 0) stamp(); },
              onClick: event => { if (event.detail === 0) stamp(); } }, arrowWithHint("down", "Space"))),
          h("div", { className: "lt-save-buttons" },
            retry && button("Locate source", { disabled: saving, onClick: () => finish(true) }),
            button(retry ? "Retry" : "Finish", { className: "lt-finish", disabled: saving || !complete, onClick: () => finish() }, saving ? "Saving…" : retry ? "Retry" : "Finish")))));
  }
  return { importFile, toolbar, editor };
})();
