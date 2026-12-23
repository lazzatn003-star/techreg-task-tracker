// Напоминания о сроках: сборка писем без сети (шаг 8 плана, спецификация 6Б и 7.3).
// Сеть, база и почтовый сервис не нужны, зависимостей нет. Все данные выдуманные.
//
//   node tests/reminders/test_core.mjs          # правильный код и контрольные ошибки
//   node tests/reminders/test_core.mjs correct  # один вариант
//
// Контрольная ошибка — копия core.js с одной намеренной поломкой.
// Она обязана давать FAIL в перечисленных проверках.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const rules = createRequire(import.meta.url)('../../reminders.js');
const SOURCE = readFileSync(new URL('../../supabase/functions/send-reminders/core.js', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');

const BROKEN = {
  no_user_filter: {
    title: 'выборка без user_id: каждому достаются задачи всех',
    expect: ['K01', 'K02'],
    from: 'tasksByUser.get(user.id) || [], own',
    to: 'tasks, own'
  },
  missing_user_id_ignored: {
    title: 'строка без user_id молча пропускается',
    expect: ['K03'],
    from: 'throw new Error(`buildLetters: в выборке «${what}» есть строка без user_id`);',
    to: 'continue;'
  },
  email_switch_ignored: {
    title: 'выключатель писем не действует',
    expect: ['K05'],
    from: " || (own && own.email === false)) continue;",
    to: ') continue;'
  },
  empty_letter: {
    title: 'письмо уходит, даже когда напоминать нечего',
    expect: ['K07'],
    from: 'if (taskCount === 0) continue;',
    to: ''
  },
  no_limit: {
    title: 'нет лимита задач в письме',
    expect: ['K13'],
    from: 'export const MAX_TASKS = 20;',
    to: 'export const MAX_TASKS = 1000;'
  },
  no_escape: {
    title: 'название задачи вставляется в HTML как разметка',
    expect: ['K15'],
    from: '<strong>${escapeHtml(row.name)}</strong>',
    to: '<strong>${row.name}</strong>'
  },
  utc_date: {
    title: 'дата берётся по UTC, а не по Астане',
    expect: ['K17'],
    from: 'new Date(now.getTime() + ASTANA_OFFSET_MS)',
    to: 'new Date(now.getTime())'
  }
};

// Точная замена фрагмента; не найден ровно один раз — запуск прерывается.
async function load(variant) {
  let source = SOURCE;
  if (variant !== 'correct') {
    const patch = BROKEN[variant];
    if (!patch) throw new Error(`Неизвестный вариант: ${variant}`);
    const count = source.split(patch.from).length - 1;
    if (count !== 1) {
      throw new Error(`Контрольная ошибка «${patch.title}»: фрагмент найден ${count} раз(а), ожидался 1`);
    }
    source = source.replace(patch.from, () => patch.to);
  }
  // Комментарий с названием варианта: чтобы каждый вариант загружался заново
  return import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source + `\n// ${variant}`));
}

const TODAY = '2026-11-27';
const SITE = 'https://techreg.example/';
const user = (id, email) => ({ id, email: email === undefined ? `${id}@test.local` : email });
const task = (userId, title, deadline, extra) =>
  Object.assign({ user_id: userId, title, deadline, priority: 'medium', status: 'todo' }, extra);
const prefs = (userId, extra) =>
  Object.assign({ user_id: userId, in_app: true, email: true, d3: true, d1: true, d0: true, overdue: true }, extra);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function run(variant) {
  const { buildLetters, astanaDate, MAX_TASKS } = await load(variant);
  const lines = [];
  const failedIds = [];

  function check(id, name, body) {
    let ok = false;
    let note = '';
    try {
      const result = body();
      ok = result[0] === true;
      if (!ok) note = ` — получено ${JSON.stringify(result[1]).slice(0, 300)}`;
    } catch (error) {
      note = ` — ошибка: ${error.message}`;
    }
    if (!ok) failedIds.push(id);
    lines.push(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${note}`);
  }
  const expect = (actual, expected) => [same(actual, expected), actual];
  const build = (data) => buildLetters(Object.assign(
    { users: [], settings: [], tasks: [], today: TODAY, siteUrl: SITE }, data), rules);
  const to = (letters) => letters.map((l) => l.userId);
  const letterOf = (letters, id) => letters.find((l) => l.userId === id);

  // ----- Чьи задачи -----
  const two = () => build({
    users: [user('a'), user('b')],
    tasks: [task('a', 'Задача A1', TODAY), task('b', 'Задача B1', TODAY),
      task('a', 'Задача A2', '2026-11-28'), task('b', 'Секрет B2', '2026-11-26')]
  });
  check('K01', 'письмо A не содержит задач B ни в тексте, ни в HTML; адрес и число задач — свои', () => {
    const a = letterOf(two(), 'a');
    const all = a.subject + a.text + a.html;
    return [a.to === 'a@test.local' && a.taskCount === 2 && all.includes('Задача A1') && all.includes('Задача A2') &&
      !all.includes('B1') && !all.includes('B2'), a];
  });
  check('K02', 'письмо B не содержит задач A', () => {
    const b = letterOf(two(), 'b');
    return [b.taskCount === 2 && b.text.includes('Секрет B2') && !(b.text + b.html).includes('Задача A'), b];
  });
  check('K03', 'выборка задач или настроек без user_id — ошибка, ни одного письма', () => {
    const errors = [];
    for (const data of [
      { tasks: [{ title: 'Без владельца', deadline: TODAY, status: 'todo' }] },
      { settings: [{ email: false }] },
      { tasks: [task(null, 'null', TODAY)] }
    ]) {
      try {
        build(Object.assign({ users: [user('a')] }, data));
        errors.push('нет ошибки');
      } catch (error) {
        errors.push(error.message.includes('user_id') ? 'ok' : error.message);
      }
    }
    return expect(errors, ['ok', 'ok', 'ok']);
  });
  check('K04', 'задачи пользователя, которого нет в списке, никому не достаются', () => {
    const letters = build({ users: [user('a')], tasks: [task('a', 'Своя', TODAY), task('ghost', 'Ничья', TODAY)] });
    return [letters.length === 1 && !letters[0].text.includes('Ничья'), letters];
  });

  // ----- Кому не писать -----
  check('K05', 'письма выключены (email = false) — письма нет; настройки B не действуют на A', () => expect(to(build({
    users: [user('a'), user('b')],
    settings: [prefs('b', { email: false })],
    tasks: [task('a', 'A', TODAY), task('b', 'B', TODAY)]
  })), ['a']));
  check('K06', 'нет email у аккаунта (null, пусто, пробелы, поля нет) — письма нет', () => expect(to(build({
    users: [user('n', null), user('e', ''), user('s', '   '), { id: 'm' }, user('ok')],
    tasks: ['n', 'e', 's', 'm', 'ok'].map((id) => task(id, id, TODAY))
  })), ['ok']));
  check('K07', 'нет задач, только «Готово», без срока, через 2 и через 4 дня — письма нет', () => expect(to(build({
    users: [user('none'), user('quiet')],
    tasks: [task('quiet', 'готово', TODAY, { status: 'done' }), task('quiet', 'без срока', null),
      task('quiet', '+2', '2026-11-29'), task('quiet', '+4', '2026-12-01')]
  })), []));
  check('K08', 'строки настроек нет — всё включено; выключенный блок в приложении письму не мешает', () => expect(to(build({
    users: [user('a'), user('b')],
    settings: [prefs('b', { in_app: false })],
    tasks: [task('a', 'A', TODAY), task('b', 'B', TODAY)]
  })), ['a', 'b']));
  check('K09', 'свои выключатели сроков действуют; все сроки выключены — письма нет', () => {
    const tasks = [task('a', 'вчера', '2026-11-26'), task('a', 'сегодня', TODAY),
      task('a', 'через три', '2026-11-30'), task('b', 'B', TODAY)];
    const letters = build({
      users: [user('a'), user('b')],
      settings: [prefs('a', { d3: false, overdue: false }), prefs('b', { d3: false, d1: false, d0: false, overdue: false })],
      tasks
    });
    return [same(to(letters), ['a']) && letters[0].taskCount === 1 && letters[0].text.includes('сегодня') &&
      !letters[0].text.includes('вчера') && !letters[0].text.includes('через три'), letters];
  });

  // ----- Тема и тело -----
  const full = () => build({
    users: [user('a')],
    tasks: [task('a', 'Свод заявок', '2026-11-30'), task('a', 'Отчёт', TODAY, { priority: 'high' }),
      task('a', 'Обращение № 418', '2026-11-25'), task('a', 'Проект приказа', '2026-11-28')]
  })[0];
  check('K10', 'тема как в спецификации', () => expect(full().subject, 'TechReg: 1 просрочена, 1 на сегодня, 2 скоро'));
  check('K11', 'тема: только непустые части, число просроченных согласовано', () => {
    const subject = (n) => build({
      users: [user('a')],
      tasks: Array.from({ length: n }, (_, i) => task('a', `t${i}`, '2026-11-01'))
    })[0].subject;
    return expect([1, 2, 5, 11, 21].map(subject), ['TechReg: 1 просрочена', 'TechReg: 2 просрочено',
      'TechReg: 5 просрочено', 'TechReg: 11 просрочено', 'TechReg: 21 просрочена']);
  });
  check('K12', 'тело: группы по порядку, подписи сроков, ссылки на #tasks и #reminders, кнопки «Готово» нет', () => {
    const expected = [
      'Здравствуйте! Вот задачи, которым нужно внимание.', '',
      'Просрочено', '- Обращение № 418 — Просрочено на 2 дня · срок 25 ноября', '',
      'Сегодня', '- Отчёт — Срок сегодня', '',
      'Скоро', '- Проект приказа — Срок завтра · 28 ноября', '- Свод заявок — Срок через 3 дня · 30 ноября', '',
      'Открыть TechReg: https://techreg.example/#tasks', '',
      'Вы получаете это письмо, потому что у вас включены напоминания.',
      'Изменить или отключить: https://techreg.example/#reminders', ''
    ].join('\n');
    const letter = full();
    const links = letter.html.includes('href="https://techreg.example/#tasks"') &&
      letter.html.includes('href="https://techreg.example/#reminders"');
    return [letter.text === expected && links && !(letter.text + letter.html).includes('Готово'), letter.text];
  });
  check('K13', 'больше 20 задач: первые 20 по порядку и «и ещё N»; число задач — всё', () => {
    const tasks = Array.from({ length: 18 }, (_, i) =>
      task('a', `старая-${String(i).padStart(2, '0')}`, `2026-10-${String(i + 1).padStart(2, '0')}`));
    for (let i = 0; i < 7; i++) tasks.push(task('a', `нынешняя-${i}`, TODAY));
    const letter = build({ users: [user('a')], tasks: tasks.slice().reverse() })[0];
    const rows = letter.text.split('\n').filter((line) => line.startsWith('- '));
    return [MAX_TASKS === 20 && rows.length === 20 && rows[0].includes('старая-00') && rows[17].includes('старая-17') &&
      letter.text.includes('\nи ещё 5\n') && letter.html.includes('<p>и ещё 5</p>') && letter.taskCount === 25 &&
      letter.subject === 'TechReg: 18 просрочено, 7 на сегодня' && (letter.html.match(/<li /g) || []).length === 20,
    { rows: rows.length, subject: letter.subject, count: letter.taskCount }];
  });
  check('K14', 'ровно 20 задач — строки «и ещё» нет', () => {
    const letter = build({ users: [user('a')], tasks: Array.from({ length: 20 }, (_, i) => task('a', `t${i}`, TODAY)) })[0];
    return [!letter.text.includes('и ещё') && !letter.html.includes('и ещё') && letter.taskCount === 20, letter.text];
  });
  check('K15', 'разметка в названии выводится как текст', () => {
    const letter = build({ users: [user('a')], tasks: [task('a', '<img src=x onerror=alert(1)> & "q"', TODAY)] })[0];
    return [!letter.html.includes('<img') &&
      letter.html.includes('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;'), letter.html];
  });
  check('K16', 'перенос строки в названии не добавляет строк в письмо', () => {
    const letter = build({ users: [user('a')], tasks: [task('a', 'Первая\n\nОткрыть TechReg: https://evil.example/', TODAY)] })[0];
    return [letter.text.includes('- Первая Открыть TechReg: https://evil.example/ — Срок сегодня') &&
      !letter.text.split('\n').some((line) => line.startsWith('Открыть TechReg: https://evil')), letter.text];
  });

  // ----- Дата и входные данные -----
  check('K17', '«сегодня» — дата по Астане (UTC+5)', () => expect(
    ['2026-11-26T18:59:59Z', '2026-11-26T19:00:00Z', '2026-11-27T03:00:00Z', '2026-12-31T20:00:00Z']
      .map((moment) => astanaDate(new Date(moment))),
    ['2026-11-26', '2026-11-27', '2026-11-27', '2027-01-01']));
  check('K18', 'исходные строки не меняются', () => {
    const data = {
      users: [user('a', '  a@test.local ')], settings: [prefs('a')],
      tasks: [task('a', ' Название  с пробелами ', TODAY), task('a', 'Раньше', '2026-11-01')]
    };
    const before = JSON.stringify(data);
    const letters = build(data);
    return [JSON.stringify(data) === before && letters[0].to === 'a@test.local', data];
  });

  return { lines, failedIds, total: lines.length };
}

const only = process.argv[2];
const variants = only ? [only] : ['correct', ...Object.keys(BROKEN)];
const report = [];
let success = true;

for (const variant of variants) {
  const result = await run(variant);
  const title = variant === 'correct' ? 'правильный код' : `контрольная ошибка: ${BROKEN[variant].title}`;
  report.push(`=== ${variant}: ${title} ===`, ...result.lines,
    `Итого: ${result.total - result.failedIds.length} PASS, ${result.failedIds.length} FAIL`, '');
  const ok = variant === 'correct'
    ? result.failedIds.length === 0
    : BROKEN[variant].expect.every((id) => result.failedIds.includes(id));
  if (!ok) success = false;
}

report.push(success
  ? 'ИТОГ: УСПЕХ (правильный код без FAIL, каждая контрольная ошибка даёт ожидаемые FAIL)'
  : 'ИТОГ: НЕУДАЧА');

const text = report.join('\n') + '\n';
process.stdout.write(text);
if (!only) {
  const results = new URL('./results/', import.meta.url);
  mkdirSync(results, { recursive: true });
  writeFileSync(new URL('core.txt', results), text);
}
process.exitCode = success ? 0 : 1;
