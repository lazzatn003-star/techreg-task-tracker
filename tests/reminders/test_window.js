// Напоминания о сроках: расчёт окна (шаг 1 плана, спецификация 7.3).
// Сеть и база не нужны, зависимостей нет.
//
//   node tests/reminders/test_window.js          # правильный код и контрольные ошибки
//   node tests/reminders/test_window.js correct  # один вариант
//
// Контрольная ошибка — копия reminders.js с одной намеренной поломкой.
// Она обязана давать FAIL, иначе тест ничего не проверяет.

'use strict';

const { readFileSync, writeFileSync, mkdirSync } = require('node:fs');
const path = require('node:path');

const SOURCE = readFileSync(path.join(__dirname, '../../reminders.js'), 'utf8').replace(/\r\n/g, '\n');

const BROKEN = {
  shift_day: {
    title: '«сегодня» сдвинуто на 1 день',
    from: "const tomorrow = addDays(today, 1);",
    to: "today = addDays(today, 1);\n    const tomorrow = addDays(today, 1);"
  },
  done_included: {
    title: 'задачи «Готово» попадают в напоминания',
    from: "task.status === 'done' || ",
    to: ''
  },
  switch_ignored: {
    title: 'выключатель d3 не действует',
    from: "if (isEnabled(settings, 'd3')) groups.soon.push(task);",
    to: 'groups.soon.push(task);'
  },
  no_validation: {
    title: 'можно сохранить настройки без единого срока',
    from: "return anyChannel && !anyTerm ? ",
    to: "return false ? "
  },
  no_priority: {
    title: 'порядок по приоритету потерян',
    from: 'return priorityRank(a.priority) - priorityRank(b.priority);',
    to: 'return 0;'
  }
};

// Точная замена фрагмента; не найден ровно один раз — запуск прерывается.
function load(variant) {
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
  const module = { exports: {} };
  new Function('module', source)(module);
  return module.exports;
}

const TODAY = '2026-11-27';
const task = (title, deadline, extra) =>
  Object.assign({ title, deadline, priority: 'medium', status: 'todo' }, extra);
const titles = list => list.map(t => t.title);
const all = groups => titles([...groups.overdue, ...groups.today, ...groups.soon]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function run(variant) {
  const { getReminderGroups, describeDeadline, parseSettings, getSettingsError,
    DEFAULT_SETTINGS } = load(variant);
  const lines = [];
  let failed = 0;

  function check(id, name, body) {
    let ok = false;
    let note = '';
    try {
      const result = body();
      ok = result[0] === true;
      if (!ok) note = ` — получено ${JSON.stringify(result[1])}`;
    } catch (error) {
      note = ` — ошибка: ${error.message}`;
    }
    if (!ok) failed += 1;
    lines.push(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${note}`);
  }

  const expect = (actual, expected) => [same(actual, expected), actual];

  // Границы окна: −1, 0, 1, 2, 3, 4 дня
  const edges = [
    task('-1', '2026-11-26'),
    task('0', '2026-11-27'),
    task('+1', '2026-11-28'),
    task('+2', '2026-11-29'),
    task('+3', '2026-11-30'),
    task('+4', '2026-12-01')
  ];
  const groups = () => getReminderGroups(edges, DEFAULT_SETTINGS, TODAY);
  check('W01', 'вчера — «Просрочено»', () => expect(titles(groups().overdue), ['-1']));
  check('W02', 'сегодня — «Сегодня», не просрочка', () => expect(titles(groups().today), ['0']));
  check('W03', 'завтра и через 3 дня — «Скоро»', () => expect(titles(groups().soon), ['+1', '+3']));
  check('W04', 'через 2 дня не напоминаем', () => [!all(groups()).includes('+2'), all(groups())]);
  check('W05', 'через 4 дня не напоминаем', () => [!all(groups()).includes('+4'), all(groups())]);

  // Что не попадает
  check('W06', '«Готово» не попадает ни в одну группу', () => expect(all(getReminderGroups([
    task('old', '2026-11-01', { status: 'done' }),
    task('now', TODAY, { status: 'done' }),
    task('next', '2026-11-28', { status: 'done' })
  ], DEFAULT_SETTINGS, TODAY)), []));
  check('W07', '«В работе» попадает', () => expect(all(getReminderGroups(
    [task('wip', TODAY, { status: 'in_progress' })], DEFAULT_SETTINGS, TODAY)), ['wip']));
  check('W08', 'без срока и с некорректным сроком не попадает', () => expect(all(getReminderGroups([
    task('empty', ''), task('null', null), task('missing', undefined),
    task('text', 'завтра'), task('impossible', '2026-02-30'), task('ru', '27.11.2026')
  ], DEFAULT_SETTINGS, TODAY)), []));

  // Выключатели: каждый убирает только своё
  const switches = [
    ['W09', 'overdue', ['0', '+1', '+3']],
    ['W10', 'd0', ['-1', '+1', '+3']],
    ['W11', 'd1', ['-1', '0', '+3']],
    ['W12', 'd3', ['-1', '0', '+1']]
  ];
  for (const [id, key, expected] of switches) {
    check(id, `выключен ${key}`, () => expect(all(getReminderGroups(
      edges, Object.assign({}, DEFAULT_SETTINGS, { [key]: false }), TODAY)), expected));
  }
  check('W13', 'всё выключено — пусто', () => expect(all(getReminderGroups(
    edges, { d3: false, d1: false, d0: false, overdue: false }, TODAY)), []));
  check('W14', 'настройки не переданы — всё включено', () => expect(all(getReminderGroups(
    edges, undefined, TODAY)), ['-1', '0', '+1', '+3']));
  check('W15', 'неполные настройки: остальное включено', () => expect(all(getReminderGroups(
    edges, { d1: false }, TODAY)), ['-1', '0', '+3']));
  check('W16', 'in_app и email на расчёт не влияют', () => expect(all(getReminderGroups(
    edges, { in_app: false, email: false }, TODAY)), ['-1', '0', '+1', '+3']));

  // Порядок
  check('W17', 'просроченные: самый старый срок первым', () => expect(titles(getReminderGroups([
    task('yesterday', '2026-11-26', { priority: 'high' }),
    task('october', '2026-10-01', { priority: 'low' }),
    task('week', '2026-11-20')
  ], DEFAULT_SETTINGS, TODAY).overdue), ['october', 'week', 'yesterday']));
  check('W18', '«Сегодня»: высокий приоритет первым', () => expect(titles(getReminderGroups([
    task('low', TODAY, { priority: 'low' }),
    task('high', TODAY, { priority: 'high' }),
    task('medium', TODAY)
  ], DEFAULT_SETTINGS, TODAY).today), ['high', 'medium', 'low']));
  check('W19', '«Скоро»: сначала срок, потом приоритет', () => expect(titles(getReminderGroups([
    task('3d-high', '2026-11-30', { priority: 'high' }),
    task('1d-low', '2026-11-28', { priority: 'low' }),
    task('1d-high', '2026-11-28', { priority: 'high' })
  ], DEFAULT_SETTINGS, TODAY).soon), ['1d-high', '1d-low', '3d-high']));

  // Календарь
  check('W20', 'конец года: «через 3 дня» — в январе', () => expect(titles(getReminderGroups(
    [task('jan', '2027-01-02')], DEFAULT_SETTINGS, '2026-12-30').soon), ['jan']));
  check('W21', 'високосный год: после 28.02.2028 идёт 29.02', () => expect(titles(getReminderGroups(
    [task('leap', '2028-02-29'), task('march', '2028-03-01')],
    DEFAULT_SETTINGS, '2028-02-28').soon), ['leap']));

  // Входные данные
  check('W22', 'исходный список и задачи не меняются', () => {
    const list = [task('b', TODAY, { priority: 'low' }), task('a', TODAY, { priority: 'high' })];
    const before = JSON.stringify(list);
    getReminderGroups(list, DEFAULT_SETTINGS, TODAY);
    return [JSON.stringify(list) === before, list];
  });
  check('W23', 'неверная сегодняшняя дата — ошибка, а не пустой список', () => {
    try {
      getReminderGroups(edges, DEFAULT_SETTINGS, '27.11.2026');
    } catch (error) {
      return [true];
    }
    return [false, 'ошибки не было'];
  });

  // Подписи задач в блоке
  const label = deadline => describeDeadline(deadline, TODAY);
  check('W24', 'подписи: сегодня, завтра, через 3 дня', () => expect(
    [label(TODAY), label('2026-11-28'), label('2026-11-30')],
    ['Срок сегодня', 'Срок завтра · 28 ноября', 'Срок через 3 дня · 30 ноября']));
  check('W25', 'подписи просрочки: день, дня, дней', () => expect(
    ['2026-11-26', '2026-11-25', '2026-11-22', '2026-11-16', '2026-11-06'].map(label),
    ['Просрочено на 1 день · срок 26 ноября', 'Просрочено на 2 дня · срок 25 ноября',
      'Просрочено на 5 дней · срок 22 ноября', 'Просрочено на 11 дней · срок 16 ноября',
      'Просрочено на 21 день · срок 6 ноября']));
  check('W26', 'срок другого года показан с годом', () => expect(
    [describeDeadline('2027-01-02', '2026-12-30'), describeDeadline('2025-11-27', TODAY)],
    ['Срок через 3 дня · 2 января 2027 года', 'Просрочено на 365 дней · срок 27 ноября 2025 года']));

  // Настройки гостя: разбор сохранённой строки и проверка перед сохранением
  const parsed = raw => parseSettings(raw);
  check('W27', 'настроек нет — всё включено, это не повреждение', () => expect(
    parsed(null), { settings: { ...DEFAULT_SETTINGS }, damaged: false }));
  check('W28', 'сохранённые значения читаются, недостающие включены', () => expect(
    parsed('{"d1":false,"in_app":false}'),
    { settings: { ...DEFAULT_SETTINGS, d1: false, in_app: false }, damaged: false }));
  check('W29', 'сломанный JSON, список, число, null — повреждение и значения по умолчанию', () => expect(
    ['{oops', '', '[]', '5', 'null'].map(parsed),
    Array(5).fill({ settings: { ...DEFAULT_SETTINGS }, damaged: true })));
  check('W30', 'поле не того типа — повреждение, остальные поля сохранены', () => expect(
    parsed('{"d3":"нет","d0":false}'),
    { settings: { ...DEFAULT_SETTINGS, d0: false }, damaged: true }));
  const noTerms = { d3: false, d1: false, d0: false, overdue: false };
  const message = 'Выберите хотя бы один срок или выключите напоминания.';
  check('W31', 'напоминания включены, сроков нет — ошибка', () => expect(
    [getSettingsError({ ...DEFAULT_SETTINGS, ...noTerms }, false),
      getSettingsError({ ...DEFAULT_SETTINGS, ...noTerms, in_app: false }, true)],
    [message, message]));
  check('W32', 'всё выключено или выбран один срок — можно сохранить', () => expect(
    [getSettingsError({ ...DEFAULT_SETTINGS, ...noTerms, in_app: false }, false),
      getSettingsError({ ...DEFAULT_SETTINGS, ...noTerms, in_app: false, email: false }, true),
      getSettingsError({ ...DEFAULT_SETTINGS, ...noTerms, overdue: true }, true)],
    ['', '', '']));

  return { lines, failed, total: lines.length };
}

const only = process.argv[2];
const variants = only ? [only] : ['correct', ...Object.keys(BROKEN)];
const report = [];
let success = true;

for (const variant of variants) {
  const result = run(variant);
  const title = variant === 'correct' ? 'правильный код' : `контрольная ошибка: ${BROKEN[variant].title}`;
  report.push(`=== ${variant}: ${title} ===`, ...result.lines,
    `Итого: ${result.total - result.failed} PASS, ${result.failed} FAIL`, '');
  const expected = variant === 'correct' ? result.failed === 0 : result.failed > 0;
  if (!expected) success = false;
}

report.push(success
  ? 'ИТОГ: УСПЕХ (правильный код без FAIL, каждая контрольная ошибка даёт FAIL)'
  : 'ИТОГ: НЕУДАЧА');

const text = report.join('\n') + '\n';
process.stdout.write(text);
if (!only) {
  const results = path.join(__dirname, 'results');
  mkdirSync(results, { recursive: true });
  writeFileSync(path.join(results, 'window.txt'), text);
}
process.exitCode = success ? 0 : 1;
