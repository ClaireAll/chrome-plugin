(() => {
  let session;
  const settings = { harExportEnabled: false, localHarEnabled: false };

  function dismiss() {
    if (!session) return;
    const { dialog, controller } = session;
    session = undefined;
    controller.abort();
    dialog.close();
    dialog.remove();
  }

  function openPicker(filename, read, local) {
    dismiss();
    const controller = new AbortController();
    // Start reading inside the click listener: the recorder revokes its URL as soon as click() returns.
    const snapshot = read(controller.signal);
    const dialog = document.createElement("dialog");
    dialog.className = "jsy-har-picker";
    dialog.setAttribute("aria-labelledby", "jsy-har-title");
    dialog.innerHTML = `
      <header><h2 id="jsy-har-title">选择要导出的请求</h2><button type="button" aria-label="关闭">×</button></header>
      <input type="search" placeholder="搜索 URL" aria-label="搜索 URL" autofocus>
      <div class="jsy-har-list"><table><thead><tr>
        <th><input type="checkbox" aria-label="选择当前搜索结果" disabled></th>
        <th aria-sort="descending"><button type="button" class="jsy-har-sort" disabled>时间 <span aria-hidden="true">↓</span></button></th>
        <th>方法</th><th>URL <button type="button" class="jsy-har-add" aria-expanded="false" disabled>＋ 添加过滤</button>
          <form class="jsy-har-filter" hidden><input aria-label="要排除的完整 URL" placeholder="输入完整 URL" required><button>添加</button></form>
          <div class="jsy-har-exclusions"></div></th><th>状态码</th>
      </tr></thead><tbody></tbody></table><p role="status">正在读取请求…</p></div>
      <div class="jsy-har-resize" title="左右拖动调整弹窗宽度"></div>
      <footer><span>仅导出勾选的请求</span><button type="button">取消</button><button type="button" disabled>导出 HAR</button></footer>`;
    session = { dialog, controller, local };
    const close = dialog.querySelector("header button");
    const [cancel, save] = dialog.querySelectorAll("footer button");
    const sort = dialog.querySelector(".jsy-har-sort");
    const add = dialog.querySelector(".jsy-har-add");
    const form = dialog.querySelector(".jsy-har-filter");
    const address = form.querySelector("input");
    const chips = dialog.querySelector(".jsy-har-exclusions");
    const search = dialog.querySelector('input[type="search"]');
    const all = dialog.querySelector('thead input[type="checkbox"]');
    const body = dialog.querySelector("tbody");
    const status = dialog.querySelector('[role="status"]');
    const count = dialog.querySelector("footer span");
    function toggleEditor(open) {
      form.hidden = !open;
      add.setAttribute("aria-expanded", String(open));
      (open ? address : add).focus();
    }
    async function copyUrl(button, text) {
      clearTimeout(button._resetTimer);
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(text);
        else {
          // HTTP project pages do not expose the async Clipboard API.
          const field = document.createElement("textarea");
          field.value = text;
          dialog.append(field);
          try {
            field.select();
            if (!document.execCommand("copy")) throw new Error("copy");
          } finally {
            field.remove();
            button.focus({ preventScroll: true });
          }
        }
        button.textContent = "✓";
        button.title = "已复制";
      } catch {
        button.textContent = "!";
        button.title = "复制失败，请重试";
      }
      button._resetTimer = setTimeout(() => { button.textContent = "⧉"; button.title = "复制完整 URL"; }, 1200);
    }
    if (local) {
      dialog.querySelector("h2").textContent = "截取本地 HAR";
      const name = document.createElement("p");
      name.className = "jsy-har-filename";
      name.textContent = filename;
      search.before(name);
      save.textContent = "导出选中请求";
    }
    close.onclick = cancel.onclick = dismiss;
    dialog.oncancel = event => {
      event.preventDefault();
      if (!form.hidden) toggleEditor(false);
      else dismiss();
    };
    document.body.append(dialog);
    dialog.showModal();
    const titleBar = dialog.querySelector("header");
    function positionDialog(left, top) {
      const { width, height } = dialog.getBoundingClientRect();
      dialog.style.left = Math.max(0, Math.min(left, window.innerWidth - width)) + "px";
      dialog.style.top = Math.max(0, Math.min(top, window.innerHeight - height)) + "px";
    }
    titleBar.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0 || event.target.closest("button")) return;
      event.preventDefault();
      const start = dialog.getBoundingClientRect();
      titleBar.setPointerCapture(event.pointerId);
      titleBar.onpointermove = move => {
        if (move.pointerId !== event.pointerId) return;
        dialog.classList.add("jsy-har-moved");
        positionDialog(start.left + move.clientX - event.clientX, start.top + move.clientY - event.clientY);
      };
    };
    titleBar.onlostpointercapture = () => { titleBar.onpointermove = null; };
    function keepInView() {
      if (!dialog.classList.contains("jsy-har-moved")) return;
      const { left, top } = dialog.getBoundingClientRect();
      positionDialog(left, top);
    }
    window.addEventListener("resize", keepInView, { signal: controller.signal });
    const boundsObserver = new ResizeObserver(keepInView);
    boundsObserver.observe(dialog);
    controller.signal.addEventListener("abort", () => boundsObserver.disconnect(), { once: true });
    const resize = dialog.querySelector(".jsy-har-resize");
    resize.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = dialog.getBoundingClientRect().width;
      resize.setPointerCapture(event.pointerId);
      resize.onpointermove = move => {
        if (move.pointerId !== event.pointerId) return;
        const delta = move.clientX - startX;
        const width = dialog.classList.contains("jsy-har-moved")
          ? Math.min(window.innerWidth - dialog.getBoundingClientRect().left, startWidth + delta)
          : startWidth + 2 * delta;
        dialog.style.width = Math.max(0, width) + "px";
      };
    };
    resize.onlostpointercapture = () => { resize.onpointermove = null; };

    snapshot.then(({ log }) => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(log?.entries) || !log.entries.every(e =>
        typeof e?.request?.url === "string" && typeof e.request.method === "string" && e.response)) {
        throw new Error("缺少请求列表");
      }
      const selected = new Set();
      const excluded = new Set();
      add.disabled = false;
      add.onclick = () => toggleEditor(form.hidden);
      form.onsubmit = event => {
        event.preventDefault();
        const value = address.value.trim();
        if (!value) return;
        if (!excluded.has(value)) {
          excluded.add(value);
          const chip = document.createElement("button");
          chip.type = "button";
          chip.textContent = "× " + value;
          chip.title = chip.ariaLabel = "移除过滤：" + value;
          chip.onclick = () => {
            excluded.delete(value);
            chip.remove();
            add.focus();
            update();
          };
          chips.append(chip);
        }
        address.value = "";
        toggleEditor(false);
        update();
      };
      const undoStack = [];
      function changeSelection(indices, checked) {
        const changed = indices.filter(index => selected.has(index) !== checked);
        if (!changed.length) return;
        for (const index of changed) {
          if (checked) selected.add(index);
          else selected.delete(index);
        }
        undoStack.push({ indices: changed, checked });
        update();
      }
      window.addEventListener("keydown", event => {
        if (event.key === "Tab") {
          const last = save.disabled ? cancel : save;
          if (event.shiftKey && event.target === close) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && event.target === last) {
            event.preventDefault();
            close.focus();
          }
          return;
        }
        if (event.ctrlKey === event.metaKey || event.shiftKey || event.altKey ||
            (event.key.toLowerCase() !== "z" && event.code !== "KeyZ") || event.target === search || event.target === address) return;
        event.preventDefault();
        event.stopPropagation();
        const step = undoStack.pop();
        if (!step) return;
        for (const index of step.indices) {
          if (step.checked) selected.delete(index);
          else selected.add(index);
        }
        update();
      }, { capture: true, signal: controller.signal });
      const rows = log.entries.map((entry, index) => {
        const row = body.insertRow();
        const box = document.createElement("input");
        box.type = "checkbox";
        box.setAttribute("aria-label", `第 ${index + 1} 条：${entry.request.method} ${entry.request.url}`);
        row.insertCell().append(box);
        const started = new Date(entry.startedDateTime ?? NaN);
        row.insertCell().textContent = Number.isNaN(started.getTime()) ? "" : started.toLocaleTimeString("zh-CN", { hour12: false });
        row.insertCell().textContent = entry.request.method;
        const url = row.insertCell();
        url.title = entry.request.url;
        url.textContent = entry.request.url.replace(/^https?:\/\/[^/?#]+\/?/i, "/");
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "jsy-har-copy";
        copy.textContent = "⧉";
        copy.title = copy.ariaLabel = "复制完整 URL";
        copy.onclick = () => copyUrl(copy, entry.request.url);
        url.prepend(copy);
        const code = row.insertCell();
        code.textContent = entry.response.status;
        if (entry.response.status >= 400) code.className = "jsy-har-error";
        box.onchange = () => changeSelection([index], box.checked);
        return { row, box, index, time: started.getTime(), rawUrl: entry.request.url, url: entry.request.url.toLowerCase() };
      });
      function sortByTime(descending) {
        rows.sort((a, b) => {
          if (Number.isNaN(a.time)) return Number.isNaN(b.time) ? a.index - b.index : 1;
          if (Number.isNaN(b.time)) return -1;
          return (descending ? b.time - a.time : a.time - b.time) || a.index - b.index;
        });
        const fragment = document.createDocumentFragment();
        for (const { row } of rows) fragment.append(row);
        body.append(fragment);
        sort.parentElement.setAttribute("aria-sort", descending ? "descending" : "ascending");
        sort.firstElementChild.textContent = descending ? "↓" : "↑";
        sort.title = descending ? "最新在前，点击切换为最早在前" : "最早在前，点击切换为最新在前";
      }
      sortByTime(true);
      sort.disabled = rows.length < 2;
      sort.onclick = () => sortByTime(sort.parentElement.getAttribute("aria-sort") === "ascending");
      function update() {
        const query = search.value.trim().toLowerCase();
        let visible = 0, checked = 0, exportCount = 0;
        for (const item of rows) {
          const blocked = excluded.has(item.rawUrl);
          item.row.hidden = blocked || !item.url.includes(query);
          item.box.checked = selected.has(item.index);
          if (!blocked && item.box.checked) exportCount++;
          if (!item.row.hidden) {
            visible++;
            if (item.box.checked) checked++;
          }
        }
        all.disabled = !visible;
        all.checked = visible > 0 && visible === checked;
        all.indeterminate = checked > 0 && checked < visible;
        save.disabled = !exportCount;
        count.textContent = `可导出 ${exportCount} / ${rows.length} 条请求`;
        status.hidden = visible > 0;
        status.textContent = rows.length ? "没有匹配的请求" : "这份 HAR 没有记录请求";
      }
      all.onchange = () => changeSelection(rows.filter(item => !item.row.hidden).map(item => item.index), all.checked);
      search.oninput = update;
      const list = body.closest(".jsy-har-list");
      list.tabIndex = -1;
      const header = dialog.querySelector("thead");
      const marquee = document.createElement("div");
      marquee.className = "jsy-har-marquee";
      let drag;
      let suppressClick = false;
      body.onpointerdown = event => {
        if (event.pointerType !== "mouse" || event.button !== 0 || event.target.closest("button")) return;
        suppressClick = false;
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, scrollTop: list.scrollTop };
        event.target.setPointerCapture(event.pointerId);
      };
      function dragBounds(event) {
        const area = list.getBoundingClientRect();
        const top = header.getBoundingClientRect().bottom;
        const bottom = area.top + list.clientTop + list.clientHeight;
        const x = Math.max(area.left + list.clientLeft, Math.min(event.clientX, area.left + list.clientLeft + list.clientWidth));
        const y = Math.max(top, Math.min(event.clientY, bottom));
        const startY = drag.y + drag.scrollTop - list.scrollTop;
        return { left: Math.min(drag.x, x), right: Math.max(drag.x, x),
          top: Math.min(startY, y), bottom: Math.max(startY, y), visibleTop: top, visibleBottom: bottom };
      }
      body.onpointermove = event => {
        if (event.pointerId !== drag?.id) return;
        if (!marquee.isConnected) {
          if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
          dialog.append(marquee);
        }
        const rect = dragBounds(event);
        const top = Math.max(rect.top, rect.visibleTop);
        Object.assign(marquee.style, { left: rect.left + "px", top: top + "px",
          width: Math.max(1, rect.right - rect.left) + "px",
          height: Math.max(1, Math.min(rect.bottom, rect.visibleBottom) - top) + "px" });
      };
      body.onpointerup = event => {
        if (event.pointerId !== drag?.id) return;
        if (marquee.isConnected) {
          const rect = dragBounds(event);
          const hits = rows.filter(({ row }) => {
            if (row.hidden) return false;
            const r = row.getBoundingClientRect();
            return r.bottom > rect.top && r.top < rect.bottom && r.right > rect.left && r.left < rect.right;
          });
          const clear = hits.every(item => selected.has(item.index));
          changeSelection(hits.map(item => item.index), !clear);
          list.focus({ preventScroll: true });
          marquee.remove();
          suppressClick = true;
        }
        drag = undefined;
      };
      body.onlostpointercapture = () => { drag = undefined; marquee.remove(); };
      body.addEventListener("click", event => {
        if (suppressClick && event.detail) event.preventDefault();
        suppressClick = false;
      }, true);
      save.onclick = () => {
        // Page titles contain the original route. Omit pages and their optional entry links together.
        const entries = log.entries.filter((entry, i) => selected.has(i) && !excluded.has(entry.request.url)).map(({ pageref, ...entry }) => entry);
        const data = { log: { version: log.version, creator: log.creator, entries } };
        const link = document.createElement("a");
        const href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
        link.href = href;
        link.download = filename.replace(/\.har$/i, "") + "-selected.har";
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(href), 1000);
        dismiss();
      };
      update();
    }).catch(() => {
      if (controller.signal.aborted) return;
      body.replaceChildren();
      search.disabled = true;
      status.textContent = local ? "无法读取请求列表，请检查 HAR 文件格式。" : "无法读取这份 HAR，请取消后重新导出。";
    });
  }

  function onDownload(event) {
    const a = event.target;
    if (!(a instanceof HTMLAnchorElement) || !event.cancelable ||
        !/^fx-data-debug-\d{8}-\d{6}\.har$/.test(a.download) ||
        !a.href.startsWith("blob:" + location.origin + "/")) return;
    event.preventDefault();
    openPicker(a.download, signal => fetch(a.href, { signal }).then(response => response.json()), false);
  }
  function openLocal(file) {
    openPicker(file.name, () => file.text().then(JSON.parse), true);
  }
  function onDragOver(event) {
    // Chrome only exposes file names at drop time.
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  }
  function onDrop(event) {
    const files = event.dataTransfer?.files;
    if (files?.length !== 1 || !/\.har$/i.test(files[0].name)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openLocal(files[0]);
  }
  if (!globalThis.chrome?.storage) return;
  const optionsPage = location.protocol === "chrome-extension:";
  if (optionsPage) {
    const input = document.querySelector("#local-har-file");
    document.querySelector("#local-har-open").onclick = () => input.click();
    input.onchange = () => {
      if (input.files.length && settings.harExportEnabled && settings.localHarEnabled) openLocal(input.files[0]);
      input.value = "";
    };
  }
  function configure() {
    const enabled = settings.harExportEnabled;
    const local = enabled && settings.localHarEnabled;
    if (!optionsPage) {
      if (enabled) window.addEventListener("click", onDownload, true);
      else window.removeEventListener("click", onDownload, true);
      if (local) {
        window.addEventListener("dragover", onDragOver, false);
        window.addEventListener("drop", onDrop, true);
      } else {
        window.removeEventListener("dragover", onDragOver, false);
        window.removeEventListener("drop", onDrop, true);
      }
    }
    if (!enabled || (session?.local && !local)) dismiss();
  }
  const changed = new Set();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let dirty = false;
    for (const key of Object.keys(settings)) {
      if (!(key in changes)) continue;
      settings[key] = changes[key].newValue === true;
      changed.add(key);
      dirty = true;
    }
    if (dirty) configure();
  });
  chrome.storage.local.get(settings).then(saved => {
    for (const key of Object.keys(settings)) {
      if (!changed.has(key)) settings[key] = saved[key] === true;
    }
    configure();
  });
})();
