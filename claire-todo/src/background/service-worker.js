import {
  addTodoItem,
  clearTodoReminder,
  deleteTodoItem,
  finishDueTodoCountdowns,
  getTodoCountdownDeadline,
  getTodoTimerElapsedMs,
  markTodoReminded,
  pauseRunningTodoTimers,
  reorderTodoItems,
  setTodoReminder,
  toggleFocusedTodoTimer,
  toggleTodoTimer,
  touchRunningTodoTimer,
  updateTodoColor,
  updateTodoText
} from "../shared/domain.js";
import * as completedDataLocation from "../shared/data-location.js";
import { failure, MESSAGE_TYPES, success } from "../shared/messages.js";
import { alarmNameForTodo, isReminderOnTime, todoIdFromAlarmName } from "../shared/reminder-schedule.js";
import { loadTodoItems, loadTodoState, saveSettings, saveTodoItems } from "../shared/storage.js";
import { SETTINGS_CONFLICT_MESSAGE } from "../shared/settings.js";

const RECURRING_ALARM_PREFIX = "todo-recurring:";
const COUNTDOWN_ALARM_PREFIX = "todo-countdown:";
const COUNTDOWN_SESSION_KEY = "todoCountdownSession";

let completedStoreOverride = null;
let mutationQueue = Promise.resolve();
let settingsQueue = Promise.resolve();
let completedSync = null;
let completedSyncRequested = false;
let completedSyncInitialized = false;

if (globalThis.chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse(failure("runtime_error", error?.message || "Operation failed")));
    return true;
  });
}

if (globalThis.chrome?.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    handleAlarm(alarm).catch(() => {});
  });
}

if (globalThis.chrome?.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener(() => {});
}

if (globalThis.chrome?.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    enqueueMutation(pauseRunningTimersOnStartup).catch(() => {});
    scheduleRecurringTasks().catch(() => {});
  });
}

if (globalThis.chrome?.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    scheduleRecurringTasks().catch(() => {});
  });
}

export function __setCompletedStoreForTest(store) {
  completedStoreOverride = store;
}

export async function handleMessage(message = {}, sender) {
  // Local cat settings must not wait for optional completed-file synchronization.
  if (isCompletionCatSettingsMessage(message)) return handleMessageNow(message, sender);
  if (isMutationMessage(message.type)) {
    const result = enqueueMutation(() => handleMessageNow(message, sender));
    if (isCompletedDataMessage(message.type)) result.then((response) => {
      if (response?.ok) requestCompletedSync();
    }, () => {});
    return result;
  }
  return handleMessageNow(message, sender);
}

async function handleMessageNow(message = {}, sender) {
  const payload = message.payload || {};

  switch (message.type) {
    case MESSAGE_TYPES.GET_STATE: {
      if (!completedSyncInitialized) requestCompletedSync();
      return success(await loadTodoState());
    }
    case MESSAGE_TYPES.ADD_TODO:
      return saveItems(addTodoItem(await loadTodoItems(), payload.text, await loadSettingsForTodo()));
    case MESSAGE_TYPES.UPDATE_TODO_TEXT:
      return saveItems(updateTodoText(await loadTodoItems(), payload.id, payload.text));
    case MESSAGE_TYPES.UPDATE_TODO_COLOR:
      return saveItems(updateTodoColor(await loadTodoItems(), payload.id, payload.color, await loadSettingsForTodo()));
    case MESSAGE_TYPES.UPDATE_TODO_REMINDER:
      return updateReminder(payload);
    case MESSAGE_TYPES.CLEAR_TODO_REMINDER:
      return clearReminder(payload.id);
    case MESSAGE_TYPES.TOGGLE_TODO_TIMER:
      return toggleTimer(payload);
    case MESSAGE_TYPES.TOGGLE_FOCUSED_TODO_TIMER:
      return toggleFocusedTimer(payload);
    case MESSAGE_TYPES.TOUCH_TODO_TIMER:
      return touchTimer(payload);
    case MESSAGE_TYPES.DELETE_TODO:
      return deleteTodo(payload.id);
    case MESSAGE_TYPES.REORDER_TODOS:
      return saveItems(reorderTodoItems(await loadTodoItems(), payload.sourceId, payload.targetId, payload.position));
    case MESSAGE_TYPES.COMPLETE_TODO:
      return completeTodo(payload);
    case MESSAGE_TYPES.UPDATE_SETTINGS:
      return updateSettings(payload);
    case MESSAGE_TYPES.OPEN_OPTIONS:
      await chrome.runtime.openOptionsPage();
      return success();
    case MESSAGE_TYPES.GET_COMPLETED_STATUS:
      return completedStore().getCompletedStatus();
    case MESSAGE_TYPES.READ_COMPLETED_DATA:
      return completedStore().readCompletedData();
    case MESSAGE_TYPES.WRITE_COMPLETED_DATA:
      return completedStore().writeCompletedData(payload.data);
    case MESSAGE_TYPES.UPDATE_COMPLETED_RECORD:
      return completedStore().updateCompletedRecord(payload.recordIndex, payload.text);
    case MESSAGE_TYPES.DELETE_COMPLETED_RECORD:
      return completedStore().deleteCompletedRecordAt(payload.recordIndex, {
        expectedRevision: payload.expectedRevision,
        expectedRecord: payload.expectedRecord
      });
    default:
      return failure("unknown_message", "Unsupported todo message");
  }
}

export async function handleAlarm(alarm, handledAt = new Date().toISOString()) {
  return enqueueMutation(() => handleAlarmNow(alarm, handledAt));
}

async function handleAlarmNow(alarm, handledAt) {
  if (alarm?.name?.startsWith(COUNTDOWN_ALARM_PREFIX)) {
    const items = await loadTodoItems();
    const id = alarm.name.slice(COUNTDOWN_ALARM_PREFIX.length);
    const deadline = getTodoCountdownDeadline(items.find((item) => item.id === id));
    if (deadline && deadline === alarm.scheduledTime && Date.parse(handledAt) >= deadline) {
      // Restored alarms can fire before onStartup gets a chance to pause timers.
      const session = await chrome.storage.session.get(COUNTDOWN_SESSION_KEY);
      const next = session[COUNTDOWN_SESSION_KEY]
        ? finishDueTodoCountdowns(items, handledAt)
        : pauseRunningTodoTimers(items, handledAt, { useLastTick: true });
      await saveTimerChanges(items, next);
    }
    return;
  }
  const recurringTaskId = recurringTaskIdFromAlarmName(alarm?.name);
  if (recurringTaskId) return handleRecurringTaskAlarm(recurringTaskId, alarm, handledAt);

  const id = todoIdFromAlarmName(alarm?.name);
  if (!id) return;

  const items = await loadTodoItems();
  const item = items.find((todo) => todo.id === id);
  if (!item?.reminderAt || item.reminded) return;
  if (alarm?.scheduledTime !== Date.parse(item.reminderAt)) return;
  if (isLateReminder(item.reminderAt, handledAt)) {
    await saveTodoItems(markTodoReminded(items, id, handledAt));
    return;
  }
  if (!isReminderOnTime(item.reminderAt, handledAt)) return;

  await notifyTodo(item, alarm.name);
  await saveTodoItems(markTodoReminded(items, id, handledAt));
}

async function notifyTodo(item, name, countdown = false) {
  await notifyOpenPages(item, countdown);
  await chrome.notifications.create(name, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
    title: countdown ? "倒计时结束" : "Todo reminder",
    message: item.text
  });
}

async function notifyOpenPages(item, countdown) {
  if (!chrome.tabs?.query || !chrome.tabs?.sendMessage) return;
  try {
    const tabs = await chrome.tabs.query({});
    const message = {
      type: MESSAGE_TYPES.REMINDER_DUE,
      payload: { id: item.id, text: item.text, reminderAt: item.reminderAt, ...(countdown ? { countdown } : {}) }
    };
    await Promise.allSettled((Array.isArray(tabs) ? tabs : [])
      .filter((tab) => Number.isInteger(tab.id))
      .map((tab) => chrome.tabs.sendMessage(tab.id, message)));
  } catch {
    // Page prompts are helpful, but the system notification remains the reliable fallback.
  }
}

function completedStore() {
  return completedStoreOverride || completedDataLocation;
}

async function loadSettingsForTodo() {
  return (await loadTodoState()).settings;
}

async function saveItems(items) {
  return success({ items: await saveTodoItems(items) });
}

async function updateSettings(payload) {
  return enqueueSettings(async () => {
    // Array replacements from a page need its original value; internal alarm writes stay serialized above.
    if (["colorPresets", "recurringTasks"].some((key) => Object.hasOwn(payload || {}, key)
      && !Object.hasOwn(payload.expectedSettings || {}, key))) {
      return failure("settings_conflict", SETTINGS_CONFLICT_MESSAGE);
    }
    const settings = await saveSettings(payload);
    if (Object.hasOwn(payload || {}, "recurringTasks")) await syncRecurringTaskAlarms(settings.recurringTasks);
    return success({ settings });
  });
}

async function updateReminder(payload) {
  const items = setTodoReminder(await loadTodoItems(), payload.id, payload.reminderAt);
  const item = items.find((todo) => todo.id === payload.id);
  const result = await saveItems(items);
  if (item?.reminderAt) await chrome.alarms.create(alarmNameForTodo(payload.id), { when: Date.parse(item.reminderAt) });
  return result;
}

async function clearReminder(id) {
  const result = await saveItems(clearTodoReminder(await loadTodoItems(), id));
  await chrome.alarms.clear(alarmNameForTodo(id));
  return result;
}

// 切换指定待办的计时状态，并持久化最新列表。
async function toggleTimer(payload) {
  const { id, countdownDurationMs } = payload;
  const now = payload.now || new Date().toISOString();
  if (countdownDurationMs !== undefined && (!Number.isSafeInteger(countdownDurationMs)
    || countdownDurationMs < 0 || countdownDurationMs % 60000 !== 0
    || !Number.isFinite(new Date(Date.parse(now) + countdownDurationMs).getTime()))) {
    return failure("invalid_countdown", "请输入有效的分钟数。");
  }
  const items = await loadTodoItems();
  const settled = finishDueTodoCountdowns(items, now);
  const justFinished = settled.some((item, index) => item.id === id && item !== items[index]);
  return saveTimerChanges(items, justFinished ? settled : toggleTodoTimer(settled, id, now, countdownDurationMs));
}

// 切换悬浮球当前关注的计时任务。
async function toggleFocusedTimer(payload) {
  const now = payload.now || new Date().toISOString();
  const items = await loadTodoItems();
  const settled = finishDueTodoCountdowns(items, now);
  const justFinished = settled.some((item, index) => item !== items[index]);
  return saveTimerChanges(items, justFinished ? settled : toggleFocusedTodoTimer(settled, now));
}

// 记录运行中计时器的最后心跳时间，避免浏览器重启后继续累加关闭时长。
async function touchTimer(payload) {
  const now = payload.now || new Date().toISOString();
  const items = await loadTodoItems();
  return saveTimerChanges(items, touchRunningTodoTimer(finishDueTodoCountdowns(items, now), payload.id, now));
}

// 浏览器启动时把运行中的计时器恢复为暂停态。
async function pauseRunningTimersOnStartup() {
  const items = await loadTodoItems();
  const pausedItems = pauseRunningTodoTimers(items, new Date().toISOString(), { useLastTick: true });
  if (items.some((item) => item.timerState === "running")) await saveTimerChanges(items, pausedItems);
}

async function saveTimerChanges(items, nextItems) {
  const stopped = [];
  for (const [index, item] of items.entries()) {
    const next = nextItems[index];
    const previousDeadline = getTodoCountdownDeadline(item);
    const nextDeadline = getTodoCountdownDeadline(next);
    if (previousDeadline === nextDeadline) continue;
    const name = COUNTDOWN_ALARM_PREFIX + item.id;
    if (nextDeadline) {
      await chrome.storage.session.set({ [COUNTDOWN_SESSION_KEY]: true });
      await chrome.alarms.create(name, { when: nextDeadline });
    } else {
      stopped.push({ name, next });
    }
  }
  const result = await saveItems(nextItems);
  for (const { name, next } of stopped) {
    await chrome.alarms.clear(name);
    if (next.timerState === "finished") await notifyTodo(next, name, true);
  }
  return result;
}

async function deleteTodo(id) {
  const items = await loadTodoItems();
  const result = await saveItems(deleteTodoItem(items, id));
  await chrome.alarms.clear(alarmNameForTodo(id));
  if (getTodoCountdownDeadline(items.find((item) => item.id === id))) {
    await chrome.alarms.clear(COUNTDOWN_ALARM_PREFIX + id);
  }
  return result;
}

async function completeTodo(payload) {
  let items = await loadTodoItems();
  let item = items.find((todo) => todo.id === payload.id);
  if (!item) return failure("missing_todo", "Todo was not found");
  const deadline = getTodoCountdownDeadline(item);
  if (deadline && Date.parse(payload.completedAt) >= deadline) {
    items = (await saveTimerChanges(items, finishDueTodoCountdowns(items, payload.completedAt))).items;
    item = items.find((todo) => todo.id === payload.id);
  }

  let receipt = completionReceiptFor(item, payload.completedAt);
  const recovery = await completePriorMatchingPendingCompletions(items, item.id, receipt);
  if (!recovery.ok) return recovery;
  items = recovery.items;
  item = items.find((todo) => todo.id === payload.id);
  if (!item) return failure("missing_todo", "Todo was not found");

  receipt = completionReceiptFor(item, payload.completedAt);
  return completeTodoItem(items, item, receipt);
}

async function handleRecurringTaskAlarm(taskId, alarm, handledAt) {
  const state = await loadTodoState();
  const task = (state.settings.recurringTasks || []).find((item) => item.id === taskId);
  if (!task) {
    await chrome.alarms.clear(recurringTaskAlarmName(taskId));
    return;
  }

  const scheduledTime = Number(alarm?.scheduledTime);
  const occurrenceTime = Number.isFinite(scheduledTime) ? new Date(scheduledTime) : new Date(handledAt);
  const runKey = recurringTaskRunKey(task, occurrenceTime);
  const nextRecurringTasks = state.settings.recurringTasks.map((item) => (
    item.id === task.id ? { ...item, lastRunKey: runKey } : item
  ));

  if (task.lastRunKey !== runKey) {
    await saveTodoItems(addTodoItem(state.items, task.text, state.settings, handledAt));
  }

  const settings = await enqueueSettings(() => saveSettings({ recurringTasks: nextRecurringTasks }));
  const nextTask = (settings.recurringTasks || []).find((item) => item.id === task.id);
  if (nextTask) await scheduleRecurringTask(nextTask, new Date(occurrenceTime.getTime() + 1000));
}

async function scheduleRecurringTasks() {
  if (!chrome.alarms?.create) return;
  const state = await loadTodoState();
  await syncRecurringTaskAlarms(state.settings.recurringTasks);
}

async function syncRecurringTaskAlarms(recurringTasks = []) {
  if (!chrome.alarms?.getAll) return;
  const alarms = await chrome.alarms.getAll();
  await Promise.all((alarms || [])
    .filter((alarm) => String(alarm.name || "").startsWith(RECURRING_ALARM_PREFIX))
    .map((alarm) => chrome.alarms.clear(alarm.name)));
  await Promise.all((recurringTasks || []).map((task) => scheduleRecurringTask(task)));
}

async function scheduleRecurringTask(task, from = new Date()) {
  const nextTime = nextRecurringTaskTime(task, from);
  if (!nextTime) return;
  await chrome.alarms.create(recurringTaskAlarmName(task.id), { when: nextTime.getTime() });
}

function nextRecurringTaskTime(task, from = new Date()) {
  const [hour, minute] = String(task.time || "").split(":").map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (task.type === "workday") return nextWorkdayTaskTime(hour, minute, from);
  if (task.type === "weekly") return nextWeeklyTaskTime(Number(task.weekday), hour, minute, from);
  return nextMonthlyTaskTime(Number(task.monthDay), hour, minute, from);
}

function nextWorkdayTaskTime(hour, minute, from) {
  const candidate = new Date(from);
  candidate.setHours(hour, minute, 0, 0);
  if (candidate <= from) candidate.setDate(candidate.getDate() + 1);
  while (candidate.getDay() === 0 || candidate.getDay() === 6) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}

function nextWeeklyTaskTime(weekday, hour, minute, from) {
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) return null;
  const currentWeekday = from.getDay() === 0 ? 7 : from.getDay();
  const daysAhead = (weekday - currentWeekday + 7) % 7;
  const candidate = new Date(from);
  candidate.setDate(from.getDate() + daysAhead);
  candidate.setHours(hour, minute, 0, 0);
  if (candidate <= from) candidate.setDate(candidate.getDate() + 7);
  return candidate;
}

function nextMonthlyTaskTime(monthDay, hour, minute, from) {
  if (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31) return null;
  const candidate = monthlyCandidate(from.getFullYear(), from.getMonth(), monthDay, hour, minute);
  if (candidate > from) return candidate;
  return monthlyCandidate(from.getFullYear(), from.getMonth() + 1, monthDay, hour, minute);
}

function monthlyCandidate(year, month, monthDay, hour, minute) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(monthDay, lastDay), hour, minute, 0, 0);
}

function recurringTaskAlarmName(id) {
  return `${RECURRING_ALARM_PREFIX}${String(id || "")}`;
}

function recurringTaskIdFromAlarmName(name) {
  const text = String(name || "");
  return text.startsWith(RECURRING_ALARM_PREFIX) ? text.slice(RECURRING_ALARM_PREFIX.length) : "";
}

function recurringTaskRunKey(task, date) {
  const value = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const datePart = `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  return `${task.type}:${task.id}:${datePart}:${task.time}`;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

async function completeTodoItem(items, item, receipt) {
  let receiptItems = items;
  if (!receipt.appended) {
    if (!receipt.appendStarted || !Number.isInteger(receipt.matchingCountBefore)) {
      const countResult = await countCompletedRecords(receipt);
      if (!countResult.ok) return countResult;
      receipt = {
        ...receipt,
        appendStarted: true,
        matchingCountBefore: countResult.count
      };
      receiptItems = withCompletionReceipt(receiptItems, item.id, receipt);
      await saveTodoItems(receiptItems);
      const result = await completedStore().appendCompletedRecord(completedRecordFromReceipt(receipt));
      if (!result.ok) return result;
    } else {
      const countResult = await countCompletedRecords(receipt);
      if (!countResult.ok) return countResult;
      if (countResult.count <= receipt.matchingCountBefore) {
        const result = await completedStore().appendCompletedRecord(completedRecordFromReceipt(receipt));
        if (!result.ok) return result;
      }
    }

    receipt = { ...receipt, appendStarted: true, appended: true };
    receiptItems = withCompletionReceipt(receiptItems, item.id, receipt);
    await saveTodoItems(receiptItems);
  }

  await chrome.alarms.clear(alarmNameForTodo(item.id));
  if (getTodoCountdownDeadline(item)) await chrome.alarms.clear(COUNTDOWN_ALARM_PREFIX + item.id);
  return saveItems(deleteTodoItem(receiptItems, item.id));
}

async function completePriorMatchingPendingCompletions(items, targetId, targetReceipt) {
  let currentItems = items;
  while (true) {
    const pending = currentItems.find((todo) => todo.id !== targetId && isMatchingPendingCompletion(todo, targetReceipt));
    if (!pending) return success({ items: currentItems });

    const result = await completeTodoItem(currentItems, pending, completionReceiptFor(pending, pending.completionReceipt.completedAt));
    if (!result.ok) return result;
    currentItems = result.items;
  }
}

function enqueueMutation(operation) {
  const task = mutationQueue.then(operation, operation);
  mutationQueue = task.catch(() => {});
  return task;
}

function enqueueSettings(operation) {
  const task = settingsQueue.then(operation, operation);
  settingsQueue = task.catch(() => {});
  return task;
}

function requestCompletedSync() {
  if (completedStoreOverride) return;
  completedSyncInitialized = true;
  completedSyncRequested = true;
  if (completedSync) return;
  completedSync = (async () => {
    do {
      completedSyncRequested = false;
      const result = await completedDataLocation.syncCompletedData(enqueueMutation);
      if (!result.ok) {
        completedSyncRequested = false;
        break;
      }
    } while (completedSyncRequested);
  })().catch(() => { completedSyncRequested = false; }).finally(() => {
    completedSync = null;
    if (completedSyncRequested) requestCompletedSync();
  });
}

function isCompletedDataMessage(type) {
  return [
    MESSAGE_TYPES.COMPLETE_TODO,
    MESSAGE_TYPES.READ_COMPLETED_DATA,
    MESSAGE_TYPES.WRITE_COMPLETED_DATA,
    MESSAGE_TYPES.UPDATE_COMPLETED_RECORD,
    MESSAGE_TYPES.DELETE_COMPLETED_RECORD
  ].includes(type);
}

function isCompletionCatSettingsMessage(message) {
  const payload = message.payload;
  return message.type === MESSAGE_TYPES.UPDATE_SETTINGS
    && payload && typeof payload === "object"
    && Object.hasOwn(payload, "completionCats")
    && Object.keys(payload).every((key) => key === "completionCats" || key === "completionCatsRevision");
}

function isMutationMessage(type) {
  return new Set([
    MESSAGE_TYPES.ADD_TODO,
    MESSAGE_TYPES.UPDATE_TODO_TEXT,
    MESSAGE_TYPES.UPDATE_TODO_COLOR,
    MESSAGE_TYPES.UPDATE_TODO_REMINDER,
    MESSAGE_TYPES.CLEAR_TODO_REMINDER,
    MESSAGE_TYPES.TOGGLE_TODO_TIMER,
    MESSAGE_TYPES.TOGGLE_FOCUSED_TODO_TIMER,
    MESSAGE_TYPES.TOUCH_TODO_TIMER,
    MESSAGE_TYPES.DELETE_TODO,
    MESSAGE_TYPES.REORDER_TODOS,
    MESSAGE_TYPES.COMPLETE_TODO,
    MESSAGE_TYPES.UPDATE_SETTINGS,
    MESSAGE_TYPES.READ_COMPLETED_DATA,
    MESSAGE_TYPES.WRITE_COMPLETED_DATA,
    MESSAGE_TYPES.UPDATE_COMPLETED_RECORD,
    MESSAGE_TYPES.DELETE_COMPLETED_RECORD
  ]).has(type);
}

function completionReceiptFor(item, completedAt) {
  const existing = item.completionReceipt;
  if ((existing?.appendStarted || existing?.appended) && Number.isFinite(Date.parse(existing.completedAt))) {
    const durationMs = normalizeCompletionDuration(existing.durationMs);
    return {
      text: String(existing.text || item.text || "").trim(),
      completedAt: new Date(existing.completedAt).toISOString(),
      ...(durationMs > 0 ? { durationMs } : {}),
      appendStarted: existing.appendStarted === true || existing.appended === true,
      appended: existing.appended === true,
      matchingCountBefore: Number.isInteger(existing.matchingCountBefore) && existing.matchingCountBefore >= 0
        ? existing.matchingCountBefore
        : null
    };
  }
  const time = new Date(completedAt);
  const completedAtIso = Number.isNaN(time.getTime()) ? new Date().toISOString() : time.toISOString();
  const durationMs = normalizeCompletionDuration(getTodoTimerElapsedMs(item, completedAtIso));
  return {
    text: String(item.text || "").trim(),
    completedAt: completedAtIso,
    ...(durationMs > 0 ? { durationMs } : {}),
    appendStarted: false,
    appended: false,
    matchingCountBefore: null
  };
}

// 从完成回执生成最终写入 JSON 的记录。
function completedRecordFromReceipt(receipt) {
  return {
    text: receipt.text,
    completedAt: receipt.completedAt,
    ...(normalizeCompletionDuration(receipt.durationMs) > 0 ? { durationMs: normalizeCompletionDuration(receipt.durationMs) } : {})
  };
}

// 标准化完成记录中的计时时长。
function normalizeCompletionDuration(value) {
  const durationMs = Number(value);
  return Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs) : 0;
}

function withCompletionReceipt(items, id, receipt) {
  return items.map((todo) => todo.id === id ? { ...todo, completionReceipt: receipt } : todo);
}

function isMatchingPendingCompletion(item, targetReceipt) {
  if (!item?.completionReceipt?.appendStarted || item.completionReceipt.appended) return false;
  const receipt = completionReceiptFor(item, item.completionReceipt.completedAt);
  return receipt.text === targetReceipt.text && receipt.completedAt === targetReceipt.completedAt;
}

async function countCompletedRecords(receipt) {
  const store = completedStore();
  if (typeof store.readCompletedData !== "function") return { ok: true, count: 0 };
  const result = await store.readCompletedData();
  if (!result.ok) return result;
  const completed = Array.isArray(result.data?.completed) ? result.data.completed : [];
  return {
    ok: true,
    count: completed.filter((record) => record.text === receipt.text && record.completedAt === receipt.completedAt).length
  };
}

function isLateReminder(reminderAt, handledAt, graceMs = 120000) {
  const reminderTime = Date.parse(reminderAt);
  const handledTime = Date.parse(handledAt);
  return Number.isFinite(reminderTime) && Number.isFinite(handledTime) && handledTime - reminderTime > graceMs;
}
