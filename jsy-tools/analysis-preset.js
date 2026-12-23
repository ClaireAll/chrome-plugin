(() => {
  const triggerSelector = "div[title].box-border.cursor-pointer";
  let enabled = false;
  let current;
  let pendingScroll;
  let frame;
  let seen = new WeakSet();

  // Host elements retain their first fiber after React commits an alternate tree.
  function ancestors(element) {
    const key = Object.keys(element).find(key => key.startsWith("__reactFiber$"));
    const path = [];
    let node = element[key];
    while (node?.return) {
      path.push(node);
      node = node.return;
    }
    const result = [];
    let parent = node?.stateNode?.current;
    for (const old of path.reverse()) {
      let child = parent?.child;
      while (child && child !== old && child !== old.alternate) child = child.sibling;
      if (!child) return [];
      result.push(child);
      parent = child;
    }
    return result.reverse();
  }

  function nestedProps(element, predicate) {
    if (!element?.props) return;
    if (predicate(element.props)) return element.props;
    for (const child of [element.props.children].flat()) {
      const props = nestedProps(child, predicate);
      if (props) return props;
    }
  }

  function pickerProps(path) {
    return path.find(node => node.memoizedProps?.onVisibleChange &&
      nestedProps(node.memoizedProps.content, props => props.onSelectSpace))?.memoizedProps;
  }

  function projectPath(nodes, id) {
    for (const node of nodes) {
      if (node.disabled) continue;
      if (node.key === id) return [node];
      const children = projectPath(node.children || [], id);
      if (children) return [node, ...children];
    }
  }

  function stop() {
    if (!current) return;
    const { controller } = current;
    current = undefined;
    controller.abort();
  }

  function advance() {
    const task = current;
    const { trigger, source } = task;
    if (!trigger.isConnected || !trigger.getClientRects().length) { stop(); return; }
    const picker = pickerProps(ancestors(trigger));
    if (!picker || picker.visible) { stop(); return; }
    if (task.loading) return;
    const tree = nestedProps(picker.content, props => props.onLoadData && props.treeData);
    const branch = tree && projectPath(tree.treeData, source.projectId);
    if (!branch) return;
    const project = branch.at(-1);
    task.loading = true;
    tree.onExpand(branch.map(node => node.key));
    Promise.resolve(tree.onLoadData(project)).then(() => {
      if (current !== task || !trigger.isConnected) return;
      const matches = (project.children || []).filter(node => node.isLeaf && !node.disabled && task.previewName && node.name === task.previewName);
      if (matches.length === 1) tree.onSelect([matches[0].key], { node: matches[0] });
      pendingScroll = { trigger, key: project.key };
      stop();
    }).catch(() => { if (current === task) stop(); });
  }

  function scan() {
    frame = 0;
    if (current) { advance(); return; }
    if (pendingScroll) {
      const { trigger, key } = pendingScroll;
      if (!trigger.isConnected) pendingScroll = undefined;
      else {
        const picker = pickerProps(ancestors(trigger));
        const tree = picker?.visible && nestedProps(picker.content, props => props.onLoadData && props.treeData);
        if (tree?.expandedKeys.includes(key)) {
          for (const holder of document.querySelectorAll(".keep-leaf-switcher-visible .x-virtual-list-holder")) {
            const path = ancestors(holder);
            if (!holder.getClientRects().length || !path.some(node => node.memoizedProps?.onSelect === tree.onSelect)) continue;
            const list = path.find(node => node.memoizedProps?.itemKey && node.ref?.current?.scrollTo);
            if (!list) continue;
            pendingScroll = undefined;
            list.ref.current.scrollTo({ key, align: "top" });
            break;
          }
        }
      }
    }
    if (!document.querySelector('[data-test-id="project-excel-preview"]')) return;
    for (const trigger of document.querySelectorAll(triggerSelector)) {
      if (seen.has(trigger) || !trigger.getClientRects().length) continue;
      const path = ancestors(trigger);
      const preview = path.find(node => node.memoizedProps?.["data-test-id"] === "project-excel-preview");
      const source = [preview?.memoizedProps.children].flat().find(child => child?.props?.onReplaceAnalysis && child.props.onAppendAnalysis)?.props;
      if (!source?.workspaceId || !path.some(node => node.memoizedProps?.entryFrom === "project-edit" &&
          node.memoizedProps.projectId === source.projectId) ||
          !path.some(node => node.memoizedProps?.analysisType !== undefined && node.memoizedProps.onSelect)) continue;
      const picker = pickerProps(path);
      if (!picker || picker.visible) continue;
      const cache = path.find(node => node.memoizedProps?.value?.getQueryData)?.memoizedProps.value;
      const project = cache?.getQueryData(["useEditProject", source.projectId])?.data;
      if (project?.workspaceId !== source.workspaceId) continue;
      seen.add(trigger);
      const controller = new AbortController();
      const previewName = source.displayName || source.source.name;
      current = { trigger, source, previewName, controller, loading: false };
      // The host opens this picker on click, including keyboard-generated clicks.
      trigger.addEventListener("click", () => stop(), { capture: true, signal: controller.signal });
      // Leave the picker usable if the native space/project list fails to load.
      // The closed popover can receive new React props without a DOM mutation.
      const poll = setInterval(advance, 100);
      const timeout = setTimeout(stop, 15000);
      controller.signal.addEventListener("abort", () => {
        clearInterval(poll);
        clearTimeout(timeout);
      }, { once: true });
      nestedProps(picker.content, props => props.onSelectSpace).onSelectSpace({
        id: source.workspaceId, name: project.parent?.name ?? ""
      });
      break;
    }
  }
  const observer = new MutationObserver(schedule);
  function schedule() {
    if (!frame) frame = requestAnimationFrame(scan);
  }
  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== "jsy-tools" ||
        event.data.type !== "settings" || typeof event.data.analysisPresetEnabled !== "boolean" ||
        enabled === event.data.analysisPresetEnabled) return;
    enabled = event.data.analysisPresetEnabled;
    if (enabled) {
      observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "title"] });
      schedule();
    } else {
      observer.disconnect();
      cancelAnimationFrame(frame);
      frame = 0;
      stop();
      pendingScroll = undefined;
      seen = new WeakSet();
    }
  });
  window.postMessage({ channel: "jsy-tools", type: "ready" }, location.origin);
})();
