import { defaultConfig, validateConfig, type ReminderConfig } from "./config.js";
import { BizneoClient, NotAuthenticatedError } from "./client.js";
import { parseBizneoDate, type ParsedChrono } from "./parser/chrono.js";
import { t } from "./i18n.js";
import {
  evaluateReminders,
  getLocalDateString,
  minutesSinceMidnight,
  timeValue,
  type ReminderRule,
  type ReminderSnapshot
} from "./reminders.js";

const ALARM_NAME = "bizneo-reminder-check";
const STORAGE_KEY = "reminderConfig";
const STATE_KEY = "reminderRuntime";
const SCHEDULING_CACHE_MS = 15 * 60000;
const NOT_AUTHENTICATED_RULE = "notAuthenticated";

type NotificationKind = ReminderRule | typeof NOT_AUTHENTICATED_RULE;

interface RuntimeState {
  pauseStartedAt?: string;
  stoppedStartedAt?: string;
  breakDoneDate?: string;
  schedulingDate?: string;
  schedulingCheckedAt?: string;
  schedulingIsDayOff?: boolean;
  schedulingScheduledMinutes?: number;
  lastNotified?: Partial<Record<string, string>>;
  snoozedUntil?: Partial<Record<string, string>>;
  lastCheckAt?: string;
  lastStatus?: string;
  lastLoggedMinutes?: number;
  activeRules?: string[];
  lastError?: string;
}

interface CheckResult {
  ok: boolean;
  checkedAt: string;
  status?: string;
  loggedMinutes?: number;
  activeRules?: string[];
  chrono?: ParsedChrono;
  error?: string;
}

function ruleToAction(rule: ReminderRule): "checkIn" | "pause" | "resume" | "checkOut" | undefined {
  switch (rule) {
    case "morningStart":
    case "stoppedPending": return "checkIn";
    case "morningBreak": return "pause";
    case "pauseOverdue": return "resume";
    case "endOfDay":
    case "maximumWork": return "checkOut";
    default: return undefined;
  }
}

function actionButtonTitle(rule: ReminderRule): string {
  switch (rule) {
    case "morningStart":
    case "stoppedPending": return t("actionCheckIn");
    case "morningBreak": return t("actionPause");
    case "pauseOverdue": return t("actionResume");
    case "endOfDay":
    case "maximumWork": return t("actionCheckOut");
    default: return t("start");
  }
}

function parseNotificationRule(notificationId: string): NotificationKind | undefined {
  if (!notificationId.startsWith("bizneo-")) return undefined;
  const parts = notificationId.slice("bizneo-".length).split("-");
  return parts[0] as NotificationKind;
}

function getAllNotifications(): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    chrome.notifications.getAll(notifications => {
      resolve((notifications ?? {}) as Record<string, unknown>);
    });
  });
}

function clearNotification(notificationId: string): Promise<boolean> {
  return new Promise(resolve => {
    chrome.notifications.clear(notificationId, wasCleared => {
      resolve(Boolean(wasCleared));
    });
  });
}

function createNotification(notificationId: string, options: chrome.notifications.NotificationOptions<true>): Promise<string> {
  return new Promise(resolve => {
    chrome.notifications.create(notificationId, options, id => {
      resolve(id ?? notificationId);
    });
  });
}

async function clearNotificationsWithPrefix(prefix: string): Promise<void> {
  const all = await getAllNotifications();
  for (const id of Object.keys(all)) {
    if (id === prefix || id.startsWith(`${prefix}-`)) {
      await clearNotification(id);
    }
  }
}

async function loadConfig(): Promise<ReminderConfig> {
  const stored = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
  if (!stored) return defaultConfig();
  return validateConfig(stored);
}

async function loadRuntime(): Promise<RuntimeState> {
  return (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] ?? {};
}

async function checkReminders(force = false): Promise<CheckResult> {
  const config = await loadConfig();
  const checkedAt = new Date().toISOString();
  if (!config.tenant || !config.userId) {
    return { ok: false, checkedAt, error: t("configBeforeQuery") };
  }

  const runtime = await loadRuntime();
  try {
    const client = new BizneoClient(config);
    const chrono = await client.fetchChrono();
    const now = new Date();
    const todayStr = getLocalDateString(now, config.timeZone);
    const currentMinutes = minutesSinceMidnight(now, config.timeZone);
    const breakStart = timeValue(config.morningBreak.start);
    const breakEnd = timeValue(config.morningBreak.end);

    if (!chrono.isDayOff && chrono.status === "stopped" && (chrono.loggedMinutes ?? 0) === 0) {
      const cacheFresh = !force
        && runtime.schedulingDate === todayStr
        && Boolean(runtime.schedulingCheckedAt)
        && (now.getTime() - new Date(runtime.schedulingCheckedAt!).getTime()) < SCHEDULING_CACHE_MS;

      if (cacheFresh) {
        if (runtime.schedulingIsDayOff) {
          chrono.isDayOff = true;
        } else if (runtime.schedulingScheduledMinutes !== undefined && chrono.scheduledMinutes === undefined) {
          chrono.scheduledMinutes = runtime.schedulingScheduledMinutes;
        }
      } else {
        try {
          const scheduling = await client.fetchScheduling(todayStr);
          runtime.schedulingDate = todayStr;
          runtime.schedulingCheckedAt = now.toISOString();
          runtime.schedulingIsDayOff = scheduling.isDayOff;
          runtime.schedulingScheduledMinutes = scheduling.scheduledMinutes;
          if (scheduling.isDayOff) {
            chrono.isDayOff = true;
          } else if (scheduling.scheduledMinutes !== undefined && chrono.scheduledMinutes === undefined) {
            chrono.scheduledMinutes = scheduling.scheduledMinutes;
          }
        } catch (schedulingError) {
          if (schedulingError instanceof NotAuthenticatedError) {
            throw schedulingError;
          }
          console.warn("Failed to fetch Bizneo scheduling:", schedulingError);
        }
      }
    }

    if (chrono.status === "paused" && !runtime.pauseStartedAt) runtime.pauseStartedAt = now.toISOString();
    if (chrono.status !== "paused") delete runtime.pauseStartedAt;
    if (chrono.status === "stopped" && (chrono.loggedMinutes ?? 0) > 0) {
      if (!runtime.stoppedStartedAt) runtime.stoppedStartedAt = now.toISOString();
    } else {
      delete runtime.stoppedStartedAt;
    }

    // Mark midday break as done if paused within or around the break window
    if (chrono.status === "paused" && currentMinutes >= breakStart - 60 && currentMinutes <= breakEnd + 30) {
      runtime.breakDoneDate = todayStr;
    }

    let breakDoneToday = runtime.breakDoneDate === todayStr;

    // Detect if resumed working after a break (prior logged time + new segment started around/after break window)
    if (!breakDoneToday && chrono.status === "working" && chrono.startedAt && (chrono.loggedMinutes ?? 0) > 0) {
      const startedDate = parseBizneoDate(chrono.startedAt);
      if (startedDate) {
        const startedMinutes = minutesSinceMidnight(startedDate, config.timeZone);
        const elapsedMinutes = Math.max(0, (now.getTime() - startedDate.getTime()) / 60000);
        const priorLogged = (chrono.loggedMinutes ?? 0) - elapsedMinutes;
        if (priorLogged >= 15 && startedMinutes >= breakStart - 30 && startedMinutes <= breakEnd + 60) {
          breakDoneToday = true;
          runtime.breakDoneDate = todayStr;
        }
      }
    }

    const snapshot: ReminderSnapshot = {
      status: chrono.status,
      loggedMinutes: chrono.loggedMinutes ?? 0,
      scheduledMinutes: chrono.scheduledMinutes,
      isExceeded: chrono.isExceeded,
      isDayOff: chrono.isDayOff,
      pauseStartedAt: runtime.pauseStartedAt ? new Date(runtime.pauseStartedAt) : undefined,
      stoppedStartedAt: runtime.stoppedStartedAt ? new Date(runtime.stoppedStartedAt) : undefined,
      breakDoneToday
    };
    const active = evaluateReminders(config, snapshot, now);
    const nextNotifications = { ...runtime.lastNotified };
    const nextSnoozed = { ...runtime.snoozedUntil };

    for (const reminder of active) {
      const snoozedAt = nextSnoozed[reminder.rule];
      if (snoozedAt) {
        if (now.getTime() < new Date(snoozedAt).getTime()) {
          continue;
        }
        delete nextSnoozed[reminder.rule];
      }
      const last = nextNotifications[reminder.rule];
      const minIntervalMs = Math.max(10000, config.reminderIntervalSeconds * 1000 - 5000);
      const due = force || !last || (now.getTime() - new Date(last).getTime()) >= minIntervalMs;
      if (!due) continue;

      const actionTitle = actionButtonTitle(reminder.rule);
      const snoozeTitle = t("snoozeButton", String(config.snoozeMinutes));

      const prefix = `bizneo-${reminder.rule}`;
      await clearNotificationsWithPrefix(prefix);

      const notificationId = `${prefix}-${now.getTime()}`;
      await createNotification(notificationId, {
        type: "basic",
        iconUrl: "res/icons/icon.png",
        title: reminder.title,
        message: reminder.message,
        priority: 2,
        requireInteraction: true,
        buttons: [
          { title: actionTitle },
          { title: snoozeTitle }
        ]
      });
      nextNotifications[reminder.rule] = now.toISOString();
    }
    const activeRules = new Set<string>(active.map(reminder => reminder.rule));
    for (const rule of Object.keys(nextNotifications) as NotificationKind[]) {
      if (!activeRules.has(rule)) {
        delete nextNotifications[rule];
        delete nextSnoozed[rule];
        await clearNotificationsWithPrefix(`bizneo-${rule}`);
      }
    }
    const result: CheckResult = {
      ok: true,
      checkedAt: now.toISOString(),
      status: chrono.status,
      loggedMinutes: snapshot.loggedMinutes,
      activeRules: active.map(reminder => reminder.rule),
      chrono
    };
    await chrome.storage.local.set({ [STATE_KEY]: {
      pauseStartedAt: runtime.pauseStartedAt,
      stoppedStartedAt: runtime.stoppedStartedAt,
      breakDoneDate: runtime.breakDoneDate,
      schedulingDate: runtime.schedulingDate,
      schedulingCheckedAt: runtime.schedulingCheckedAt,
      schedulingIsDayOff: runtime.schedulingIsDayOff,
      schedulingScheduledMinutes: runtime.schedulingScheduledMinutes,
      lastNotified: nextNotifications,
      snoozedUntil: nextSnoozed,
      lastCheckAt: result.checkedAt,
      lastStatus: result.status,
      lastLoggedMinutes: result.loggedMinutes,
      activeRules: result.activeRules,
      lastError: undefined
    } });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const nextNotifications = { ...runtime.lastNotified };
    const nextSnoozed = { ...runtime.snoozedUntil };
    if (error instanceof NotAuthenticatedError) {
      const now = new Date();
      const snoozedAt = nextSnoozed[NOT_AUTHENTICATED_RULE];
      const isSnoozed = Boolean(snoozedAt && now.getTime() < new Date(snoozedAt).getTime());
      if (snoozedAt && !isSnoozed) {
        delete nextSnoozed[NOT_AUTHENTICATED_RULE];
      }
      if (!isSnoozed) {
        const last = nextNotifications[NOT_AUTHENTICATED_RULE];
        const minIntervalMs = Math.max(10000, config.reminderIntervalSeconds * 1000 - 5000);
        const due = force || !last || (now.getTime() - new Date(last).getTime()) >= minIntervalMs;
        if (due) {
          const prefix = `bizneo-${NOT_AUTHENTICATED_RULE}`;
          await clearNotificationsWithPrefix(prefix);
          await createNotification(`${prefix}-${now.getTime()}`, {
            type: "basic",
            iconUrl: "res/icons/icon.png",
            title: t("notAuthenticatedTitle"),
            message: t("notAuthenticatedMessage"),
            priority: 2,
            requireInteraction: true,
            buttons: [
              { title: t("openBizneo") },
              { title: t("snoozeButton", String(config.snoozeMinutes)) }
            ]
          });
          nextNotifications[NOT_AUTHENTICATED_RULE] = now.toISOString();
        }
      }
    }
    await chrome.storage.local.set({ [STATE_KEY]: {
      ...runtime,
      lastNotified: nextNotifications,
      snoozedUntil: nextSnoozed,
      lastCheckAt: checkedAt,
      lastError: message
    } });
    return { ok: false, checkedAt, error: message };
  }
}

async function schedule(): Promise<void> {
  const config = await loadConfig();
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: Math.max(0.5, config.reminderIntervalSeconds / 60) });
}

chrome.runtime.onInstalled.addListener(() => { void schedule(); });
chrome.runtime.onStartup.addListener(() => { void schedule(); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM_NAME) void checkReminders(); });

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  const rule = parseNotificationRule(notificationId);
  if (!rule) return;
  const config = await loadConfig();

  if (buttonIndex === 0) {
    if (rule === NOT_AUTHENTICATED_RULE) {
      if (config.tenant) {
        await chrome.tabs.create({ url: `https://${config.tenant}.bizneohr.com/` });
      }
      await chrome.notifications.clear(notificationId);
      return;
    }
    if (rule === "morningBreak") {
      const runtime = await loadRuntime();
      runtime.breakDoneDate = getLocalDateString(new Date(), config.timeZone);
      await chrome.storage.local.set({ [STATE_KEY]: runtime });
    }
    const action = ruleToAction(rule);
    if (action) {
      try {
        await new BizneoClient(config).performChrono(action);
      } catch (e) {
        console.error("Failed to perform chrono action from notification:", e);
      }
    }
    await chrome.notifications.clear(notificationId);
    void checkReminders();
  } else if (buttonIndex === 1) {
    const runtime = await loadRuntime();
    const snoozedUntil = { ...runtime.snoozedUntil };
    snoozedUntil[rule] = new Date(Date.now() + config.snoozeMinutes * 60000).toISOString();
    await chrome.storage.local.set({ [STATE_KEY]: { ...runtime, snoozedUntil } });
    await chrome.notifications.clear(notificationId);
  }
});

chrome.notifications.onClicked.addListener(async notificationId => {
  if (!notificationId.startsWith("bizneo-")) return;
  const config = await loadConfig();
  if (config.tenant) {
    await chrome.tabs.create({ url: `https://${config.tenant}.bizneohr.com/` });
  }
  await chrome.notifications.clear(notificationId);
});

chrome.runtime.onMessage.addListener((message: { type?: string; action?: string }, _sender, sendResponse) => {
  if (message.type === "check-now") {
    void checkReminders(true).then(sendResponse).catch(error => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message.type === "config-changed") {
    void schedule().then(() => sendResponse({ ok: true })).catch(error => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message.type === "chrono-action") {
    const action = message.action as "checkIn" | "pause" | "resume" | "checkOut" | undefined;
    if (!action) {
      sendResponse({ ok: false, error: t("invalidAction") });
      return false;
    }
    if (action === "pause") {
      void (async () => {
        const config = await loadConfig();
        const now = new Date();
        const curMins = minutesSinceMidnight(now, config.timeZone);
        const bStart = timeValue(config.morningBreak.start);
        const bEnd = timeValue(config.morningBreak.end);
        if (curMins >= bStart - 60 && curMins <= bEnd + 30) {
          const runtime = await loadRuntime();
          runtime.breakDoneDate = getLocalDateString(now, config.timeZone);
          await chrome.storage.local.set({ [STATE_KEY]: runtime });
        }
      })();
    }
    void loadConfig().then(config => new BizneoClient(config).performChrono(action))
      .then(chrono => sendResponse({ ok: true, chrono }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }
  return false;
});
