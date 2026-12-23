const saveStatus = document.querySelector("#save-status");
const isExtension = Boolean(globalThis.chrome?.storage?.local && globalThis.chrome?.runtime?.id);
const capabilities = [
  { key: "analysisPresetEnabled", input: document.querySelector("#analysis-preset-enabled"), state: document.querySelector("#analysis-preset-state") },
  { key: "localHarEnabled", input: document.querySelector("#local-har-enabled"), state: document.querySelector("#local-har-state") },
  { key: "harExportEnabled", input: document.querySelector("#har-export-enabled"), state: document.querySelector("#har-export-state") },
  { key: "groupBatchEnabled", input: document.querySelector("#group-batch-enabled"), state: document.querySelector("#group-batch-state") },
  { key: "quickUploadExcel", input: document.querySelector("#quick-upload"), state: document.querySelector("#feature-state") },
  { key: "recentActionsEnabled", input: document.querySelector("#recent-actions"), state: document.querySelector("#recent-state") },
  { key: "corpSearchEnabled", input: document.querySelector("#corp-search-enabled"), state: document.querySelector("#corp-search-state") },
  { key: "quickCopyEnabled", input: document.querySelector("#quick-copy-enabled"), state: document.querySelector("#quick-copy-state") },
  { key: "tabCloseEnabled", input: document.querySelector("#tab-close-enabled"), state: document.querySelector("#tab-close-state") },
  { key: "automationInlineEnabled", input: document.querySelector("#automation-inline-enabled"), state: document.querySelector("#automation-inline-state") },
  { key: "crossProjectReferenceEnabled", input: document.querySelector("#cross-project-reference-enabled"), state: document.querySelector("#cross-project-reference-state") },
  { key: "quickStepDeleteEnabled", input: document.querySelector("#quick-step-delete-enabled"), state: document.querySelector("#quick-step-delete-state") },
  { key: "quickStepApplyMode", input: document.querySelector("#quick-step-apply-mode"), state: document.querySelector("#quick-step-apply-state") },
];

function render(capability, enabled) {
  capability.input.checked = enabled;
  capability.state.textContent = enabled ? "已开启" : "已关闭";
}

if (isExtension) {
  const defaults = Object.fromEntries(capabilities.map(({ key }) => [key, false]));
  capabilities.forEach(capability => { capability.input.disabled = true; });
  chrome.storage.local.get(defaults).then(settings => {
    capabilities.forEach(capability => {
      render(capability, settings[capability.key] === true);
      capability.input.disabled = false;
    });
  }).catch(() => { saveStatus.textContent = "读取设置失败，请重新打开配置页"; });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    capabilities.forEach(capability => {
      if (capability.key in changes) render(capability, changes[capability.key].newValue === true);
    });
  });
} else {
  saveStatus.textContent = "外观预览 · 设置不写入插件";
}

capabilities.forEach(capability => {
  capability.input.addEventListener("change", async () => {
    const enabled = capability.input.checked;
    render(capability, enabled);
    if (!isExtension) return;
    capability.input.disabled = true;
    try {
      await chrome.storage.local.set({ [capability.key]: enabled });
      saveStatus.textContent = "设置已保存";
    } catch {
      render(capability, !enabled);
      saveStatus.textContent = "保存失败，请重试";
    } finally {
      capability.input.disabled = false;
    }
  });
});
