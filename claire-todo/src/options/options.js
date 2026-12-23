import { buildEChartsHeatmapOption, buildWeeklySummary, getWeekRange } from "../shared/weekly-summary.js";
import { MESSAGE_TYPES } from "../shared/messages.js";
import { normalizeCompletedData } from "../shared/domain.js";
import { getCompletedStatus } from "../shared/data-location.js";
import {
  createCompletedJsonFile,
  pickCompletedJsonFile,
  requestCompletedFilePermission
} from "../shared/completed-file-store.js";
import {
  BALL_SIZE_DEFAULT, BALL_SIZE_MAX, BALL_SIZE_MIN, COMPLETION_CATS_CONFLICT_MESSAGE, SETTINGS_CONFLICT_MESSAGE, sanitizeCompletionCats, sanitizeSettings
} from "../shared/settings.js";

const elements = {
  addColorPreset: document.getElementById("addColorPreset"),
  averageDailyCount: document.getElementById("averageDailyCount"),
  ballSize: document.getElementById("ballSize"),
  ballSizePreview: document.getElementById("ballSizePreview"),
  ballSizeValue: document.getElementById("ballSizeValue"),
  ballThemeColor: document.getElementById("ballThemeColor"),
  colorPresetList: document.getElementById("colorPresetList"),
  colorPresetError: document.getElementById("colorPresetError"),
  completedFileName: document.getElementById("completedFileName"),
  completedFileStatus: document.getElementById("completedFileStatus"),
  completedList: document.getElementById("completedList"),
  completedOperationError: document.getElementById("completedOperationError"),
  completedPermissionBadge: document.getElementById("completedPermissionBadge"),
  completedSearch: document.getElementById("completedSearch"),
  completionCatSection: document.getElementById("completionCatSection"),
  completionCatList: document.getElementById("completionCatList"),
  completionCatFiles: document.getElementById("completionCatFiles"),
  completionCatCount: document.getElementById("completionCatCount"),
  completionCatStatus: document.getElementById("completionCatStatus"),
  completionCatError: document.getElementById("completionCatError"),
  uploadCompletionCats: document.getElementById("uploadCompletionCats"),
  createCompletedFile: document.getElementById("createCompletedFile"),
  pickCompletedFile: document.getElementById("pickCompletedFile"),
  requestCompletedPermission: document.getElementById("requestCompletedPermission"),
  scheduledFrequencyButtons: document.querySelectorAll("[data-frequency]"),
  scheduledTaskForm: document.getElementById("scheduledTaskForm"),
  scheduledTaskError: document.getElementById("scheduledTaskError"),
  scheduledTaskFrequency: document.getElementById("scheduledTaskFrequency"),
  scheduledTaskList: document.getElementById("scheduledTaskList"),
  scheduledTaskMonthday: document.getElementById("scheduledTaskMonthday"),
  scheduledTaskMonthdayField: document.getElementById("scheduledTaskMonthdayField"),
  scheduledTaskText: document.getElementById("scheduledTaskText"),
  scheduledTaskTime: document.getElementById("scheduledTaskTime"),
  scheduledTaskWeekday: document.getElementById("scheduledTaskWeekday"),
  scheduledTaskWeekdayField: document.getElementById("scheduledTaskWeekdayField"),
  streakDays: document.getElementById("streakDays"),
  todayCompletedCount: document.getElementById("todayCompletedCount"),
  todayCompletedDelta: document.getElementById("todayCompletedDelta"),
  weekCompletedCount: document.getElementById("weekCompletedCount"),
  weekCompletionProgress: document.getElementById("weekCompletionProgress"),
  weekCompletionRate: document.getElementById("weekCompletionRate"),
  weeklyChart: document.getElementById("weeklyChart"),
  weeklyWeekSelect: document.getElementById("weeklyWeekSelect")
};

const WEEKDAY_LABELS = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const COMPLETION_CATS_RELOAD_MESSAGE = "小猫设置后台版本较旧，请在 chrome://extensions 中重新加载 claire-todo，再刷新此页面。";

let completedData = { completed: [] };
let completedDataRevision = 0;
let completedStatus = null;
let fileStatusReadError = "";
let completedMutationBusy = false;
let completedCacheError = "";
let completedCacheVersion = 0;
let completionCats = sanitizeCompletionCats();
let completionCatsRevision = 0;
let completionCatsReady = false;
let completionCatsBackendCompatible = false;
let completionCatsBusy = false;
let completionCatsStatusText = "加载中…";
let completionCatFocus = null;
let settingsCacheVersion = 0;
let settings = { ballSize: BALL_SIZE_DEFAULT, ballThemeColor: "#2563eb", colorPresets: [], recurringTasks: [] };
let chart = null;
let weeklyChartFrame = 0;
let selectedWeeklyStartKey = "";
const INITIAL_READ_TIMEOUT_MS = 5000;

function sendMessage(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, payload });
}

function readInitialStatus(read) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("读取状态超时")), INITIAL_READ_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve().then(read), deadline]).finally(() => clearTimeout(timer));
}

function createButton(label, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.className = className;
  button.addEventListener("click", onClick);
  return button;
}

function renderCompletedRecords() {
  const query = elements.completedSearch.value.trim().toLowerCase();
  const records = (completedData.completed || [])
    .map((record, recordIndex) => ({ ...record, recordIndex }))
    .filter((record) => String(record.text || "").toLowerCase().includes(query))
    .sort((left, right) => Date.parse(right.completedAt) - Date.parse(left.completedAt));

  elements.completedList.replaceChildren();

  if (!records.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = query ? "没有匹配的完成记录" : "暂无完成记录";
    elements.completedList.append(empty);
    return;
  }

  for (const record of records) {
    const row = document.createElement("div");
    row.className = "completed-row";
    const copy = document.createElement("div");
    copy.className = "completed-copy";
    const text = createCompletedTextElement(record.text);
    const tag = document.createElement("span");
    tag.className = "completed-tag";
    tag.style.setProperty("--completed-tag-color", getRecordAccentColor(record.recordIndex));
    tag.textContent = "完成";
    copy.append(text, tag);
    const durationText = formatCompletedDuration(record.durationMs);
    if (durationText) {
      const duration = document.createElement("span");
      duration.className = "completed-duration";
      duration.textContent = `用时 ${durationText}`;
      copy.append(duration);
    }
    const time = document.createElement("time");
    time.className = "completed-time";
    time.dateTime = record.completedAt;
    time.textContent = formatCompletedTime(record.completedAt);
    const { recordIndex, ...expectedRecord } = record;
    const expectedRevision = completedDataRevision;
    const deleteButton = createButton("删除", "icon-button completed-delete-button", async () => {
      await handleCompletedMutation(
        () => sendMessage(MESSAGE_TYPES.DELETE_COMPLETED_RECORD, { recordIndex, expectedRevision, expectedRecord }),
        "完成记录删除失败"
      );
    });
    deleteButton.title = "删除完成记录";
    deleteButton.setAttribute("aria-label", `删除完成记录 ${record.text}`);
    deleteButton.disabled = completedMutationBusy;
    row.append(copy, time, deleteButton);
    elements.completedList.append(row);
  }
}

// 根据完成记录文本创建只读文本或链接节点。
function createCompletedTextElement(value) {
  const parsedLink = parseCompletedRecordLink(value);
  if (!parsedLink) {
    const text = document.createElement("div");
    text.className = "completed-text";
    text.textContent = value;
    return text;
  }
  const link = document.createElement("a");
  link.className = "completed-text completed-link";
  link.href = parsedLink.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = parsedLink.label;
  link.textContent = parsedLink.label;
  return link;
}

// 解析完成记录里的 Markdown 链接或纯 URL。
function parseCompletedRecordLink(value) {
  const rawText = String(value || "").trim();
  const markdownMatch = rawText.match(/^\[([^\]\r\n]+)\]\((https?:\/\/[^\s<>"')]+)\)$/i);
  if (markdownMatch) {
    const label = markdownMatch[1].trim();
    const url = normalizeCompletedUrl(markdownMatch[2]);
    if (label && url) return { label, url };
  }
  const directUrl = normalizeCompletedUrl(rawText);
  if (directUrl) return { label: rawText, url: directUrl };
  return null;
}

// 校验完成记录链接，只允许普通网页协议。
function normalizeCompletedUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function renderColorPresets() {
  elements.colorPresetList.replaceChildren();
  const colorPresets = settings.colorPresets || [];
  const normalizedBallThemeColor = normalizePickerColor(settings.ballThemeColor || "#2563eb");
  const selectedColor = colorPresets.some((color) => normalizePickerColor(color) === normalizedBallThemeColor)
    ? normalizedBallThemeColor
    : normalizePickerColor(colorPresets[0] || normalizedBallThemeColor);
  for (const color of colorPresets) {
    const item = document.createElement("div");
    item.className = "color-preset-item";
    item.classList.toggle("is-selected", normalizePickerColor(color) === selectedColor);
    const swatch = document.createElement("input");
    swatch.type = "color";
    swatch.className = "color-swatch";
    swatch.value = normalizePickerColor(color);
    swatch.title = `编辑 ${color}`;
    swatch.setAttribute("aria-label", `编辑颜色 ${color}`);
    swatch.addEventListener("change", () => applyColorPreset(color, swatch.value));

    const deleteButton = createButton("x", "color-preset-delete", (event) => {
      event?.stopPropagation?.();
      deleteColorPreset(color);
    });
    deleteButton.title = `删除 ${color}`;
    deleteButton.setAttribute("aria-label", `删除颜色 ${color}`);
    item.append(swatch, deleteButton);
    elements.colorPresetList.append(item);
  }
}

function renderBallThemeColor() {
  const color = normalizePickerColor(settings.ballThemeColor || "#2563eb");
  elements.ballThemeColor.value = color;
  elements.ballSizePreview.style.setProperty("--preview-ball-theme", color);
}

// 渲染悬浮球大小设置和实时预览。
function renderBallSize(value = settings.ballSize) {
  const ballSize = normalizeBallSize(value);
  elements.ballSize.value = String(ballSize);
  elements.ballSizeValue.textContent = `${ballSize}px`;
  elements.ballSizePreview.style.setProperty("--preview-ball-size", `${ballSize}px`);
}

function renderCompletionCats() {
  const focusedControl = document.activeElement;
  const focusedId = completionCatFocus?.id || focusedControl?.dataset.completionCatId;
  const focusedAction = completionCatFocus?.action || focusedControl?.dataset.completionCatAction;
  const focusUpload = completionCatFocus?.upload;
  completionCatFocus = null;
  const cats = sanitizeCompletionCats(completionCats);
  elements.completionCatList.replaceChildren();
  for (const cat of cats) {
    const item = document.createElement("article");
    item.className = "completion-cat-item";
    item.classList.toggle("is-unselected", !cat.enabled);
    const choice = document.createElement("label");
    choice.className = "completion-cat-choice";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "completion-cat-checkbox";
    checkbox.checked = cat.enabled;
    checkbox.dataset.completionCatId = cat.id;
    checkbox.dataset.completionCatAction = "select";
    checkbox.setAttribute("aria-label", cat.name + "参与随机展示");
    checkbox.addEventListener("change", () => {
      const nextCats = sanitizeCompletionCats(completionCats)
        .map((entry) => entry.id === cat.id ? { ...entry, enabled: checkbox.checked } : entry);
      item.classList.toggle("is-unselected", !checkbox.checked);
      renderCompletionCatCount(nextCats);
      updateCompletionCats(nextCats);
    });
    const preview = document.createElement("img");
    preview.className = "completion-cat-preview";
    preview.alt = "";
    preview.src = cat.builtin
      ? chrome.runtime.getURL("assets/completion-cats/" + cat.id + ".gif")
      : cat.dataUrl;
    const name = document.createElement("span");
    name.className = "completion-cat-name";
    name.textContent = cat.name;
    name.title = cat.name;
    const meta = document.createElement("span");
    meta.className = "completion-cat-meta";
    meta.textContent = (cat.builtin ? "内置 · " : "自定义 · ") + (cat.type === "image/png" ? "PNG" : "GIF");
    choice.append(checkbox, preview, name, meta);
    item.append(choice);
    if (!cat.builtin) {
      const remove = createButton("删除", "completion-cat-delete", () => {
        updateCompletionCats(sanitizeCompletionCats(completionCats).filter((entry) => entry.id !== cat.id));
      });
      remove.setAttribute("aria-label", "删除自定义素材 " + cat.name);
      remove.dataset.completionCatId = cat.id;
      remove.dataset.completionCatAction = "delete";
      item.append(remove);
    }
    elements.completionCatList.append(item);
  }
  renderCompletionCatCount(cats);
  setCompletionCatsBusy(completionCatsBusy);
  if (focusedId) {
    const replacement = [...elements.completionCatList.querySelectorAll("[data-completion-cat-id]")]
      .find((control) => control.dataset.completionCatId === focusedId
        && control.dataset.completionCatAction === focusedAction);
    (replacement || elements.uploadCompletionCats).focus();
  } else if (focusUpload) {
    elements.uploadCompletionCats.focus();
  }
}

function renderCompletionCatCount(cats) {
  elements.completionCatCount.textContent = "已选 " + cats.filter((cat) => cat.enabled).length + " 张";
}

function setCompletionCatsBusy(busy, status = completionCatsStatusText) {
  if (busy && !completionCatsBusy) {
    const focused = document.activeElement;
    completionCatFocus = {
      id: focused?.dataset.completionCatId,
      action: focused?.dataset.completionCatAction,
      upload: focused === elements.uploadCompletionCats
    };
  }
  completionCatsBusy = busy;
  completionCatsStatusText = status;
  elements.completionCatSection.setAttribute("aria-busy", String(busy));
  elements.completionCatStatus.textContent = status;
  elements.uploadCompletionCats.disabled = busy || !completionCatsReady;
  elements.completionCatFiles.disabled = busy || !completionCatsReady;
  for (const control of elements.completionCatList.querySelectorAll("input, button")) {
    control.disabled = busy || !completionCatsReady;
  }
}

function showCompletionCatError(message = "") {
  elements.completionCatError.textContent = message;
  elements.completionCatError.hidden = !message;
}

function hasCompletionCatsSettings(value) {
  return Array.isArray(value?.completionCats)
    && Number.isSafeInteger(value.completionCatsRevision)
    && value.completionCatsRevision >= 0;
}

function requireCompletionCatsReload() {
  completionCatsBackendCompatible = false;
  completionCatsReady = false;
  completionCatsStatusText = "需重新加载插件";
  showCompletionCatError(COMPLETION_CATS_RELOAD_MESSAGE);
}

async function saveCompletionCats(nextCats) {
  const settingsVersion = settingsCacheVersion;
  const expectedRevision = completionCatsRevision;
  const result = await sendMessage(MESSAGE_TYPES.UPDATE_SETTINGS, {
    completionCats: nextCats,
    completionCatsRevision: expectedRevision
  });
  if (!result?.ok) {
    const message = result?.message || "无法保存素材设置";
    if (message === COMPLETION_CATS_CONFLICT_MESSAGE) {
      const latest = await sendMessage(MESSAGE_TYPES.GET_STATE).catch(() => null);
      completionCatsReady = Boolean(latest?.ok && hasCompletionCatsSettings(latest.settings));
      if (latest?.ok) {
        if (!hasCompletionCatsSettings(latest.settings)) {
          requireCompletionCatsReload();
          throw new Error(COMPLETION_CATS_RELOAD_MESSAGE);
        }
        completionCatsBackendCompatible = true;
        const latestSettings = sanitizeSettings(latest.settings);
        if (latestSettings.completionCatsRevision >= completionCatsRevision) {
          completionCats = latestSettings.completionCats;
          completionCatsRevision = latestSettings.completionCatsRevision;
        }
      }
    }
    throw new Error(message);
  }
  if (!hasCompletionCatsSettings(result.settings) || result.settings.completionCatsRevision <= expectedRevision) {
    requireCompletionCatsReload();
    throw new Error(COMPLETION_CATS_RELOAD_MESSAGE);
  }
  const savedSettings = sanitizeSettings(result.settings);
  if (savedSettings.completionCatsRevision >= completionCatsRevision) {
    completionCats = savedSettings.completionCats;
    completionCatsRevision = savedSettings.completionCatsRevision;
  }
  if (settingsVersion === settingsCacheVersion) settings = result.settings;
}

function completionCatSaveError(error) {
  const message = error?.message || "请稍后重试";
  if (message === COMPLETION_CATS_RELOAD_MESSAGE) return message;
  if (message === COMPLETION_CATS_CONFLICT_MESSAGE) {
    return message + (completionCatsReady ? "已加载最新配置，请重新操作。" : "请刷新页面后重试。");
  }
  if (/quota|QUOTA_BYTES|空间|配额/i.test(message)) {
    return "浏览器本地存储空间不足，请删除部分自定义素材或选择更小的文件。原有素材和勾选状态已保留。";
  }
  return "保存失败：" + message + "。原有素材和勾选状态已保留。";
}

async function updateCompletionCats(completionCats) {
  if (completionCatsBusy || !completionCatsReady) return;
  showCompletionCatError();
  setCompletionCatsBusy(true, "正在保存…");
  try {
    await saveCompletionCats(completionCats);
    completionCatsStatusText = "已自动保存";
  } catch (error) {
    completionCatsStatusText = completionCatsBackendCompatible ? "保存失败" : "需重新加载插件";
    showCompletionCatError(completionCatSaveError(error));
  } finally {
    completionCatsBusy = false;
    renderCompletionCats();
  }
}

async function uploadCompletionCatFiles(files) {
  if (!files.length || completionCatsBusy || !completionCatsReady) return;
  showCompletionCatError();
  setCompletionCatsBusy(true, "正在读取素材…");
  const addedCats = [];
  const errors = [];
  try {
    for (const file of files) {
      try {
        addedCats.push(await readCompletionCatFile(file));
      } catch (error) {
        errors.push(file.name + "：" + (error?.message || "无法读取此文件"));
      }
    }
    if (addedCats.length) {
      setCompletionCatsBusy(true, "正在保存…");
      await saveCompletionCats([...sanitizeCompletionCats(completionCats), ...addedCats]);
      completionCatsStatusText = "已自动保存";
    } else {
      completionCatsStatusText = "未上传素材";
    }
  } catch (error) {
    completionCatsStatusText = completionCatsBackendCompatible ? "保存失败" : "需重新加载插件";
    errors.push(completionCatSaveError(error));
  } finally {
    elements.completionCatFiles.value = "";
    completionCatsBusy = false;
    renderCompletionCats();
    showCompletionCatError(errors.join("；"));
  }
}

async function readCompletionCatFile(file) {
  const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const isPng = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => header[index] === byte);
  const gifHeader = String.fromCharCode(...header.slice(0, 6));
  const isJpegWithPngName = /\.png$/i.test(file.name) && header[0] === 255 && header[1] === 216 && header[2] === 255;
  const type = isPng || isJpegWithPngName ? "image/png" : gifHeader === "GIF87a" || gifHeader === "GIF89a" ? "image/gif" : "";
  if (!type) throw new Error("仅支持有效的 PNG 或 GIF 图片");
  const quotaBytes = chrome.storage.local.QUOTA_BYTES;
  if (!isJpegWithPngName && Number.isFinite(quotaBytes) && Math.ceil(file.size / 3) * 4 > quotaBytes) {
    throw new Error("文件超过浏览器本地存储容量，请选择更小的文件");
  }
  const blob = file.slice(0, file.size, isJpegWithPngName ? "image/jpeg" : type);
  const objectUrl = URL.createObjectURL(blob);
  let dataUrl;
  try {
    const image = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => image.naturalWidth > 0 && image.naturalHeight > 0
        ? resolve(image)
        : reject(new Error("图片无法解码，请更换文件"));
      image.onerror = () => reject(new Error("图片无法解码，请更换文件"));
      image.src = objectUrl;
    });
    if (isJpegWithPngName) {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("图片转换失败，请更换文件");
      context.drawImage(image, 0, 0);
      dataUrl = canvas.toDataURL("image/png");
      if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("图片转换失败，请更换文件");
    }
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  dataUrl ||= await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("文件读取失败，请重试"));
    reader.onabort = () => reject(new Error("文件读取已中断，请重试"));
    reader.readAsDataURL(blob);
  });
  if (Number.isFinite(quotaBytes) && dataUrl.length > quotaBytes) {
    throw new Error("文件超过浏览器本地存储容量，请选择更小的文件");
  }
  return {
    id: "custom-" + globalThis.crypto.randomUUID(),
    name: file.name,
    type,
    builtin: false,
    enabled: true,
    dataUrl
  };
}

function renderScheduledTasks() {
  const tasks = settings.recurringTasks || [];
  elements.scheduledTaskList.replaceChildren();
  if (!tasks.length) {
    const empty = document.createElement("p");
    empty.className = "scheduled-empty";
    empty.textContent = "暂无定时任务";
    elements.scheduledTaskList.append(empty);
    return;
  }

  for (const task of tasks) {
    const row = document.createElement("div");
    row.className = "scheduled-task-row";
    const copy = document.createElement("div");
    copy.className = "scheduled-task-copy";
    const text = document.createElement("div");
    text.className = "scheduled-task-text";
    text.textContent = task.text;
    const meta = document.createElement("div");
    meta.className = "scheduled-task-meta";
    meta.textContent = scheduledTaskMeta(task);
    copy.append(text, meta);
    const deleteButton = createButton("删除", "scheduled-task-delete", () => deleteScheduledTask(task.id));
    deleteButton.setAttribute("aria-label", `删除${task.text}`);
    row.append(copy, deleteButton);
    elements.scheduledTaskList.append(row);
  }
}

function renderStats() {
  const records = getValidCompletedRecords();
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);

  const todayCount = countRecordsOnDate(records, now);
  const yesterdayCount = countRecordsOnDate(records, yesterday);
  const delta = todayCount - yesterdayCount;
  const { start, end } = getWeekRange(now);
  const weekRecords = records.filter(({ date }) => date >= start && date <= end);
  const activeWorkdays = new Set(
    weekRecords
      .filter(({ date }) => date.getDay() >= 1 && date.getDay() <= 5)
      .map(({ date }) => localDateKey(date))
  );
  const activeRate = Math.min(100, Math.round((activeWorkdays.size / 5) * 100));

  elements.todayCompletedCount.textContent = String(todayCount);
  elements.todayCompletedDelta.textContent = delta > 0 ? `较昨日 +${delta}` : `较昨日 ${delta}`;
  elements.todayCompletedDelta.dataset.trend = delta > 0 ? "up" : delta < 0 ? "down" : "flat";
  elements.weekCompletedCount.textContent = String(weekRecords.length);
  elements.weekCompletionRate.textContent = `活跃率 ${activeRate}%`;
  elements.weekCompletionProgress.style.width = `${activeRate}%`;
  elements.streakDays.textContent = String(getCompletionStreak(records, now));
  elements.averageDailyCount.textContent = formatAverage(weekRecords.length / 7);
}

function scheduledTaskMeta(task) {
  if (task.type === "workday") return `工作日 ${task.time}`;
  if (task.type === "weekly") return `每周${WEEKDAY_LABELS[task.weekday] || ""} ${task.time}`;
  return `每月${task.monthDay}日 ${task.time}`;
}

function renderSettingsControls(forceField = "") {
  const active = document.activeElement;
  if (active !== elements.ballThemeColor) renderBallThemeColor();
  if (active !== elements.ballSize) renderBallSize();
  if (forceField === "colorPresets" || !elements.colorPresetList.contains(active)) renderColorPresets();
  renderScheduledTasks();
}

async function saveSettingsArray(field, values, errorElement) {
  const expectedSettings = { [field]: settings[field] || [] };
  const version = settingsCacheVersion;
  errorElement.hidden = true;
  errorElement.textContent = "";
  try {
    const result = await sendMessage(MESSAGE_TYPES.UPDATE_SETTINGS, { [field]: values, expectedSettings });
    if (!result?.ok) throw new Error(result?.message || "无法保存设置");
    if (version === settingsCacheVersion) settings = sanitizeSettings(result.settings || { ...settings, [field]: values });
    renderSettingsControls(field);
    return true;
  } catch (error) {
    const refreshVersion = settingsCacheVersion;
    const latest = await sendMessage(MESSAGE_TYPES.GET_STATE).catch(() => null);
    if (latest?.ok && refreshVersion === settingsCacheVersion) settings = sanitizeSettings(latest.settings);
    renderSettingsControls(field);
    errorElement.textContent = error?.message === SETTINGS_CONFLICT_MESSAGE
      ? SETTINGS_CONFLICT_MESSAGE + (latest?.ok ? "已加载最新设置，请重新操作。" : "请刷新页面后重试。")
      : "保存失败：" + (error?.message || "请稍后重试") + "。";
    errorElement.hidden = false;
    return false;
  }
}

async function updateColorPresets(colorPresets) {
  if (!await saveSettingsArray("colorPresets", colorPresets, elements.colorPresetError)) return;
  renderCompletedRecords();
  renderWeeklySummary();
}

async function updateBallThemeColor(color) {
  const ballThemeColor = normalizePickerColor(color);
  const version = settingsCacheVersion;
  const result = await sendMessage(MESSAGE_TYPES.UPDATE_SETTINGS, { ballThemeColor });
  if (!result.ok) return;
  if (version === settingsCacheVersion) settings = sanitizeSettings(result.settings || { ...settings, ballThemeColor });
  renderBallThemeColor();
  renderColorPresets();
}

// 保存悬浮球大小设置。
async function updateBallSize(value) {
  const ballSize = normalizeBallSize(value);
  const version = settingsCacheVersion;
  const result = await sendMessage(MESSAGE_TYPES.UPDATE_SETTINGS, { ballSize });
  if (!result.ok) return;
  if (version === settingsCacheVersion) settings = sanitizeSettings(result.settings || { ...settings, ballSize });
  renderBallSize();
}

function applyColorPreset(color, nextColor) {
  const normalizedColor = normalizePickerColor(nextColor);
  if (normalizedColor === color) return;
  const colorPresets = [...(settings.colorPresets || [])];
  const colorIndex = colorPresets.indexOf(color);
  if (colorIndex < 0) {
    elements.colorPresetError.textContent = SETTINGS_CONFLICT_MESSAGE + "请重新选择颜色。";
    elements.colorPresetError.hidden = false;
    renderColorPresets();
    return;
  }
  colorPresets[colorIndex] = normalizedColor;
  updateColorPresets(colorPresets);
}

function deleteColorPreset(color) {
  updateColorPresets(settings.colorPresets.filter((item) => item !== color));
}

async function addScheduledTask() {
  if (!elements.scheduledTaskForm.reportValidity()) return;
  const task = createScheduledTask();
  const recurringTasks = [...(settings.recurringTasks || []), task];
  if (!await saveSettingsArray("recurringTasks", recurringTasks, elements.scheduledTaskError)) return;
  resetScheduledTaskForm();
}

async function deleteScheduledTask(taskId) {
  const recurringTasks = (settings.recurringTasks || []).filter((task) => task.id !== taskId);
  await saveSettingsArray("recurringTasks", recurringTasks, elements.scheduledTaskError);
}

function createScheduledTask() {
  const type = elements.scheduledTaskFrequency.value;
  const task = {
    id: createScheduledTaskId(),
    type,
    text: elements.scheduledTaskText.value.trim(),
    time: elements.scheduledTaskTime.value
  };
  if (type === "weekly") return { ...task, weekday: Number(elements.scheduledTaskWeekday.value) };
  if (type === "monthly") return { ...task, monthDay: Number(elements.scheduledTaskMonthday.value) };
  return task;
}

function resetScheduledTaskForm() {
  elements.scheduledTaskForm.reset();
  elements.scheduledTaskTime.value = "09:00";
  renderScheduledTaskFrequencyFields();
}

function renderScheduledTaskFrequencyFields() {
  const type = elements.scheduledTaskFrequency.value;
  elements.scheduledTaskWeekdayField.hidden = type !== "weekly";
  elements.scheduledTaskMonthdayField.hidden = type !== "monthly";
  elements.scheduledTaskWeekday.disabled = type !== "weekly";
  elements.scheduledTaskMonthday.disabled = type !== "monthly";
  for (const button of elements.scheduledFrequencyButtons) {
    const active = button.dataset.frequency === type;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function createScheduledTaskId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function normalizePickerColor(color) {
  return /^#[0-9a-f]{6}$/i.test(color || "") ? color.toLowerCase() : "#ffffff";
}

// 将任意输入转换为设置页可展示的悬浮球尺寸。
function normalizeBallSize(value) {
  const size = Number(value);
  if (!Number.isFinite(size)) return BALL_SIZE_DEFAULT;
  return Math.round(Math.min(Math.max(size, BALL_SIZE_MIN), BALL_SIZE_MAX));
}

function getRecordAccentColor(index) {
  const colors = (settings.colorPresets || []).map(normalizePickerColor).filter((color) => color !== "#ffffff");
  if (!colors.length) return "#2563eb";
  const color = colors[Math.abs(Number(index) || 0) % colors.length];
  return color;
}

function getValidCompletedRecords() {
  return (completedData.completed || [])
    .map((record) => ({ record, date: new Date(record?.completedAt) }))
    .filter(({ record, date }) => record?.text && !Number.isNaN(date.getTime()));
}

function countRecordsOnDate(records, date) {
  return records.filter((record) => isSameLocalDay(record.date, date)).length;
}

function getCompletionStreak(records, anchorDate) {
  const completedDays = new Set(records.map(({ date }) => localDateKey(date)));
  const cursor = new Date(anchorDate);
  cursor.setHours(0, 0, 0, 0);
  if (!completedDays.has(localDateKey(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
    if (!completedDays.has(localDateKey(cursor))) return 0;
  }

  let streak = 0;
  while (completedDays.has(localDateKey(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

function isSameLocalDay(left, right) {
  return localDateKey(left) === localDateKey(right);
}

function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatCompletedTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameLocalDay(date, now)) return `今天 ${time}`;
  if (isSameLocalDay(date, yesterday)) return `昨天 ${time}`;
  return `${date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })} ${time}`;
}

function formatAverage(value) {
  return value.toFixed(1).replace(/\.0$/, "");
}

// 将完成记录的毫秒用时格式化为短文本。
function formatCompletedDuration(durationMs) {
  const totalSeconds = Math.max(0, Math.floor(Number(durationMs) / 1000));
  if (!totalSeconds) return "";
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (totalMinutes > 0) return `${totalMinutes}m ${seconds}s`;
  return `${seconds}s`;
}

function randomColorPreset() {
  const bytes = new Uint8Array(3);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
    return `#${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }
  return `#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0")}`;
}

function populateMonthlyTaskDays() {
  if (elements.scheduledTaskMonthday.options.length) return;
  for (let day = 1; day <= 31; day += 1) {
    const option = document.createElement("option");
    option.value = String(day);
    option.textContent = `${day}日`;
    elements.scheduledTaskMonthday.append(option);
  }
}

function getWeeklySummaryOptions() {
  const weeks = new Map();
  for (const { date } of getValidCompletedRecords()) {
    const { start, end } = getWeekRange(date);
    const key = localDateKey(start);
    const option = weeks.get(key) || {
      count: 0,
      end: new Date(end),
      key,
      start: new Date(start)
    };
    option.count += 1;
    weeks.set(key, option);
  }
  return [...weeks.values()].sort((left, right) => right.start - left.start);
}

function renderWeeklyWeekSelect(weekOptions) {
  elements.weeklyWeekSelect.replaceChildren();
  if (!weekOptions.length) {
    selectedWeeklyStartKey = "";
    elements.weeklyWeekSelect.disabled = true;
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "暂无有数据的周";
    elements.weeklyWeekSelect.append(option);
    return null;
  }

  elements.weeklyWeekSelect.disabled = false;
  const currentWeekKey = localDateKey(getWeekRange(new Date()).start);
  const hasSelectedWeek = weekOptions.some((option) => option.key === selectedWeeklyStartKey);
  if (!hasSelectedWeek) {
    selectedWeeklyStartKey = weekOptions.some((option) => option.key === currentWeekKey)
      ? currentWeekKey
      : weekOptions[0].key;
  }

  for (const week of weekOptions) {
    const option = document.createElement("option");
    option.value = week.key;
    option.textContent = formatWeekOptionLabel(week);
    elements.weeklyWeekSelect.append(option);
  }
  elements.weeklyWeekSelect.value = selectedWeeklyStartKey;
  return weekOptions.find((option) => option.key === selectedWeeklyStartKey) || weekOptions[0];
}

function formatWeekOptionLabel(week) {
  return `${formatMonthDay(week.start)}-${formatMonthDay(week.end)}（${week.count}条）`;
}

function formatMonthDay(date) {
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function renderWeeklySummary() {
  const selectedWeek = renderWeeklyWeekSelect(getWeeklySummaryOptions());
  const weeklyRecords = withCompletedRecordColors(completedData.completed);
  const summary = selectedWeek
    ? buildWeeklySummary(weeklyRecords, selectedWeek.start)
    : buildWeeklySummary([], new Date());
  elements.weeklyChart.style.height = `${Math.max(288, summary.chartHeight)}px`;
  if (!summary.hours.length) {
    chart?.dispose();
    chart = null;
    elements.weeklyChart.classList.add("weekly-chart-empty");
    elements.weeklyChart.textContent = selectedWeek ? "这一周没有完成记录" : "暂无完成记录";
    return;
  }
  elements.weeklyChart.classList.remove("weekly-chart-empty");
  if (!globalThis.echarts) {
    elements.weeklyChart.textContent = "图表组件不可用";
    return;
  }
  if (!chart) elements.weeklyChart.textContent = "";
  chart ||= globalThis.echarts.init(elements.weeklyChart);
  chart.setOption(buildEChartsHeatmapOption(summary), true);
  resizeWeeklyChart();
}

function withCompletedRecordColors(records) {
  return (Array.isArray(records) ? records : []).map((record, recordIndex) => ({
    ...record,
    color: getRecordAccentColor(recordIndex)
  }));
}

async function refreshCompletedData(statusOverride = "") {
  const version = completedCacheVersion;
  const result = await sendMessage(MESSAGE_TYPES.READ_COMPLETED_DATA).catch((error) => ({
    ok: false,
    message: error?.message || "无法读取完成记录文件"
  }));
  if (!result.ok) {
    elements.completedFileStatus.textContent = statusOverride || completedFileErrorText(result.message || "未绑定完成记录文件");
    if (completedCacheError) elements.completedFileStatus.textContent += " · " + completedCacheError;
  } else {
    completedCacheError = "";
    if (version === completedCacheVersion) applyCompletedData(result.data, result.revision ?? 0);
    if (version === completedCacheVersion && result.fileName) completedStatus = { ...completedStatus, fileName: result.fileName };
    if (version === completedCacheVersion && result.storage) completedStatus = {
      ...completedStatus,
      storage: result.storage,
      fileSyncError: result.fileSyncError || ""
    };
    updateCompletedFileCard(statusOverride || formatFileUpdatedAt(completedData)
      || (result.storage === "browser" ? "暂无完成记录" : "已读取完成记录文件"));
    return;
  }
  renderCompletedRecords();
  renderStats();
  renderWeeklySummary();
}

function showCompletedOperationError(message = "") {
  elements.completedOperationError.textContent = message;
  elements.completedOperationError.hidden = !message;
}

async function handleCompletedMutation(operation, fallbackMessage) {
  if (completedMutationBusy) return;
  showCompletedOperationError();
  completedMutationBusy = true;
  renderCompletedRecords();
  try {
    const result = await operation();
    if (result?.ok) {
      await refreshCompletedData();
      return;
    }
    showCompletedOperationError(result?.message || fallbackMessage);
    await refreshCompletedData();
  } catch (error) {
    showCompletedOperationError(error?.message || fallbackMessage);
    await refreshCompletedData();
  } finally {
    completedMutationBusy = false;
    renderCompletedRecords();
  }
}

async function showCompletedFileResult(result) {
  if (result.ok) {
    applyCompletedStatus(result);
    if (result.data) applyCompletedData(result.data, result.revision ?? completedDataRevision);
    await refreshCompletedData();
    return;
  }
  if (result.reason === "picker_cancelled") return;
  const recoveryText = completedFileRecoveryText(result.reason, false);
  if (recoveryText) {
    elements.completedFileStatus.textContent = recoveryText;
    return;
  }
  elements.completedFileStatus.textContent = result.message || "Completed JSON file operation failed";
}

async function refreshState() {
  applyCompletedData(completedData);
  const cachedDataReady = refreshCachedCompletedData();
  void refreshLocalFileStatus();
  const settingsVersion = settingsCacheVersion;
  const state = await readInitialStatus(() => sendMessage(MESSAGE_TYPES.GET_STATE)).catch(() => ({ ok: false }));
  if (state.ok) {
    if (settingsVersion === settingsCacheVersion) settings = sanitizeSettings(state.settings);
    if (hasCompletionCatsSettings(state.settings)) {
      completionCatsBackendCompatible = true;
      const initialSettings = sanitizeSettings(state.settings);
      if (initialSettings.completionCatsRevision >= completionCatsRevision) {
        completionCats = initialSettings.completionCats;
        completionCatsRevision = initialSettings.completionCatsRevision;
      }
      completionCatsReady = true;
      completionCatsStatusText = "已自动保存";
    } else {
      requireCompletionCatsReload();
    }
  }
  if (!state.ok) {
    completionCatsStatusText = "加载失败";
    showCompletionCatError("无法读取素材设置，请刷新页面后重试。");
  }
  renderBallThemeColor();
  renderBallSize();
  renderColorPresets();
  renderScheduledTasks();
  renderCompletionCats();
  await cachedDataReady;
  await refreshCompletedData();
}

async function refreshLocalFileStatus() {
  const showUnavailable = () => {
    if (completedStatus?.bound !== undefined) return;
    fileStatusReadError = "暂时无法读取文件状态，可刷新设置页重试。";
    updateCompletedFileCard();
  };
  const timer = setTimeout(showUnavailable, INITIAL_READ_TIMEOUT_MS);
  try {
    const status = await getCompletedStatus();
    if (status.ok === false) throw new Error(status.message);
    if (completedStatus?.bound === undefined) applyCompletedStatus(status);
  } catch {
    showUnavailable();
  } finally {
    clearTimeout(timer);
  }
}

async function refreshCachedCompletedData() {
  const version = completedCacheVersion;
  try {
    const result = await chrome.storage.local.get("todoCompletedBrowserState");
    if (version !== completedCacheVersion) return;
    applyCachedCompletedState(result.todoCompletedBrowserState);
  } catch {
    if (version !== completedCacheVersion) return;
    completedCacheError = "无法读取浏览器完成记录缓存，已有记录未被修改。请刷新页面重试。";
    updateCompletedFileCard();
  }
}

function applyCachedCompletedState(saved) {
  if (saved && (!saved.data || !Array.isArray(saved.data.completed))) {
    throw new Error("完成记录缓存格式无效");
  }
  completedCacheError = "";
  applyCompletedData(normalizeCompletedData(saved?.data), saved?.revision ?? 0);
  if (saved?.storage) completedStatus = {
    ...completedStatus,
    storage: saved.storage,
    fileSyncError: saved.fileSyncError || ""
  };
}

function applyCompletedStatus(status) {
  if (status?.storage) completedStatus = { ...completedStatus, storage: status.storage };
  if (status?.bound === false) {
    fileStatusReadError = "";
    completedStatus = { storage: completedStatus?.storage, ...status, fileName: "", permission: "" };
    updateCompletedFileCard();
    return;
  }
  if (!status?.fileName) {
    updateCompletedFileCard();
    return;
  }
  fileStatusReadError = "";
  completedStatus = {
    fileName: status.fileName,
    permission: status.permission || completedStatus?.permission || "",
    storage: status.storage || completedStatus?.storage,
    bound: status.bound !== false,
    fileSyncError: status.fileSyncError || ""
  };
  updateCompletedFileCard();
}

function applyCompletedData(data, revision = completedDataRevision) {
  completedData = data && Array.isArray(data.completed) ? data : { completed: [] };
  completedDataRevision = Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
  renderCompletedRecords();
  renderStats();
  renderWeeklySummary();
}

function completedFileStatusText(fileName) {
  const name = fileName || completedStatus?.fileName;
  if (!name) return "";
  return completedStatus?.permission && completedStatus.fileName === name
    ? `${name} (${completedStatus.permission})`
    : name;
}

function completedFileErrorText(message) {
  const status = completedFileStatusText();
  return status ? `${status} - ${message}` : message;
}

// 根据文件失败原因给出恢复步骤，避免把格式或磁盘错误误报为权限问题。
function completedFileRecoveryText(reason, hasFile) {
  switch (reason) {
    case "permission_denied":
      return hasFile
        ? "记录已保存在浏览器，JSON 文件缺少读写权限。请点击“重新授权”，允许后会自动同步。"
        : "未获得所选文件的读写权限，请重新选择文件并允许读写。记录仍保存在浏览器中。";
    case "missing_file":
      return "记录已保存在浏览器。需要文件备份时，请先选择或新建 JSON 文件。";
    case "parse_error":
      return "JSON 文件格式无效，请更换为有效的完成记录文件。原文件未被覆盖，记录仍保存在浏览器中。";
    case "write_error":
      return "JSON 文件写入失败，请检查磁盘空间和文件是否被占用。记录仍保存在浏览器中。";
    case "bind_error":
      return "文件绑定失败，请重新选择文件。记录仍保存在浏览器中。";
    case "unsupported":
      return "当前浏览器不支持本地文件选择，可继续使用浏览器保存完成记录。";
    case "file_unavailable":
      return "JSON 文件暂不可用，请重新选择文件。记录仍保存在浏览器中。";
    default:
      return "";
  }
}

function updateCompletedFileCard(detail = "") {
  const reason = completedStatus?.fileSyncError || "";
  const hasFile = Boolean(completedStatus?.fileName) && completedStatus?.bound !== false && reason !== "missing_file";
  const permission = hasFile ? completedStatus.permission : "";
  const granted = permission === "granted";
  elements.pickCompletedFile.textContent = hasFile ? "更换文件" : "选择文件";
  elements.requestCompletedPermission.textContent = hasFile && !granted ? "重新授权" : "权限管理";
  elements.requestCompletedPermission.disabled = !hasFile;
  elements.requestCompletedPermission.title = hasFile ? "管理 JSON 文件读写权限" : "请先选择或新建 JSON 文件";
  if (completedStatus?.storage === "browser") {
    elements.completedFileName.textContent = "浏览器本地存储";
    elements.completedPermissionBadge.textContent = "本地保存";
    elements.completedPermissionBadge.dataset.state = "granted";
    const recoveryText = completedFileRecoveryText(reason || (completedStatus.bound === false ? "missing_file" : ""), hasFile);
    elements.completedFileStatus.textContent = fileStatusReadError || recoveryText || (detail
      ? `浏览器本地保存 · ${detail}`
      : "当前保存位置：浏览器本地（JSON 文件可选）");
    if (completedCacheError) elements.completedFileStatus.textContent += " · " + completedCacheError;
    return;
  }
  elements.completedFileName.textContent = hasFile ? completedStatus.fileName : "todo-completed.json";
  elements.completedPermissionBadge.textContent = granted ? "已授权" : permission || "未授权";
  elements.completedPermissionBadge.dataset.state = granted ? "granted" : "pending";
  elements.completedFileStatus.textContent = fileStatusReadError || detail || (hasFile ? "已绑定完成记录文件" : "请先选择或新建 JSON 文件。");
  if (completedCacheError) elements.completedFileStatus.textContent += " · " + completedCacheError;
}

function formatFileUpdatedAt(data) {
  const latest = (data?.completed || [])
    .map((record) => new Date(record?.completedAt))
    .filter((date) => !Number.isNaN(date.getTime()))
    .sort((left, right) => right - left)[0];
  if (!latest) return "";
  return `最后更新：${latest.toLocaleString("zh-CN", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  })}`;
}

function resizeWeeklyChart() {
  if (!chart) return;
  if (weeklyChartFrame) globalThis.cancelAnimationFrame(weeklyChartFrame);
  weeklyChartFrame = globalThis.requestAnimationFrame(() => {
    weeklyChartFrame = 0;
    chart?.resize();
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.todoCompletedBrowserState) {
    completedCacheVersion += 1;
    try {
      applyCachedCompletedState(changes.todoCompletedBrowserState.newValue);
    } catch {
      completedCacheError = "无法读取浏览器完成记录缓存，已有记录未被修改。请刷新页面重试。";
    }
    updateCompletedFileCard();
  }
  if (!changes.todoSettings) return;
  settingsCacheVersion += 1;
  const nextSettings = sanitizeSettings(changes.todoSettings.newValue);
  const previousColorPresets = settings.colorPresets;
  settings = nextSettings;
  renderSettingsControls();
  if (JSON.stringify(previousColorPresets) !== JSON.stringify(settings.colorPresets)) {
    renderCompletedRecords();
    renderWeeklySummary();
  }
  if (!completionCatsBackendCompatible) return;
  if (!hasCompletionCatsSettings(changes.todoSettings.newValue)) {
    requireCompletionCatsReload();
    if (!completionCatsBusy) renderCompletionCats();
    return;
  }
  if (changes.todoSettings.newValue && nextSettings.completionCatsRevision <= completionCatsRevision) return;
  completionCats = nextSettings.completionCats;
  completionCatsRevision = nextSettings.completionCatsRevision;
  completionCatsReady = true;
  if (!completionCatsBusy) {
    completionCatsStatusText = "已自动保存";
    renderCompletionCats();
  }
});

elements.uploadCompletionCats.addEventListener("click", () => {
  if (!completionCatsBusy && completionCatsReady) elements.completionCatFiles.click();
});
elements.completionCatFiles.addEventListener("change", () => {
  uploadCompletionCatFiles([...elements.completionCatFiles.files]);
});

elements.completedSearch.addEventListener("input", renderCompletedRecords);
elements.weeklyWeekSelect.addEventListener("change", () => {
  selectedWeeklyStartKey = elements.weeklyWeekSelect.value;
  renderWeeklySummary();
});
elements.pickCompletedFile.addEventListener("click", async () => {
  const result = await pickCompletedJsonFile();
  await showCompletedFileResult(result);
});
elements.createCompletedFile.addEventListener("click", async () => {
  const result = await createCompletedJsonFile();
  await showCompletedFileResult(result);
});
elements.requestCompletedPermission.addEventListener("click", async () => {
  const result = await requestCompletedFilePermission();
  if (result.ok) {
    applyCompletedStatus(result);
    await refreshCompletedData();
  }
  else {
    completedStatus = { ...completedStatus, storage: "browser", fileSyncError: result.reason };
    updateCompletedFileCard();
    if (!completedFileRecoveryText(result.reason, Boolean(completedStatus.fileName))) {
      elements.completedFileStatus.textContent = result.message || "授权失败，可继续使用浏览器保存完成记录";
    }
  }
});
elements.addColorPreset.addEventListener("click", () => {
  updateColorPresets([...(settings.colorPresets || []), randomColorPreset()]);
});
elements.ballThemeColor.addEventListener("change", () => {
  updateBallThemeColor(elements.ballThemeColor.value);
});
elements.ballSize.addEventListener("input", () => {
  renderBallSize(elements.ballSize.value);
});
elements.ballSize.addEventListener("change", () => {
  updateBallSize(elements.ballSize.value);
});
elements.scheduledTaskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  addScheduledTask();
});
elements.scheduledTaskFrequency.addEventListener("change", renderScheduledTaskFrequencyFields);
for (const button of elements.scheduledFrequencyButtons) {
  button.addEventListener("click", () => {
    elements.scheduledTaskFrequency.value = button.dataset.frequency;
    renderScheduledTaskFrequencyFields();
  });
}
globalThis.addEventListener("resize", resizeWeeklyChart);

populateMonthlyTaskDays();
renderScheduledTaskFrequencyFields();
refreshState();
