// Напоминания о сроках: что попадает в окно напоминаний.
// Правила — docs/spec-key-feature.md, раздел 7.3.
//
// Здесь только расчёт: нет DOM, localStorage, сети и «текущего времени».
// Сегодняшнюю дату передаёт вызывающий: в приложении — по часам браузера,
// в письме — по Астане.
//
// Работает в браузере (window.TechRegReminders), в Node (require) и в Deno
// (import ради побочного эффекта: globalThis.TechRegReminders).
//
// Серверной рассылке нужна точная копия этого файла:
// supabase/functions/send-reminders/reminders.js. После правки скопируйте её;
// совпадение проверяет tests/reminders/test_send.mjs.

(function (/** @type {any} */ root) {
  'use strict';

  // Настройки по умолчанию — всё включено. Имена как в таблице reminder_settings.
  // in_app и email на расчёт окна не влияют: их проверяют блок и рассылка.
  /** @type {Record<string, boolean>} */
  const DEFAULT_SETTINGS = Object.freeze({
    in_app: true,
    email: true,
    d3: true,
    d1: true,
    d0: true,
    overdue: true
  });

  /** @type {Record<string, number>} */

  const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 };

  // '2026-11-27' — настоящая календарная дата? ('2026-02-30' — нет)
  function isDate(/** @type {unknown} */ value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return false;
    }
    return addDays(value, 0) === value;
  }

  // Дата плюс число дней. Считается в UTC, чтобы пояс и перевод часов не влияли.
  function addDays(/** @type {string} */ date, /** @type {number} */ days) {
    const parts = date.split('-').map(Number);
    const shifted = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days));
    return shifted.toISOString().slice(0, 10);
  }

  function priorityRank(/** @type {string} */ priority) {
    return priority in PRIORITY_ORDER ? PRIORITY_ORDER[priority] : PRIORITY_ORDER.medium;
  }

  // Сначала ранний срок (у просроченных это самый старый), затем высокий приоритет.
  function byDeadlineThenPriority(/** @type {Task} */ a, /** @type {Task} */ b) {
    if (a.deadline !== b.deadline) {
      return a.deadline < b.deadline ? -1 : 1;
    }
    return priorityRank(a.priority) - priorityRank(b.priority);
  }

  // Нет настройки или она не задана — берётся значение по умолчанию (включено).
  function isEnabled(/** @type {ReminderSettings} */ settings, /** @type {string} */ key) {
    const value = settings ? settings[key] : undefined;
    return typeof value === 'boolean' ? value : DEFAULT_SETTINGS[key];
  }

  // tasks    — задачи приложения: { title, priority, deadline: 'ГГГГ-ММ-ДД' | '' | null, status }
  // settings — { d3, d1, d0, overdue }, можно не передавать
  // today    — 'ГГГГ-ММ-ДД'
  // Возвращает { overdue: [], today: [], soon: [] } — те же объекты задач, список не меняется.
  function getReminderGroups(/** @type {Task[]} */ tasks, /** @type {ReminderSettings} */ settings, /** @type {string} */ today) {
    if (!isDate(today)) {
      throw new Error('getReminderGroups: сегодняшняя дата должна быть в формате ГГГГ-ММ-ДД');
    }
    const tomorrow = addDays(today, 1);
    const inThreeDays = addDays(today, 3);
    /** @type {{ overdue: any[], today: any[], soon: any[] }} */
    const groups = { overdue: [], today: [], soon: [] };

    tasks.forEach(function (/** @type {Task} */ task) {
      if (task.status === 'done' || !isDate(task.deadline)) {
        return;
      }
      if (task.deadline < today) {
        if (isEnabled(settings, 'overdue')) groups.overdue.push(task);
      } else if (task.deadline === today) {
        if (isEnabled(settings, 'd0')) groups.today.push(task);
      } else if (task.deadline === tomorrow) {
        if (isEnabled(settings, 'd1')) groups.soon.push(task);
      } else if (task.deadline === inThreeDays) {
        if (isEnabled(settings, 'd3')) groups.soon.push(task);
      }
    });

    groups.overdue.sort(byDeadlineThenPriority);
    groups.today.sort(byDeadlineThenPriority);
    groups.soon.sort(byDeadlineThenPriority);
    return groups;
  }

  const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
    'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

  // '2026-11-28' → '28 ноября'; год добавляется, если он не такой, как сегодня.
  function formatDay(/** @type {string} */ date, /** @type {string} */ today) {
    const parts = date.split('-').map(Number);
    const text = parts[2] + ' ' + MONTHS[parts[1] - 1];
    return date.slice(0, 4) === today.slice(0, 4) ? text : text + ' ' + parts[0] + ' года';
  }

  // 1 день, 2 дня, 5 дней, 11 дней, 21 день
  function daysWord(/** @type {number} */ count) {
    const hundred = count % 100;
    const ten = count % 10;
    if (hundred > 10 && hundred < 20) return 'дней';
    if (ten === 1) return 'день';
    return ten > 1 && ten < 5 ? 'дня' : 'дней';
  }

  // Подпись задачи в блоке «Сроки рядом» (тексты — из макета).
  // deadline и today — 'ГГГГ-ММ-ДД'.
  function describeDeadline(/** @type {string} */ deadline, /** @type {string} */ today) {
    const days = Math.round((Date.parse(deadline) - Date.parse(today)) / 86400000);
    if (days < 0) {
      return 'Просрочено на ' + (-days) + ' ' + daysWord(-days) + ' · срок ' + formatDay(deadline, today);
    }
    if (days === 0) return 'Срок сегодня';
    if (days === 1) return 'Срок завтра · ' + formatDay(deadline, today);
    return 'Срок через ' + days + ' ' + daysWord(days) + ' · ' + formatDay(deadline, today);
  }

  // Разбирает сохранённые настройки гостя (строка JSON или null, если их нет).
  // Недостающие поля получают значение по умолчанию.
  // damaged = true, если строку или часть полей прочитать не удалось.
  function parseSettings(/** @type {string} */ raw) {
    const settings = Object.assign({}, DEFAULT_SETTINGS);
    if (raw === null || raw === undefined) {
      return { settings: settings, damaged: false };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return { settings: settings, damaged: true };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { settings: settings, damaged: true };
    }
    let damaged = false;
    Object.keys(DEFAULT_SETTINGS).forEach(function (key) {
      if (!Object.prototype.hasOwnProperty.call(parsed, key)) return;
      if (typeof parsed[key] === 'boolean') {
        settings[key] = parsed[key];
      } else {
        damaged = true;
      }
    });
    return { settings: settings, damaged: damaged };
  }

  // Что не так в настройках перед сохранением ('' — всё верно). Если хотя бы один
  // вид напоминаний включён, нужен хотя бы один срок. emailAvailable — доступны
  // ли письма (гостю нет).
  function getSettingsError(/** @type {ReminderSettings} */ settings, /** @type {boolean} */ emailAvailable) {
    const anyChannel = isEnabled(settings, 'in_app') ||
      (emailAvailable && isEnabled(settings, 'email'));
    const anyTerm = ['d3', 'd1', 'd0', 'overdue'].some(function (key) {
      return isEnabled(settings, key);
    });
    return anyChannel && !anyTerm ? 'Выберите хотя бы один срок или выключите напоминания.' : '';
  }

  const api = {
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    getReminderGroups: getReminderGroups,
    describeDeadline: describeDeadline,
    parseSettings: parseSettings,
    getSettingsError: getSettingsError
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.TechRegReminders = api;
  }
})(typeof globalThis === 'object' ? globalThis : this);
