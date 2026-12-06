const LyricFiles = (() => {
  const libraryKey = "lyrics-plus:timer:library";
  const browserFolderKey = "lyrics-plus:timer:last-browser-folder";
  const lastImportKey = "lyrics-plus:timer:last-native-source";
  const linkKey = uri => "lyrics-plus:timer:source:" + uri;
  const filePattern = /\.(txt|lrc|lcr)$/i;
  const fileLimit = 1024 * 1024;
  const pickerId = "lyrics-plus-timer";
  const helperToken = "__LYRIC_TIMER_INSTALL_TOKEN__";
  const aborted = () => new DOMException("Cancelled", "AbortError");

  // Run each chosen action directly from its button's click. Chromium needs
  // that user gesture for a directory picker or a renewed write permission.
  function prompt(title, detail, buttons, names = [], signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(aborted());
      const dialog = document.createElement("dialog");
      dialog.className = "lt-dialog lt-picker";
      dialog.setAttribute("aria-label", title);
      const heading = document.createElement("h2");
      heading.textContent = title;
      const body = document.createElement("p");
      body.textContent = detail;
      dialog.append(heading, body);
      const select = document.createElement("select");
      if (names.length) {
        select.setAttribute("aria-label", "Lyric file");
        select.size = Math.min(9, Math.max(2, names.length));
        for (const name of names) select.add(new Option(name, name));
        select.selectedIndex = 0;
        dialog.append(select);
      }
      const footer = document.createElement("footer");
      function cleanup() {
        signal?.removeEventListener("abort", cancel);
        dialog.close();
        dialog.remove();
      }
      function cancel() { cleanup(); reject(aborted()); }
      for (const [label, action] of [...buttons, ["Cancel", null]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.onclick = () => {
          if (!action) return cancel();
          cleanup();
          try { resolve(action(select.value)); } catch (error) { reject(error); }
        };
        footer.append(button);
      }
      dialog.append(footer);
      dialog.oncancel = event => { event.preventDefault(); cancel(); };
      signal?.addEventListener("abort", cancel, { once: true });
      (document.fullscreenElement || document.body).append(dialog);
      dialog.showModal();
    });
  }

  let database;
  function foldersDB() {
    if (!database) database = new Promise((resolve, reject) => {
      const req = indexedDB.open("lyrics-plus-timer", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("folders");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { database = null; reject(req.error); };
    });
    return database;
  }

  async function handleFor(id, newHandle) {
    const db = await foldersDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("folders", newHandle ? "readwrite" : "readonly");
      const store = tx.objectStore("folders");
      const req = newHandle ? store.put(newHandle, id) : store.get(id);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error || Error("Could not remember the lyrics folder."));
    });
  }

  async function requestHelper(op, args = {}, signal) {
    const res = await fetch("http://127.0.0.1:43874/timer", {
      method: "POST", credentials: "omit", cache: "no-store", signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + helperToken },
      body: JSON.stringify({ op, ...args }),
    });
    const reply = await res.json();
    if (!res.ok) throw Error(reply.error || "The file helper could not complete the request.");
    if (reply.cancelled) throw aborted();
    return reply;
  }

  async function startHelper(signal) {
    signal?.throwIfAborted();
    const link = document.createElement("a");
    link.href = "lyricsplus-timer://start";
    link.target = "_blank";
    link.rel = "noopener";
    link.click();
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(done => setTimeout(done, 350));
      signal?.throwIfAborted();
      try { await requestHelper("ping", {}, signal); return; }
      catch (err) { if (!(err instanceof TypeError)) throw err; }
    }
    throw new DOMException("Spotify could not connect to the file helper. Open Start file helper in the installed LyricsPlusTimer folder, then retry.", "NotReadableError");
  }

  async function helper(op, args, signal) {
    try { await requestHelper("ping", {}, signal); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      if (op === "file" && navigator.userActivation?.isActive !== false) await startHelper(signal);
      else await prompt("Connect the file helper", "Start the installed Windows helper to access your lyrics folder.", [
        ["Start helper", () => startHelper(signal)],
      ], [], signal);
    }
    signal?.throwIfAborted();
    return requestHelper(op, args, op === "file" || op === "folder" ? signal : undefined);
  }

  function pickBrowserFolder() {
    return window.showDirectoryPicker({ id: pickerId, mode: "readwrite" });
  }

  async function storeBrowserFolder(dir) {
    const id = crypto.randomUUID();
    await handleFor(id, dir);
    return { kind: "browser", id, label: dir.name };
  }

  async function pickFolder(signal, useHelper = false) {
    let folder;
    if (!useHelper && typeof window.showDirectoryPicker === "function") {
      try { folder = await storeBrowserFolder(await pickBrowserFolder()); }
      catch (error) { if (error.name === "AbortError") throw error; }
    }
    if (!folder) folder = (await helper("folder", {}, signal)).folder;
    signal?.throwIfAborted();
    if (!localStorage.getItem(libraryKey)) localStorage.setItem(libraryKey, JSON.stringify(folder));
    return folder;
  }

  async function access(folder, signal) {
    if (folder.kind === "helper") {
      const call = (op, args) => helper(op, { id: folder.id, ...args }, signal);
      return {
        names: async () => (await call("list")).names,
        read: async name => (await call("read", { name })).text,
        write: (name, text) => call("write", { name, text }),
      };
    }
    const dir = await handleFor(folder.id);
    if (!dir) throw Error("The saved folder is unavailable. Locate the source again.");
    if (await dir.queryPermission({ mode: "readwrite" }) !== "granted") {
      const status = await prompt("Allow folder access", folder.label, [
        ["Allow access", () => dir.requestPermission({ mode: "readwrite" })],
      ], [], signal);
      if (status !== "granted") throw new DOMException("Folder access was declined. Locate the source or retry.", "NotAllowedError");
    }
    return {
      async names() {
        const names = [];
        for await (const [name, handle] of dir.entries()) if (handle.kind === "file" && filePattern.test(name)) names.push(name);
        return names.sort((a, b) => a.localeCompare(b));
      },
      async read(name) {
        const file = await (await dir.getFileHandle(name)).getFile();
        if (file.size > fileLimit) throw Error(name + " is larger than 1 MB.");
        return file.text();
      },
      async write(name, text) {
        const file = await dir.getFileHandle(name, { create: true });
        const stream = await file.createWritable();
        try { await stream.write(text); await stream.close(); }
        catch (error) { try { await stream.abort(); } catch {} throw error; }
      },
    };
  }

  async function selectFile(folder, names, signal, detail, useHelper = false) {
    const buttons = [];
    if (names.length) buttons.push(["Use selected file", name => ({ folder, name })]);
    buttons.push(["Choose another folder", async () => browse(await pickFolder(signal, useHelper), signal, useHelper)]);
    return prompt("Lyric source file", detail || folder.label, buttons, names, signal);
  }

  async function browse(folder, signal, useHelper = false) {
    const fs = await access(folder, signal);
    return selectFile(folder, await fs.names(), signal, folder.label, useHelper);
  }

  function chooseFolder(signal, useHelper = false) {
    const buttons = [["Choose folder", () => pickFolder(signal, useHelper)]];
    if (!useHelper && typeof window.showDirectoryPicker === "function") buttons.push(["Use Windows helper", () => pickFolder(signal, true)]);
    return prompt("Choose your lyrics folder", "Choose the folder that contains your imported lyric files.", buttons, [], signal);
  }

  async function pickBrowserFile(signal) {
    let handle;
    try {
      [handle] = await window.showOpenFilePicker({
        id: pickerId,
        multiple: false,
        excludeAcceptAllOption: true,
        types: [{ description: "Lyric files", accept: { "text/x-lrc": [".txt", ".lrc", ".lcr"] } }],
      });
    } catch (error) {
      if (["NotAllowedError", "NotSupportedError", "SecurityError", "TypeError"].includes(error.name)) return;
      throw error;
    }
    signal?.throwIfAborted();
    const file = await handle.getFile();
    if (!filePattern.test(file.name)) throw Error("Choose a .txt, .lrc or .lcr file.");
    if (file.size > fileLimit) throw Error(file.name + " is larger than 1 MB.");
    const text = await file.text();
    signal?.throwIfAborted();
    const fileId = crypto.randomUUID();
    await handleFor(fileId, handle);
    return { source: { fileId, name: file.name }, text };
  }

  async function chooseImport(signal) {
    signal?.throwIfAborted();
    if (typeof window.showOpenFilePicker === "function" && typeof window.showDirectoryPicker === "function") {
      const result = await pickBrowserFile(signal);
      if (result) return result;
    }
    const library = JSON.parse(localStorage.getItem(libraryKey));
    const id = localStorage.getItem(lastImportKey) || (library?.kind === "helper" ? library.id : undefined);
    try {
      const result = await helper("file", { id }, signal);
      signal?.throwIfAborted();
      localStorage.setItem(lastImportKey, result.source.folder.id);
      return result;
    } catch (error) {
      if (error.name !== "NotReadableError" || typeof window.showDirectoryPicker !== "function") throw error;
      const folder = await prompt("Windows file picker unavailable", error.message, [
        ["Choose a lyrics folder", () => pickFolder(signal)],
      ], [], signal);
      const source = await browse(folder, signal);
      return { source, text: await (await access(source.folder, signal)).read(source.name) };
    }
  }

  function matches(raw, lines) {
    return LyricTiming.sameLines(Utils.parseLocalLyrics(raw).unsynced.map(line => line.text), lines);
  }

  async function linkBrowserFile(source, signal) {
    const handle = await handleFor(source.fileId);
    if (!handle) throw Error("The imported file is unavailable. Locate the source again.");
    async function containsFile(dir) {
      const relative = await dir?.resolve(handle);
      return relative?.length === 1 && relative[0] === source.name;
    }
    const library = JSON.parse(localStorage.getItem(browserFolderKey) || localStorage.getItem(libraryKey));
    if (library?.kind === "browser" && await containsFile(await handleFor(library.id))) {
      return { folder: library, name: source.name };
    }
    const detail = "Choose the folder that contains " + source.name + ".";
    const dir = await prompt("Choose your lyrics folder", detail, [["Choose folder", pickBrowserFolder]], [], signal);
    if (!await containsFile(dir)) throw Error(detail);
    signal?.throwIfAborted();
    const folder = await storeBrowserFolder(dir);
    signal?.throwIfAborted();
    const saved = JSON.stringify(folder);
    localStorage.setItem(browserFolderKey, saved);
    if (!localStorage.getItem(libraryKey)) localStorage.setItem(libraryKey, saved);
    return { folder, name: source.name };
  }

  async function linkSource(uri, lines, signal, relocate = false, useHelper = false) {
    const known = JSON.parse(localStorage.getItem(linkKey(uri)));
    if (known && !relocate) {
      if (known.folder) return known;
      const source = await linkBrowserFile(known, signal);
      signal?.throwIfAborted();
      remember(uri, source);
      return source;
    }
    const library = JSON.parse(localStorage.getItem(libraryKey));
    const folder = relocate || !library ? await chooseFolder(signal, useHelper) : library;
    const fs = await access(folder, signal);
    const names = await fs.names();
    const found = [];
    for (const name of names) {
      signal?.throwIfAborted();
      try { if (matches(await fs.read(name), lines)) found.push(name); }
      catch (error) { if (error.name === "AbortError" || error instanceof TypeError) throw error; }
    }
    let source;
    if (found.length === 1) source = { folder, name: found[0] };
    else source = await selectFile(folder, found.length ? found : names, signal,
      found.length ? "Several files contain these lyrics. Select the original." : "Select the original file or choose its current folder.", useHelper);
    const raw = await (await access(source.folder, signal)).read(source.name);
    if (!matches(raw, lines)) throw Error("This file has different lyrics. Locate the matching original.");
    signal?.throwIfAborted();
    remember(uri, source);
    return source;
  }

  function remember(uri, source) {
    localStorage.setItem(linkKey(uri), JSON.stringify(source));
  }

  async function exportFile(uri, draft, signal, destination, check, relocate = false, useHelper = false) {
    const source = await linkSource(uri, draft.lines, signal, relocate, useHelper);
    const label = name => source.folder.label + "\\" + name;
    destination(label(LyricTiming.outputName(source.name, [])));
    try {
      const fs = await access(source.folder, signal);
      if (!matches(await fs.read(source.name), draft.lines)) throw Error("Source lyrics changed. Locate the matching original.");
      const name = LyricTiming.outputName(source.name, await fs.names());
      destination(label(name));
      signal?.throwIfAborted();
      check();
      await fs.write(name, LyricTiming.serialize(draft));
      return label(name);
    } catch (error) {
      if (source.folder.kind === "browser" && ["NotAllowedError", "SecurityError", "NotSupportedError", "TypeError", "NoModificationAllowedError"].includes(error.name)) {
        return prompt("Use the Windows file helper", "Select the source folder in the Windows picker to finish saving.", [
          ["Locate folder", () => exportFile(uri, draft, signal, destination, check, true, true)],
        ], [], signal);
      }
      throw error;
    }
  }

  return { chooseImport, exportFile, remember, prompt };
})();
