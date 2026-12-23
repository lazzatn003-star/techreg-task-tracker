// TechReg Task Tracker — ежедневное письмо-сводка: сборка писем без сети.
// Правила — docs/spec-key-feature.md, разделы 6Б и 7.3.
//
// СТАТУС: развёрнута 27.11.2026. Тесты: tests/reminders/test_core.mjs (локально).
//
// Модуль не зависит от Deno, Supabase и почтового сервиса: он ничего не читает
// и не отправляет. Строки базы и расчёт окна напоминаний (reminders.js, тот же,
// что на странице) передаются параметрами.
//
// Главное правило: в письмо пользователя попадают только строки с его user_id.

export const MAX_TASKS = 20;

const ASTANA_OFFSET_MS = 5 * 60 * 60 * 1000; // UTC+5, без перехода на летнее время

// Календарная дата в Астане в момент now: 'ГГГГ-ММ-ДД'
export function astanaDate(now) {
  return new Date(now.getTime() + ASTANA_OFFSET_MS).toISOString().slice(0, 10);
}

// Раскладывает строки по user_id. Строка без user_id означает, что выборка
// сделана неверно: письма не собираются вовсе.
function groupByUser(rows, what) {
  const groups = new Map();
  for (const row of rows) {
    if (!row || typeof row.user_id !== 'string' || row.user_id === '') {
      throw new Error(`buildLetters: в выборке «${what}» есть строка без user_id`);
    }
    if (!groups.has(row.user_id)) groups.set(row.user_id, []);
    groups.get(row.user_id).push(row);
  }
  return groups;
}

// '1 просрочена, 1 на сегодня, 2 скоро' — только непустые части
function subjectFor(groups) {
  const parts = [];
  const overdue = groups.overdue.length;
  if (overdue) {
    const one = overdue % 10 === 1 && overdue % 100 !== 11;
    parts.push(`${overdue} ${one ? 'просрочена' : 'просрочено'}`);
  }
  if (groups.today.length) parts.push(`${groups.today.length} на сегодня`);
  if (groups.soon.length) parts.push(`${groups.soon.length} скоро`);
  return 'TechReg: ' + parts.join(', ');
}

// Название в одну строку: перенос строки в названии не должен ломать письмо
function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Первые MAX_TASKS задач по порядку групп и число не поместившихся
function sectionsFor(groups, today, rules) {
  let left = MAX_TASKS;
  let hidden = 0;
  const sections = [];
  for (const [key, title] of [['overdue', 'Просрочено'], ['today', 'Сегодня'], ['soon', 'Скоро']]) {
    const shown = groups[key].slice(0, left);
    left -= shown.length;
    hidden += groups[key].length - shown.length;
    if (shown.length) {
      sections.push({
        title,
        rows: shown.map((task) => ({
          name: oneLine(task.title),
          when: rules.describeDeadline(task.deadline, today)
        }))
      });
    }
  }
  return { sections, hidden };
}

const GREETING = 'Здравствуйте! Вот задачи, которым нужно внимание.';
const REASON = 'Вы получаете это письмо, потому что у вас включены напоминания.';

function textBody(sections, hidden, links) {
  const lines = [GREETING, ''];
  for (const section of sections) {
    lines.push(section.title);
    for (const row of section.rows) lines.push(`- ${row.name} — ${row.when}`);
    lines.push('');
  }
  if (hidden) lines.push(`и ещё ${hidden}`, '');
  lines.push(`Открыть TechReg: ${links.tasks}`, '', REASON,
    `Изменить или отключить: ${links.reminders}`);
  return lines.join('\n') + '\n';
}

function htmlBody(sections, hidden, links) {
  const blocks = sections.map((section) =>
    `<h2 style="font-size:16px;margin:20px 0 8px">${section.title}</h2>\n<ul style="padding-left:20px;margin:0">\n` +
    section.rows.map((row) =>
      `<li style="margin-bottom:8px"><strong>${escapeHtml(row.name)}</strong><br>` +
      `<span style="color:#5b6574">${escapeHtml(row.when)}</span></li>`
    ).join('\n') + '\n</ul>'
  );
  return [
    '<!doctype html>',
    '<html lang="ru"><body style="font-family:Segoe UI,Arial,sans-serif;color:#1f2937;line-height:1.5">',
    `<p>${GREETING}</p>`,
    ...blocks,
    hidden ? `<p>и ещё ${hidden}</p>` : '',
    `<p style="margin:24px 0"><a href="${escapeHtml(links.tasks)}" ` +
      'style="background:#2563eb;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none">Открыть TechReg</a></p>',
    `<p style="color:#5b6574;font-size:14px">${REASON} ` +
      `<a href="${escapeHtml(links.reminders)}">Изменить или отключить</a></p>`,
    '</body></html>'
  ].filter(Boolean).join('\n') + '\n';
}

// data:
//   users    — строки auth.users: { id, email }
//   settings — строки reminder_settings: { user_id, email, d3, d1, d0, overdue };
//              нет строки — всё включено
//   tasks    — строки tasks: { user_id, title, priority, deadline, status }
//   today    — дата по Астане, 'ГГГГ-ММ-ДД' (astanaDate)
//   siteUrl  — адрес сайта для ссылок в письме
// rules — { getReminderGroups, describeDeadline } из reminders.js
// Возвращает письма: [{ userId, to, subject, text, html, taskCount }].
// Кому напоминать нечего, у кого письма выключены или нет email, письма не получают.
export function buildLetters({ users, settings, tasks, today, siteUrl }, rules) {
  const tasksByUser = groupByUser(tasks, 'tasks');
  const settingsByUser = groupByUser(settings, 'reminder_settings');
  const links = {
    tasks: new URL('#tasks', siteUrl).href,
    reminders: new URL('#reminders', siteUrl).href
  };
  const letters = [];

  for (const user of users) {
    const to = typeof user.email === 'string' ? user.email.trim() : '';
    const own = (settingsByUser.get(user.id) || [])[0];
    if (to === '' || (own && own.email === false)) continue;

    const groups = rules.getReminderGroups(tasksByUser.get(user.id) || [], own, today);
    const taskCount = groups.overdue.length + groups.today.length + groups.soon.length;
    if (taskCount === 0) continue;

    const { sections, hidden } = sectionsFor(groups, today, rules);
    letters.push({
      userId: user.id,
      to,
      subject: subjectFor(groups),
      text: textBody(sections, hidden, links),
      html: htmlBody(sections, hidden, links),
      taskCount
    });
  }
  return letters;
}
