// =====================================================
// TechReg Task Tracker — логика приложения
// Этап 2: добавление, отображение, отметка, удаление,
//         сохранение и восстановление задач.
// Этап 3: статусы, поиск, фильтры, редактирование,
//         подсветка просроченных задач, статистика.
// Этап 4: два режима хранения —
//         «Гость»   — localStorage (как раньше);
//         «Аккаунт» — Supabase после входа по Magic Link (cloud.js).
//         В режиме «Аккаунт» интерфейс меняется только после
//         успешного ответа сервера, а localStorage не изменяется.
// =====================================================

// Ключ, под которым задачи хранятся в памяти браузера (localStorage)
const STORAGE_KEY = 'techreg-tasks';

// Начало ключа для резервных копий повреждённых данных
// (полный ключ: 'techreg-tasks-backup-<дата и время>')
const BACKUP_KEY_PREFIX = 'techreg-tasks-backup-';

// Настройки напоминаний гостя и начало ключа для их резервной копии
const SETTINGS_KEY = 'techreg-reminder-settings';
const SETTINGS_BACKUP_PREFIX = 'techreg-reminder-settings-backup-';

// Флажки формы настроек: поле настроек → id флажка
/** @type {Record<string, string>} */
const SETTINGS_FIELDS = {
  in_app: 'set-in-app',
  email: 'set-email',
  d3: 'set-d3',
  d1: 'set-d1',
  d0: 'set-d0',
  overdue: 'set-overdue'
};

// Русские названия приоритетов
/** @type {Record<string, string>} */
const PRIORITY_LABELS = {
  low: 'Низкий',
  medium: 'Средний',
  high: 'Высокий'
};

// Русские названия статусов
/** @type {Record<string, string>} */
const STATUS_LABELS = {
  todo: 'К выполнению',
  in_progress: 'В работе',
  done: 'Готово'
};

// ----- 1. Элементы страницы -----
const taskForm = document.getElementById('task-form');
const taskTitleInput = document.getElementById('task-title');
const taskPrioritySelect = document.getElementById('task-priority');
const taskDeadlineInput = document.getElementById('task-deadline');
const taskList = document.getElementById('task-list');
const emptyMessage = document.getElementById('empty-message');

// Поиск и фильтры
const searchInput = document.getElementById('search-input');
const filterStatusSelect = document.getElementById('filter-status');
const filterPrioritySelect = document.getElementById('filter-priority');
const filterResetButton = document.getElementById('filter-reset');
const sortOrderSelect = document.getElementById('sort-order');

// Статистика
const statTotal = document.getElementById('stat-total');
const statDone = document.getElementById('stat-done');
const statProgress = document.getElementById('stat-progress');
const statOverdue = document.getElementById('stat-overdue');

// Блок «Сроки рядом»
const dueSection = document.getElementById('due-section');
const dueGuestHint = document.getElementById('due-guest');
const dueLoginButton = document.getElementById('due-login');
const dueBody = document.getElementById('due-body');
const toast = document.getElementById('toast');
/** @type {any} */
let toastTimer = null;
const DUE_GONE_TEXT = 'Задача уже изменена или удалена.';
const dueSettingsButton = document.getElementById('due-settings');

// Виды и настройки напоминаний
const viewTasks = document.getElementById('view-tasks');
const viewReminders = document.getElementById('view-reminders');
const settingsForm = document.getElementById('settings-form');
const settingsUnavailable = document.getElementById('settings-unavailable');
const settingsMailLock = document.getElementById('settings-mail-lock');
const settingsMail = document.getElementById('settings-mail');
const settingsMessage = document.getElementById('settings-message');
const settingsLoginButton = document.getElementById('settings-login');
const settingsBackButton = document.getElementById('settings-back');
const settingsCancelButton = document.getElementById('settings-cancel');
const settingsSaveButton = document.getElementById('settings-save');
const settingsEmailAddress = document.getElementById('set-email-address');

// Сообщение для пользователя (ошибки сохранения, повреждённые данные)
const notice = document.getElementById('notice');
const noticeText = document.getElementById('notice-text');
const noticeCloseButton = document.getElementById('notice-close');

// Аккаунт: вход по ссылке из письма и выход
const taskSubmitButton = taskForm.querySelector('button[type="submit"]');
const authModeBadge = document.getElementById('auth-mode');
const authText = document.getElementById('auth-text');
const authForm = document.getElementById('auth-form');
const authEmailInput = document.getElementById('auth-email');
const authSubmitButton = document.getElementById('auth-submit');
const authUserBox = document.getElementById('auth-user');
const authUserEmail = document.getElementById('auth-user-email');
const authUserProviders = document.getElementById('auth-user-providers');
const authLogoutButton = document.getElementById('auth-logout');
const authHint = document.getElementById('auth-hint');
const AUTH_SUBMIT_TEXT = authSubmitButton.textContent;
const authImportButton = document.getElementById('auth-import');
const authPhoneBox = document.getElementById('auth-phone');
const authPhoneStatus = document.getElementById('auth-phone-status');
const authPhoneInput = document.getElementById('auth-phone-input');
const authPhoneSendButton = document.getElementById('auth-phone-send');
const authPhoneCodeRow = document.getElementById('auth-phone-code-row');
const authPhoneCodeInput = document.getElementById('auth-phone-code');
const authPhoneVerifyButton = document.getElementById('auth-phone-verify');
const authWaBox = document.getElementById('auth-wa');
const authWaStatus = document.getElementById('auth-wa-status');
const authWaInput = document.getElementById('auth-wa-input');
const authWaRequestButton = document.getElementById('auth-wa-request');
const authWaPending = document.getElementById('auth-wa-pending');
const authWaCode = document.getElementById('auth-wa-code');
const authWaOpen = document.getElementById('auth-wa-open');
const authWaCheckButton = document.getElementById('auth-wa-check');
const authWaUnlinkButton = document.getElementById('auth-wa-unlink');
const authLoginBox = document.getElementById('auth-phone-login');
const authLoginPhone = document.getElementById('auth-login-phone');
const authLoginSendButton = document.getElementById('auth-login-send');
const authLoginCodeRow = document.getElementById('auth-login-code-row');
const authLoginCode = document.getElementById('auth-login-code');
const authLoginVerifyButton = document.getElementById('auth-login-verify');
const authGoogleButton = document.getElementById('auth-google');

// Рабочие периоды (только режим «Аккаунт», если в базе есть таблица периодов)
const periodsSection = document.getElementById('periods-section');
const adminSection = document.getElementById('admin-section');
const adminRefreshButton = document.getElementById('admin-refresh');
const adminStatus = document.getElementById('admin-status');
const adminList = document.getElementById('admin-list');
const adminBackup = document.getElementById('admin-backup');
const periodList = document.getElementById('period-list');
const periodForm = document.getElementById('period-form');
const periodTitleInput = document.getElementById('period-title');
const periodStartInput = document.getElementById('period-start');
const periodEndInput = document.getElementById('period-end');
const periodActiveInput = document.getElementById('period-active');
const taskPeriodField = document.getElementById('task-period-field');
const taskPeriodSelect = document.getElementById('task-period');

// ----- 2. Данные приложения -----
// Пример одной задачи:
// { id: '...', title: 'Подготовить отчёт', priority: 'high',
//   deadline: '2026-11-20', status: 'todo' }
/** @type {Task[]} */
let tasks = [];

// Номер задачи, которая сейчас редактируется (null — никакая)
/** @type {any} */
let editingId = null;

// Черновик редактирования: несохранённые значения полей формы.
// Хранится отдельно, чтобы перерисовка списка (поиск, фильтры,
// действия с другими задачами) не стирала введённое.
/** @type {any} */
let editDraft = null;

// Значения задачи, от которых отсчитываются правки открытой формы
/** @type {any} */
let editBase = null;

// Вид текущего сообщения: 'save-error', 'data', 'info' (null — нет сообщения)
/** @type {string | null} */
let noticeKind = null;

// true — сохранение запрещено, чтобы не затереть повреждённые данные,
// для которых не удалось сделать резервную копию
let protectStoredData = false;

// ----- Режим хранения -----
// 'loading' — выясняем, выполнен ли вход;
// 'guest'   — задачи в localStorage;
// 'cloud'   — задачи в Supabase (пользователь вошёл).
let mode = 'loading';

// Доступен ли режим «Аккаунт» (настроен ли Supabase)
let cloudAvailable = false;

// Вошедший пользователь (режим 'cloud') или null
/** @type {any} */
let currentUser = null;

// Состояние списка в режиме 'cloud': 'loading' | 'ready' | 'error'
let listState = 'ready';

// Растёт при каждой смене режима или пользователя: ответы сервера,
// пришедшие для прежнего пользователя, не применяются
let cloudGeneration = 0;

// Номер загрузки списка, которая сейчас идёт (null — не идёт)
/** @type {number | null} */
let reloadInFlight = null;
let lastCloudLoadAt = 0;

// Задачи, по которым сейчас идёт запрос к серверу
const pendingIds = new Set();

// Гостевые задачи уже загружались (перевод в новый формат — один раз)
let guestLoaded = false;

// true — выход выполняет сам пользователь (не показываем «сессия завершена»)
let signingOut = false;

// Вход сохранён в браузере, но сервер сейчас не подтвердил его
// (нет связи). Это НЕ гостевой режим: пользователь не выходил.
let authUnconfirmed = false;
let authCheckInFlight = false;
let authCheckSlow = false;

// При запуске в браузере была сохранена сессия. Если сервер её не принял
// (истёк срок, выход на другом устройстве), объясняем это пользователю,
// а не молча показываем гостевой режим.
let hadStoredSessionAtStart = false;

// Рабочие периоды пользователя (режим «Аккаунт»)
/** @type {DbRow[]} */
let periods = [];
let periodsReady = false;
// Роль админа (сервер: is_admin). Блок «Админ: все задачи» — только для админа;
// данные отдаёт функция admin_list_tasks, которая обычному пользователю отказывает.
let isAdmin = false;
/** @type {DbRow[]} */
let adminTasks = [];
let adminState = 'idle'; // idle | loading | ready | error
let adminError = '';
let periodBusy = false;
let importBusy = false;

// Привязка телефона: номер, на который отправлен код (null — код не запрашивался)
/** @type {any} */
let phonePending = null;
let phoneBusy = false;

// Привязка через WhatsApp: выданный код { code, phone, expiresAt } (только в памяти),
// подтверждённая привязка с сервера { phone, verifiedAt }
/** @type {any} */
let waPending = null;
/** @type {any} */
let waLink = null;
let waBusy = false;

// Вход по телефону: номер, на который отправлен код входа (только в памяти)
/** @type {any} */
let loginPhonePending = null;
let loginBusy = false;

// Действующие настройки напоминаний. Гость — из localStorage, аккаунт — из
// таблицы reminder_settings; пока их нет — значения по умолчанию (всё включено).
// null — модуль reminders.js не загрузился: ни блока «Сроки рядом», ни настроек
let reminderSettings = defaultReminderSettings();

// Настройки аккаунта: 'loading' | 'ready' | 'error' (не загрузились) |
// 'denied' (сервер отказал в доступе) | 'unsupported' (миграция не применена)
let accountSettingsState = 'loading';
let accountSettingsError = '';

// true — настройки аккаунта сейчас отправляются на сервер
let settingsSaving = false;

// true — настройки гостя повреждены и копию сделать не удалось: не перезаписываем
let protectStoredSettings = false;

// Открытый вид: 'tasks' | 'reminders' (null — ещё не показан)
/** @type {string | null} */
let shownView = null;

// Текущие условия поиска и фильтров (не сохраняются)
const filters = {
  search: '',
  status: 'all',
  priority: 'all'
};

// ----- 3. Вспомогательные функции -----

// Превращает дату '2026-11-20' в '20.11.2026'
function formatDeadline(/** @type {string} */ deadline) {
  if (!deadline) {
    return 'без срока';
  }
  const parts = deadline.split('-'); // ['2026', '11', '20']
  if (parts.length !== 3) {
    return deadline;
  }
  return parts[2] + '.' + parts[1] + '.' + parts[0];
}

// Сегодняшняя дата в формате '2026-11-14' (по часам компьютера)
function getToday() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return now.getFullYear() + '-' + month + '-' + day;
}

// Просрочена ли задача: срок прошёл, а задача не готова.
// Срок «сегодня» ещё не считается просрочкой.
function isOverdue(/** @type {Task} */ task) {
  return task.deadline !== '' && task.status !== 'done' && task.deadline < getToday();
}

// Готовит текст к поиску: нижний регистр, «ё» = «е»
function normalizeText(/** @type {string} */ text) {
  return text.toLowerCase().replace(/ё/g, 'е');
}

// Создаёт выпадающий список из объекта с названиями
function createSelect(/** @type {Record<string, string>} */ labels, /** @type {string} */ selectedValue, /** @type {string} */ className, /** @type {string} */ ariaLabel) {
  const select = document.createElement('select');
  select.className = className;
  select.setAttribute('aria-label', ariaLabel);
  Object.keys(labels).forEach(function (value) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = labels[value];
    option.selected = value === selectedValue;
    select.appendChild(option);
  });
  return select;
}

// Создаёт маленькую цветную метку
function createBadge(/** @type {string} */ text, /** @type {string} */ className) {
  const badge = document.createElement('span');
  badge.className = 'badge ' + className;
  badge.textContent = text;
  return badge;
}

function findTask(/** @type {string} */ id) {
  return tasks.find(function (t) { return t.id === id; });
}

// Показывает сообщение над статистикой
function showNotice(/** @type {string} */ text, /** @type {string} */ kind) {
  noticeText.textContent = text;
  notice.className = 'notice notice-' + kind;
  notice.hidden = false;
  noticeKind = kind;
}

function hideNotice() {
  notice.hidden = true;
  noticeText.textContent = '';
  noticeKind = null;
}


// ----- Ошибки режима «Аккаунт» -----

// Запрос к серверу не удался. Если задачи уже нет на сервере —
// убираем её из списка; иначе данные на экране остаются прежними.
function handleCloudWriteError(/** @type {any} */ error, /** @type {string} */ id, /** @type {string} */ prefix) {
  if (error.kind === 'not_found') {
    tasks = tasks.filter(function (t) { return t.id !== id; });
    if (editingId === id) {
      editingId = null;
      editDraft = null;
    }
    showNotice(error.message, 'info');
    return;
  }
  showNotice(prefix + ': ' + error.message, 'save-error');
}

// Запрос прошёл успешно — убираем прежнее сообщение об ошибке
function clearCloudError() {
  if (noticeKind === 'save-error') {
    hideNotice();
  }
}

// ----- 4. Добавление задачи -----
function addTask(/** @type {string} */ title, /** @type {string} */ priority, /** @type {string} */ deadline) {
  const cleanTitle = title.trim();

  // Не принимаем пустое название (или название только из пробелов)
  if (cleanTitle === '') {
    alert('Введите название задачи');
    return false;
  }

  if (mode === 'cloud') {
    return addTaskCloud(cleanTitle, priority, deadline);
  }
  if (mode !== 'guest') {
    showNotice('Подождите: идёт проверка входа в аккаунт.', 'info');
    return false;
  }

  const task = {
    // Уникальный номер: время в миллисекундах + случайная часть
    id: Date.now().toString() + Math.random().toString(16).slice(2),
    title: cleanTitle,
    priority: PRIORITY_LABELS[priority] ? priority : 'medium',
    deadline: deadline || '',
    status: 'todo' // новая задача всегда «К выполнению»
  };

  tasks.unshift(task); // новые задачи — в начало списка
  const saved = saveTasks();
  renderTasks();
  // Об успехе сообщаем, только если задача действительно записана
  if (saved) {
    showToast('Задача сохранена');
  } else {
    hideToast();
  }
  return true;
}

// «Одно добавление — одна задача» держит база (docs/once-only-rules.md): номер
// задачи придумывается до отправки. Пока сервер не подтвердил сохранение и поля
// формы не менялись, повторное «Добавить» отправляет тот же номер, и вторую
// запись отклоняет первичный ключ tasks. После перезагрузки страницы номер новый.
/** @type {{ signature: string, id: string } | null} */
let newTaskAttempt = null; // { signature, id }

function newTaskId() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }
  // Запасной вариант для старых браузеров: UUID версии 4
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = window.crypto.getRandomValues(new Uint8Array(1))[0] & 15;
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  });
}

// Создание в режиме «Аккаунт»: задача появляется в списке только
// после того, как сервер её сохранил. Возвращает Promise<boolean>.
function addTaskCloud(/** @type {string} */ cleanTitle, /** @type {string} */ priority, /** @type {string} */ deadline) {
  if (listState !== 'ready') {
    showNotice('Задачи ещё не загружены из облака. Подождите или обновите страницу.', 'save-error');
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  /** @type {Record<string, any>} */
  const fields = {
    title: cleanTitle,
    priority: PRIORITY_LABELS[priority] ? priority : 'medium',
    deadline: deadline || '',
    status: 'todo'
  };
  if (periodsInUse()) {
    fields.periodId = taskPeriodSelect.value;
  }
  const signature = JSON.stringify(fields);
  if (!newTaskAttempt || newTaskAttempt.signature !== signature) {
    newTaskAttempt = { signature: signature, id: newTaskId() };
  }
  const attempt = newTaskAttempt;
  return TechRegCloud.createTask(Object.assign({ id: attempt.id }, fields)).then(function (/** @type {any} */ result) {
    // Сохранено или номер занят чужой записью — следующий раз новый номер
    if (newTaskAttempt === attempt && (!result.error || result.error.kind === 'conflict')) {
      newTaskAttempt = null;
    }
    if (generation !== cloudGeneration) {
      return false;
    }
    if (result.error) {
      hideToast(); // прежнее «сохранена» не должно стоять рядом с ошибкой
      showNotice('Задача не сохранена: ' + result.error.message, 'save-error');
      return false;
    }
    // Список мог уже перезагрузиться и содержать эту задачу
    tasks = tasks.filter(function (t) { return t.id !== result.data.id; });
    tasks.unshift(result.data);
    clearCloudError();
    renderTasks();
    showToast('Задача сохранена');
    return true;
  });
}

// ----- 5. Поиск и фильтры -----
// Возвращает только те задачи, которые подходят под условия
function getVisibleTasks() {
  const search = normalizeText(filters.search.trim());

  const visible = tasks.filter(function (task) {
    if (search !== '' && normalizeText(task.title).indexOf(search) === -1) {
      return false;
    }
    if (filters.status !== 'all' && task.status !== filters.status) {
      return false;
    }
    if (filters.priority !== 'all' && task.priority !== filters.priority) {
      return false;
    }
    return true;
  });
  return sortOrderSelect.value === 'deadline' ? sortByDeadline(visible) : visible;
}

// Ближайший срок сверху, задачи без срока — в конце; сам список tasks не меняется
function sortByDeadline(/** @type {any} */ list) {
  return list.slice().sort(function (/** @type {Task} */ a, /** @type {Task} */ b) {
    if (a.deadline === b.deadline) return 0;
    if (!a.deadline) return 1;
    if (!b.deadline) return -1;
    return a.deadline < b.deadline ? -1 : 1;
  });
}

// Флаги функций отдаёт сервер. Нет ответа или ошибка — функция остаётся выключенной.
function loadFeatureFlags() {
  fetch('/api/flags')
    .then(function (response) { return response.ok ? response.json() : null; })
    .then(function (flags) {
      sortOrderSelect.hidden = !(flags && flags.sortByDeadline === true);
    })
    .catch(function () {});
}

function resetFilters() {
  filters.search = '';
  filters.status = 'all';
  filters.priority = 'all';
  searchInput.value = '';
  filterStatusSelect.value = 'all';
  filterPrioritySelect.value = 'all';
  sortOrderSelect.value = 'added';
  renderTasks();
}

// ----- 6. Статистика (по всем задачам, без учёта фильтров) -----
function renderStats() {
  statTotal.textContent = tasks.length;
  statDone.textContent = tasks.filter(function (t) { return t.status === 'done'; }).length;
  statProgress.textContent = tasks.filter(function (t) { return t.status === 'in_progress'; }).length;
  statOverdue.textContent = tasks.filter(isOverdue).length;
}

// ----- 6а. Блок «Сроки рядом» (по всем задачам, без учёта фильтров) -----
// Состояния: отключено, загрузка, ошибка, пусто, готово
// (docs/spec-key-feature.md, 7.1 и 7.4).
function renderDue() {
  dueSection.hidden = !reminderSettings;
  if (!reminderSettings) {
    return;
  }
  dueGuestHint.hidden = mode !== 'guest';
  dueLoginButton.hidden = !cloudAvailable;
  dueBody.textContent = '';

  if (!reminderSettings.in_app) {
    const off = createDueEmpty('Блок отключён',
      'Вы выключили напоминания в приложении. Сроки по-прежнему видны в списке ниже.');
    off.appendChild(createDueButton('Включить в настройках', function () {
      goToView('reminders');
    }));
    dueBody.appendChild(off);
    return;
  }
  // Вход сохранён, но сервер не отвечает: задачи не получить, пока нет связи
  const noConnection = mode === 'loading' && authUnconfirmed && !authCheckInFlight;
  if (noConnection || listState === 'error') {
    dueBody.appendChild(createDueError());
    return;
  }
  // «Готово», «пусто» и «отключено» — только когда получены и задачи, и настройки
  if (mode === 'loading' || listState === 'loading' ||
      (mode === 'cloud' && accountSettingsState === 'loading')) {
    dueBody.appendChild(createDueLoading());
    return;
  }

  const today = getToday();
  const groups = window.TechRegReminders.getReminderGroups(tasks, reminderSettings, today);
  if (groups.overdue.length + groups.today.length + groups.soon.length === 0) {
    const empty = createDueEmpty('Ближайших сроков нет',
      'Нет задач, которые просрочены или заканчиваются сегодня, завтра или через 3 дня.');
    empty.appendChild(createDueButton('Добавить задачу', function () {
      focusField(taskTitleInput);
    }));
    dueBody.appendChild(empty);
    return;
  }

  [
    ['overdue', 'Просрочено', 'просрочено'],
    ['today', 'Сегодня', 'сегодня'],
    ['soon', 'Скоро', '']
  ].forEach(function (group) {
    if (groups[group[0]].length > 0) {
      dueBody.appendChild(createDueGroup(group[0], group[1], group[2], groups[group[0]], today));
    }
  });
}

/**
 * @param {string} tag
 * @param {string} className
 * @param {string} [text]
 * @returns {any}
 */
function createDueElement(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text) {
    element.textContent = text;
  }
  return element;
}

function createDueButton(/** @type {string} */ text, /** @type {any} */ onClick) {
  const button = createDueElement('button', 'btn-secondary', text);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function createDueEmpty(/** @type {string} */ title, /** @type {string} */ text) {
  const box = createDueElement('div', 'due-empty');
  box.appendChild(createDueElement('strong', '', title));
  box.appendChild(createDueElement('p', 'due-note', text));
  return box;
}

function createDueLoading() {
  const box = createDueElement('div', 'due-loading');
  box.setAttribute('aria-busy', 'true');
  const skeleton = createDueElement('div', 'due-skeleton');
  skeleton.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 3; i++) {
    skeleton.appendChild(document.createElement('i'));
  }
  box.appendChild(skeleton);
  box.appendChild(createDueElement('p', 'due-note', 'Проверяем сроки…'));
  return box;
}

function createDueError() {
  const box = createDueElement('div', 'due-msg due-msg-error');
  box.setAttribute('role', 'alert');
  box.appendChild(createDueElement('span', '', 'Не удалось загрузить задачи. Напоминания сейчас не показаны, ' +
    'это не значит, что сроков нет. Проверьте соединение.'));
  box.appendChild(createDueButton('Повторить', retryDue));
  return box;
}

// «Повторить»: ещё раз проверяем вход или загружаем задачи
function retryDue() {
  if (mode === 'loading') {
    retryAuthCheck();
    renderTasks();
    return;
  }
  if (mode !== 'cloud' || listState !== 'error') {
    return;
  }
  listState = 'loading';
  hideNotice();
  renderTasks();
  reloadCloudTasks();
}

function createDueGroup(/** @type {string} */ key, /** @type {string} */ title, /** @type {string} */ chipText, /** @type {any[]} */ list, /** @type {string} */ today) {
  const section = createDueElement('div', 'due-group due-' + key);
  const heading = createDueElement('h3', 'due-title', title);
  heading.appendChild(createDueElement('span', 'due-count', String(list.length)));
  const rows = createDueElement('ul', 'due-list');
  list.forEach(function (/** @type {Task} */ task) {
    const row = createDueElement('li', 'due-item priority-' + task.priority);
    const info = createDueElement('div', 'due-info');
    info.appendChild(createDueElement('span', 'due-name', task.title));
    info.appendChild(createDueElement('span', 'due-note',
      window.TechRegReminders.describeDeadline(task.deadline, today)));
    row.appendChild(info);
    if (chipText) {
      row.appendChild(createBadge(chipText, 'due-chip'));
    }
    row.appendChild(createDueDoneButton(task));
    rows.appendChild(row);
  });
  section.appendChild(heading);
  section.appendChild(rows);
  return section;
}

function createDueDoneButton(/** @type {Task} */ task) {
  const button = createDueElement('button', 'btn-secondary due-done', 'Готово');
  button.type = 'button';
  button.setAttribute('aria-label', 'Готово: «' + task.title + '»');
  // Пока сервер не ответил, повторное нажатие недоступно
  button.disabled = pendingIds.has(task.id);
  button.addEventListener('click', function (/** @type {any} */ event) {
    // Второй щелчок двойного нажатия не принимаем: после первого на это место
    // поднимается следующая задача, и она закрылась бы случайно
    if (event.detail > 1) {
      return;
    }
    markDueDone(task.id);
  });
  return button;
}

// «Готово» в блоке: статус меняется тем же способом, что и в списке
// (setStatus: localStorage у гостя, сервер в аккаунте)
function markDueDone(/** @type {string} */ id) {
  const task = findTask(id);
  if (!task) {
    showNotice(DUE_GONE_TEXT, 'info');
    renderTasks();
    return;
  }
  const title = task.title;
  const generation = cloudGeneration;

  function finish(/** @type {boolean} */ saved) {
    if (generation !== cloudGeneration) {
      return; // за это время сменился пользователь
    }
    const current = findTask(id);
    // Открытая форма редактирования не должна вернуть прежний статус
    if (current && current.status === 'done' && editingId === id && editDraft) {
      editDraft.status = 'done';
      editBase.status = 'done'; // уже сохранено — это не правка формы
      renderTasks();
    }
    if (saved) {
      showToast('«' + title + '» отмечена как готовая. Напоминания по ней прекращены.');
      return;
    }
    // Задачи на сервере уже нет — загружаем список заново
    if (mode === 'cloud' && !current) {
      showNotice(DUE_GONE_TEXT, 'info');
      reloadCloudTasks();
    }
    // Сообщение об ошибке вверху страницы должно быть видно
    if (!notice.hidden) {
      notice.scrollIntoView({ block: 'nearest' });
    }
  }

  const result = setStatus(id, 'done');
  if (result && typeof result.then === 'function') {
    result.then(finish);
  } else {
    finish(result === true);
  }
}

// Короткое всплывающее сообщение об успехе
function showToast(/** @type {string} */ text) {
  clearTimeout(toastTimer);
  toast.textContent = text;
  toast.hidden = false;
  toastTimer = setTimeout(hideToast, 4000);
}

function hideToast() {
  clearTimeout(toastTimer);
  toast.hidden = true;
  toast.textContent = '';
}

// Прокручивает страницу к полю и ставит в него курсор
function focusField(/** @type {HTMLInputElement} */ field) {
  field.scrollIntoView({ block: 'center' });
  field.focus();
}

// ----- 6б. Настройки напоминаний (вид #reminders) -----
function defaultReminderSettings() {
  return window.TechRegReminders
    ? Object.assign({}, window.TechRegReminders.DEFAULT_SETTINGS)
    : null;
}

// Настройки гостя из памяти браузера. Повреждённые данные не теряются:
// сначала делается их резервная копия, и пользователь видит сообщение.
function loadGuestSettings() {
  protectStoredSettings = false;
  if (!window.TechRegReminders) {
    return null;
  }
  let raw = null;
  try {
    raw = localStorage.getItem(SETTINGS_KEY);
  } catch (error) {
    console.warn('Не удалось прочитать настройки напоминаний:', error);
  }
  const result = window.TechRegReminders.parseSettings(raw);
  if (result.damaged) {
    const backupKey = backupRawData(raw, SETTINGS_BACKUP_PREFIX);
    if (backupKey) {
      // Копия есть — заменяем исправленными, чтобы не копировать снова при каждом открытии
      writeGuestSettings(result.settings);
      showNotice('Настройки напоминаний повреждены: непрочитанные значения заменены на значения по умолчанию. ' +
        'Исходные данные сохранены в памяти браузера под ключом «' + backupKey + '».', 'data');
    } else {
      protectStoredSettings = true;
      showNotice('Настройки напоминаний повреждены, и сделать их резервную копию не удалось, ' +
        'поэтому действуют значения по умолчанию, а новые настройки не сохранятся.', 'data');
    }
  }
  return result.settings;
}

// Записывает настройки гостя. Возвращает true, если получилось.
function writeGuestSettings(/** @type {ReminderSettings} */ settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch (error) {
    console.warn('Не удалось сохранить настройки напоминаний:', error);
    return false;
  }
}

// Что показывать в настройках: форму или объяснение. Значения флажков не трогает.
function renderSettings() {
  const guest = mode === 'guest';
  const showForm = guest || (mode === 'cloud' && accountSettingsState === 'ready');
  settingsForm.hidden = !showForm;
  settingsUnavailable.hidden = showForm;
  settingsUnavailable.textContent = '';
  if (!showForm) {
    settingsUnavailable.appendChild(createSettingsUnavailable());
  }
  // Письма — только в аккаунте
  settingsMailLock.hidden = !guest;
  settingsLoginButton.hidden = !cloudAvailable;
  settingsMail.disabled = guest;
  settingsEmailAddress.textContent =
    (mode === 'cloud' && currentUser && currentUser.email) || 'email аккаунта';
}

// Почему вместо формы объяснение (и что можно сделать)
function createSettingsUnavailable() {
  if (mode === 'loading') {
    return createDueElement('p', 'due-note', authUnconfirmed
      ? 'Настройки появятся, когда восстановится связь с сервером.'
      : 'Проверяем вход…');
  }
  if (accountSettingsState === 'loading') {
    return createDueElement('p', 'due-note', 'Загружаем настройки…');
  }
  if (accountSettingsState === 'unsupported') {
    return createDueElement('p', 'due-note', 'Настройки напоминаний для аккаунта пока не включены на сервере. ' +
      'Действуют значения по умолчанию: блок «Сроки рядом» включён, все сроки выбраны.');
  }
  const denied = accountSettingsState === 'denied';
  const box = createDueElement('div', 'due-msg due-msg-error');
  box.appendChild(createDueElement('span', '', denied
    ? 'Войдите, чтобы менять настройки.'
    : 'Не удалось загрузить настройки напоминаний: ' + accountSettingsError +
      ' Сейчас действуют значения по умолчанию.'));
  box.appendChild(denied
    ? createDueButton('Войти', function () {
      // Сервер не принимает нынешний вход: выходим и открываем форму входа
      logOut().then(function (/** @type {boolean} */ signedOut) {
        if (signedOut) {
          focusField(authEmailInput);
        }
      });
    })
    : createDueButton('Повторить', loadAccountSettings));
  return box;
}

// Читает настройки аккаунта. Без них блок работает на значениях по умолчанию.
function loadAccountSettings() {
  if (!reminderSettings || mode !== 'cloud') {
    return;
  }
  const generation = cloudGeneration;
  accountSettingsState = 'loading';
  accountSettingsError = '';
  renderDue();
  renderSettings();

  TechRegCloud.getReminderSettings(currentUser.id).then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return;
    }
    if (result.error) {
      const kind = result.error.kind;
      accountSettingsState = kind === 'unsupported' ? 'unsupported'
        : (kind === 'forbidden' || kind === 'session') ? 'denied' : 'error';
      accountSettingsError = result.error.message;
    } else {
      accountSettingsState = 'ready';
      // Строки нет — значения по умолчанию, это не ошибка
      reminderSettings = Object.assign(defaultReminderSettings(), result.data);
      fillSettingsForm();
    }
    renderDue();
    renderSettings();
  });
}

// Пока настройки отправляются, менять и отправлять их повторно нельзя
function setSettingsBusy(/** @type {boolean} */ busy) {
  settingsSaving = busy;
  settingsSaveButton.disabled = busy;
  Object.keys(SETTINGS_FIELDS).forEach(function (key) {
    document.getElementById(SETTINGS_FIELDS[key]).disabled = busy;
  });
}

// Сохранение в аккаунт: настройки действуют только после ответа сервера
function saveAccountSettings(/** @type {Record<string, any>} */ values) {
  const generation = cloudGeneration;
  setSettingsBusy(true);
  showSettingsMessage('info', 'Сохраняем…');

  TechRegCloud.saveReminderSettings(currentUser.id, values, reminderSettings).then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return;
    }
    setSettingsBusy(false);
    if (!result.error) {
      reminderSettings = Object.assign(defaultReminderSettings(), result.data);
      renderDue();
      // На форме — то, что теперь в базе (другая вкладка могла изменить другие поля)
      fillSettingsForm();
      showSettingsSaved();
      return;
    }
    const kind = result.error.kind;
    if (kind === 'forbidden' || kind === 'session' || kind === 'unsupported') {
      accountSettingsState = kind === 'unsupported' ? 'unsupported' : 'denied';
      showSettingsMessage();
      renderSettings();
    } else {
      showSettingsFailure(result.error.message);
    }
    // Ушли с экрана настроек, не дождавшись ответа, — сообщаем вверху страницы
    if (shownView !== 'reminders') {
      showNotice('Настройки напоминаний не сохранены. Они остались прежними. ' +
        result.error.message, 'save-error');
    }
  });
}

function showSettingsSaved() {
  showSettingsMessage('ok', 'Настройки сохранены.', 'К задачам', function () { goToView('tasks'); });
}

function showSettingsFailure(/** @type {string} */ reason) {
  showSettingsMessage('error', 'Не удалось сохранить настройки. Они остались прежними. ' + reason,
    'Повторить', function () { settingsForm.requestSubmit(); });
}

// Заполняет форму действующими настройками (несохранённое отбрасывается)
function fillSettingsForm() {
  // Пока идёт сохранение, на экране остаются отправленные значения
  if (!reminderSettings || settingsSaving) {
    return;
  }
  Object.keys(SETTINGS_FIELDS).forEach(function (key) {
    document.getElementById(SETTINGS_FIELDS[key]).checked = reminderSettings[key];
  });
  showSettingsMessage();
}

// Сообщение под формой: kind — 'warn' | 'ok' | 'error'; без аргументов — убрать
/**
 * @param {string} [kind]
 * @param {string} [text]
 * @param {string} [buttonText]
 * @param {() => void} [onClick]
 */
function showSettingsMessage(kind, text, buttonText, onClick) {
  settingsMessage.textContent = '';
  if (!kind) {
    return;
  }
  const box = createDueElement('div', 'due-msg due-msg-' + kind);
  box.appendChild(createDueElement('span', '', text));
  if (buttonText) {
    box.appendChild(createDueButton(buttonText, onClick));
  }
  settingsMessage.appendChild(box);
}

function saveSettings() {
  const account = mode === 'cloud' && accountSettingsState === 'ready';
  if (!reminderSettings || settingsSaving || (mode !== 'guest' && !account)) {
    return;
  }
  /** @type {Record<string, any>} */
  const values = {};
  Object.keys(SETTINGS_FIELDS).forEach(function (key) {
    values[key] = document.getElementById(SETTINGS_FIELDS[key]).checked;
  });
  const problem = window.TechRegReminders.getSettingsError(values, account);
  if (problem) {
    showSettingsMessage('warn', problem);
    return;
  }
  if (account) {
    saveAccountSettings(values);
    return;
  }
  if (protectStoredSettings || !writeGuestSettings(values)) {
    showSettingsFailure('Возможно, память браузера переполнена или сохранение данных запрещено.');
    return;
  }
  reminderSettings = values;
  renderDue();
  showSettingsSaved();
}

// ----- 6в. Виды: #tasks и #reminders -----
function goToView(/** @type {string} */ view) {
  location.hash = view;
  renderView();
}

// Показывает вид по адресу. Неизвестный адрес открывает #tasks.
function renderView() {
  const view = reminderSettings && location.hash === '#reminders' ? 'reminders' : 'tasks';
  // Адрес с «=» не трогаем: так Supabase передаёт вход по ссылке из письма
  // и через Google (#access_token=…), его читает SDK
  if (view === 'tasks' && location.hash !== '' && location.hash !== '#tasks' &&
      location.hash.indexOf('=') === -1) {
    try {
      history.replaceState(null, '', '#tasks');
    } catch (error) {
      console.warn('Не удалось изменить адрес:', error);
    }
  }
  if (view === shownView) {
    return;
  }
  const firstTime = shownView === null;
  shownView = view;
  viewTasks.hidden = view !== 'tasks';
  viewReminders.hidden = view !== 'reminders';
  if (view === 'reminders') {
    fillSettingsForm();
    renderSettings();
  }
  if (!firstTime) {
    window.scrollTo(0, 0);
  }
}

// ----- 7. Отображение списка -----
function renderTasks() {
  renderStats();
  renderDue();
  renderSettings();

  // Запоминаем, в каком поле формы редактирования стоял курсор,
  // чтобы вернуть его туда после перерисовки
  const active = document.activeElement;
  let focusedField = null;
  if (active && taskList.contains(active) && active.closest('.edit-form')) {
    focusedField = active.classList[0];
  }

  // Очищаем список перед перерисовкой
  taskList.innerHTML = '';

  const visibleTasks = getVisibleTasks();

  // Подходящая надпись, когда показывать нечего
  if (mode === 'loading' && authUnconfirmed) {
    emptyMessage.textContent = 'Задачи аккаунта появятся, когда восстановится связь с сервером.';
    emptyMessage.hidden = false;
  } else if (mode === 'loading' || listState === 'loading') {
    emptyMessage.textContent = 'Загрузка задач…';
    emptyMessage.hidden = false;
  } else if (listState === 'error') {
    emptyMessage.textContent = 'Не удалось загрузить задачи из облака. Обновите страницу или повторите позже.';
    emptyMessage.hidden = false;
  } else if (tasks.length === 0) {
    emptyMessage.textContent = 'Задач пока нет';
    emptyMessage.hidden = false;
  } else if (visibleTasks.length === 0) {
    emptyMessage.textContent = 'Ничего не найдено';
    emptyMessage.hidden = false;
  } else {
    emptyMessage.hidden = true;
  }

  // Выполненные — отдельной группой внизу, чтобы не путались с остальными.
  // Внутри группы порядок прежний
  const doneTasks = visibleTasks.filter(function (/** @type {Task} */ t) { return t.status === 'done'; });
  const openTasks = visibleTasks.filter(function (/** @type {Task} */ t) { return t.status !== 'done'; });

  function appendTask(/** @type {Task} */ task) {
    const item = task.id === editingId ? createEditItem(task) : createTaskItem(task);
    taskList.appendChild(item);
  }

  openTasks.forEach(appendTask);
  if (doneTasks.length > 0) {
    const heading = document.createElement('li');
    heading.className = 'task-group-title';
    heading.textContent = 'Выполненные (' + doneTasks.length + ')';
    taskList.appendChild(heading);
    doneTasks.forEach(appendTask);
  }

  if (focusedField) {
    const field = taskList.querySelector('.edit-form .' + focusedField);
    if (field) {
      field.focus();
    }
  }
}

// Обычная карточка задачи
function createTaskItem(/** @type {Task} */ task) {
  const item = document.createElement('li');
  item.className = 'task-item priority-' + task.priority;
  if (task.status === 'done') {
    item.classList.add('done');
  }
  if (isOverdue(task)) {
    item.classList.add('overdue');
  }

  // Галочка: поставили — «Готово», сняли — «К выполнению»
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'task-checkbox';
  checkbox.checked = task.status === 'done';
  checkbox.title = 'Отметить выполненной';
  checkbox.setAttribute('aria-label', 'Отметить выполненной');
  checkbox.addEventListener('change', function () {
    toggleTask(task.id);
  });

  // Текст: название, метки, приоритет и срок
  const info = document.createElement('div');
  info.className = 'task-info';

  const title = document.createElement('span');
  title.className = 'task-title';
  title.textContent = task.title; // textContent — безопасный вывод текста

  const badges = document.createElement('div');
  badges.className = 'task-badges';
  badges.appendChild(createBadge(STATUS_LABELS[task.status], 'status-' + task.status));
  if (isOverdue(task)) {
    badges.appendChild(createBadge('Просрочено', 'badge-overdue'));
  }

  const meta = document.createElement('span');
  meta.className = 'task-meta';
  // Срок — отдельной строкой и первым: серым в общей строке его плохо видели
  const due = document.createElement('span');
  due.className = task.deadline ? 'task-due' : 'task-due empty';
  due.textContent = 'Срок: ' + formatDeadline(task.deadline);
  const period = task.periodId ? findPeriod(task.periodId) : null;
  meta.append(due, 'Приоритет: ' + PRIORITY_LABELS[task.priority] +
    (period ? ' · Период: ' + period.title : ''));

  info.appendChild(title);
  info.appendChild(badges);
  info.appendChild(meta);

  // Действия: смена статуса, редактирование, удаление
  const actions = document.createElement('div');
  actions.className = 'task-actions';

  const statusSelect = createSelect(STATUS_LABELS, task.status, 'task-status-select', 'Статус задачи');
  statusSelect.addEventListener('change', function () {
    setStatus(task.id, statusSelect.value);
  });

  const editButton = document.createElement('button');
  editButton.type = 'button';
  editButton.className = 'task-edit';
  editButton.textContent = 'Изменить'; // словом: значок ✎ люди не замечали
  editButton.title = 'Изменить название, приоритет или срок';
  editButton.setAttribute('aria-label', 'Изменить задачу «' + task.title + '»');
  editButton.addEventListener('click', function () {
    startEdit(task.id);
  });

  const deleteButton = document.createElement('button');
  deleteButton.type = 'button';
  deleteButton.className = 'task-delete';
  deleteButton.textContent = '✕';
  deleteButton.title = 'Удалить задачу';
  deleteButton.setAttribute('aria-label', 'Удалить задачу «' + task.title + '»');
  deleteButton.addEventListener('click', function () {
    deleteTask(task.id);
  });

  // Пока сервер не ответил, повторные действия с задачей недоступны
  if (pendingIds.has(task.id)) {
    item.classList.add('pending');
    item.setAttribute('aria-busy', 'true');
    checkbox.disabled = true;
    statusSelect.disabled = true;
    editButton.disabled = true;
    deleteButton.disabled = true;
  }

  actions.appendChild(statusSelect);
  actions.appendChild(editButton);
  actions.appendChild(deleteButton);

  item.appendChild(checkbox);
  item.appendChild(info);
  item.appendChild(actions);
  return item;
}

// Карточка в режиме редактирования (маленькая форма)
function createEditItem(/** @type {Task} */ task) {
  // Поля заполняются из черновика, если он есть (несохранённые правки)
  syncDraft(task);
  /** @type {Record<string, any>} */
  const values = editDraft || task;

  const item = document.createElement('li');
  item.className = 'task-item editing priority-' + task.priority;

  const form = document.createElement('form');
  form.className = 'edit-form';

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'edit-title';
  titleInput.value = values.title;
  titleInput.maxLength = 1000; // как ограничение в базе данных
  titleInput.setAttribute('aria-label', 'Название задачи');

  const row = document.createElement('div');
  row.className = 'edit-row';

  const prioritySelect = createSelect(PRIORITY_LABELS, values.priority, 'edit-priority', 'Приоритет');

  const deadlineInput = document.createElement('input');
  deadlineInput.type = 'date';
  deadlineInput.className = 'edit-deadline';
  deadlineInput.value = values.deadline;
  deadlineInput.setAttribute('aria-label', 'Срок');

  const statusSelect = createSelect(STATUS_LABELS, values.status, 'edit-status', 'Статус');

  // Период — только в аккаунте, когда периоды есть
  const periodSelect = periodsInUse()
    ? createSelect(periodOptions(), values.periodId || '', 'edit-period', 'Период')
    : null;

  // Каждое изменение поля сразу записывается в черновик
  function saveDraft() {
    editDraft = {
      title: titleInput.value,
      priority: prioritySelect.value,
      deadline: deadlineInput.value,
      status: statusSelect.value,
      periodId: periodSelect ? periodSelect.value : (values.periodId || '')
    };
  }
  form.addEventListener('input', saveDraft);
  form.addEventListener('change', saveDraft);

  row.appendChild(prioritySelect);
  row.appendChild(deadlineInput);
  row.appendChild(statusSelect);
  if (periodSelect) {
    row.appendChild(periodSelect);
  }

  const buttons = document.createElement('div');
  buttons.className = 'edit-buttons';

  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'btn-secondary';
  cancelButton.textContent = 'Отмена';
  cancelButton.addEventListener('click', cancelEdit);

  const saveButton = document.createElement('button');
  saveButton.type = 'submit';
  saveButton.className = 'btn btn-small';
  saveButton.textContent = 'Сохранить';

  // Идёт сохранение на сервер — форма остаётся открытой с введёнными данными
  if (pendingIds.has(task.id)) {
    item.classList.add('pending');
    item.setAttribute('aria-busy', 'true');
    saveButton.disabled = true;
    saveButton.textContent = 'Сохранение…';
    cancelButton.disabled = true;
  }

  buttons.appendChild(cancelButton);
  buttons.appendChild(saveButton);

  form.appendChild(titleInput);
  form.appendChild(row);
  form.appendChild(buttons);

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (pendingIds.has(task.id)) {
      return;
    }
    /** @type {Record<string, any>} */
    const changes = {
      title: titleInput.value,
      priority: prioritySelect.value,
      deadline: deadlineInput.value,
      status: statusSelect.value
    };
    if (periodSelect) {
      changes.periodId = periodSelect.value;
    }
    updateTask(task.id, changes);
  });

  // Клавиша Esc отменяет редактирование
  form.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && !pendingIds.has(task.id)) {
      cancelEdit();
    }
  });

  item.appendChild(form);
  return item;
}

// ----- 8. Статусы -----

// Галочка: «Готово» <-> «К выполнению»
function toggleTask(/** @type {string} */ id) {
  const task = findTask(id);
  if (!task) {
    return;
  }
  const nextStatus = task.status === 'done' ? 'todo' : 'done';
  if (mode === 'cloud') {
    return changeStatusCloud(id, nextStatus);
  }
  if (mode !== 'guest') {
    return;
  }
  task.status = nextStatus;
  saveTasks();
  renderTasks();
}

// Выбор статуса из выпадающего списка и «Готово» в блоке «Сроки рядом».
// Гость: true — сохранено. Аккаунт: Promise<boolean>.
function setStatus(/** @type {string} */ id, /** @type {string} */ status) {
  const task = findTask(id);
  if (!task || !STATUS_LABELS[status]) {
    return;
  }
  if (mode === 'cloud') {
    return changeStatusCloud(id, status);
  }
  if (mode !== 'guest') {
    return;
  }
  task.status = status;
  const saved = saveTasks();
  renderTasks();
  return saved;
}

// Смена статуса в режиме «Аккаунт». Перерисовка сразу возвращает
// галочку и список в прежнее положение; новый статус появится
// только после ответа сервера.
function changeStatusCloud(/** @type {string} */ id, /** @type {string} */ status) {
  if (pendingIds.has(id)) {
    renderTasks();
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  pendingIds.add(id);
  renderTasks();

  return TechRegCloud.updateTask(id, { status: status }).then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return false;
    }
    pendingIds.delete(id);
    if (result.error) {
      handleCloudWriteError(result.error, id, 'Статус не изменён');
      renderTasks();
      return false;
    }
    const task = findTask(id);
    if (task) {
      Object.assign(task, result.data);
    }
    clearCloudError();
    renderTasks();
    return true;
  });
}

// ----- 9. Редактирование -----
// Есть ли в черновике правки, отличающиеся от сохранённой задачи
function hasUnsavedChanges() {
  const task = editingId === null ? null : findTask(editingId);
  if (!task || !editDraft) {
    return false;
  }
  return editDraft.title !== task.title ||
    editDraft.priority !== task.priority ||
    editDraft.deadline !== task.deadline ||
    editDraft.status !== task.status ||
    (editDraft.periodId || '') !== (task.periodId || '');
}

function startEdit(/** @type {string} */ id) {
  const task = findTask(id);
  if (!task) {
    return;
  }

  // Переход к другой задаче не должен молча терять несохранённые правки
  if (editingId !== null && editingId !== id && hasUnsavedChanges()) {
    const discard = confirm('В другой задаче есть несохранённые изменения. Отменить их?');
    if (!discard) {
      return;
    }
  }

  editingId = id;
  editDraft = {
    title: task.title,
    priority: task.priority,
    deadline: task.deadline,
    status: task.status,
    periodId: task.periodId || ''
  };
  editBase = Object.assign({}, editDraft);
  renderTasks();
  const input = taskList.querySelector('.edit-title');
  if (input) {
    input.focus();
  }
}

// Поля, которые в форме не меняли, показывают то, что в задаче сейчас:
// задачу могли изменить в другой вкладке или на другом устройстве
function syncDraft(/** @type {Task} */ task) {
  if (!editDraft || !editBase) {
    return;
  }
  Object.keys(editBase).forEach(function (name) {
    if (editDraft[name] === editBase[name]) {
      editDraft[name] = task[name] || '';
      editBase[name] = editDraft[name];
    }
  });
}

function cancelEdit() {
  editingId = null;
  editDraft = null;
  renderTasks();
}

function updateTask(/** @type {string} */ id, /** @type {Record<string, any>} */ changes) {
  const task = findTask(id);
  if (!task) {
    return false;
  }

  const cleanTitle = changes.title.trim();
  if (cleanTitle === '') {
    alert('Введите название задачи');
    return false;
  }

  /** @type {Record<string, any>} */
  const fields = {
    title: cleanTitle,
    priority: PRIORITY_LABELS[changes.priority] ? changes.priority : task.priority,
    deadline: changes.deadline || '',
    status: STATUS_LABELS[changes.status] ? changes.status : task.status
  };
  if (mode === 'cloud') {
    if (Object.prototype.hasOwnProperty.call(changes, 'periodId') && periodsInUse()) {
      fields.periodId = changes.periodId;
    }
  } else if (mode !== 'guest') {
    return false;
  }

  // Из открытой формы сохраняется только то, что в ней изменили: иначе старая
  // форма вернула бы прежние значения (например, отменила «Готово»)
  if (editingId === id && editBase) {
    Object.keys(fields).forEach(function (name) {
      if (fields[name] === editBase[name]) {
        delete fields[name];
      }
    });
    if (Object.keys(fields).length === 0) {
      cancelEdit();
      return mode === 'cloud' ? Promise.resolve(true) : true;
    }
  }
  if (mode === 'cloud') {
    return updateTaskCloud(id, fields);
  }

  Object.assign(task, fields);

  editingId = null;
  editDraft = null;
  saveTasks();
  renderTasks();
  return true;
}

// Редактирование в режиме «Аккаунт»: форма закрывается только после
// успешного сохранения; при ошибке введённые данные остаются в форме.
function updateTaskCloud(/** @type {string} */ id, /** @type {Record<string, any>} */ fields) {
  const generation = cloudGeneration;
  pendingIds.add(id);
  renderTasks();

  return TechRegCloud.updateTask(id, fields).then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return false;
    }
    pendingIds.delete(id);
    if (result.error) {
      handleCloudWriteError(result.error, id, 'Изменения не сохранены');
      renderTasks();
      return false;
    }
    const task = findTask(id);
    if (task) {
      Object.assign(task, result.data);
    }
    if (editingId === id) {
      editingId = null;
      editDraft = null;
    }
    clearCloudError();
    renderTasks();
    return true;
  });
}

// ----- 10. Удаление (с подтверждением) -----
function deleteTask(/** @type {string} */ id) {
  const task = findTask(id);
  if (!task) {
    return;
  }

  const confirmed = confirm('Удалить задачу «' + task.title + '»?');
  if (!confirmed) {
    return; // пользователь нажал «Отмена»
  }

  if (mode === 'cloud') {
    return deleteTaskCloud(id);
  }
  if (mode !== 'guest') {
    return;
  }

  tasks = tasks.filter(function (t) { return t.id !== id; });
  if (editingId === id) {
    editingId = null;
    editDraft = null;
  }
  saveTasks();
  renderTasks();
}

// Удаление в режиме «Аккаунт»: задача исчезает только после того,
// как сервер подтвердил удаление.
function deleteTaskCloud(/** @type {string} */ id) {
  const generation = cloudGeneration;
  pendingIds.add(id);
  renderTasks();

  return TechRegCloud.deleteTask(id).then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return false;
    }
    pendingIds.delete(id);
    if (result.error) {
      handleCloudWriteError(result.error, id, 'Задача не удалена');
      renderTasks();
      return false;
    }
    tasks = tasks.filter(function (t) { return t.id !== id; });
    if (editingId === id) {
      editingId = null;
      editDraft = null;
    }
    clearCloudError();
    renderTasks();
    return true;
  });
}

// ----- 11. Сохранение и загрузка (гостевой режим, localStorage) -----
// Возвращает true, если задачи сохранены
function saveTasks() {
  // В режиме «Аккаунт» localStorage с гостевыми задачами не трогаем
  if (mode !== 'guest') {
    return false;
  }
  if (protectStoredData) {
    // Не перезаписываем повреждённые данные, у которых нет резервной копии
    showNotice('Изменения не сохраняются: в памяти браузера лежат повреждённые данные, ' +
      'и сделать их резервную копию не удалось. Освободите место в браузере и перезагрузите страницу.', 'save-error');
    return false;
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
    // Сохранение снова работает — убираем прежнее сообщение об ошибке
    if (noticeKind === 'save-error') {
      hideNotice();
    }
    return true;
  } catch (error) {
    // Например, память переполнена или браузер запрещает хранение данных
    console.warn('Не удалось сохранить задачи:', error);
    showNotice('Не удалось сохранить изменения в памяти браузера — после перезагрузки страницы они пропадут. ' +
      'Возможно, память браузера переполнена или сохранение данных запрещено.', 'save-error');
    return false;
  }
}

// Читает сохранённую строку с задачами (null — данных нет или чтение запрещено)
function readStoredTasks() {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch (error) {
    console.warn('Не удалось прочитать задачи:', error);
    return null;
  }
}

// Сохраняет исходную строку под отдельным ключом. Возвращает ключ или null.
/**
 * @param {any} raw
 * @param {string} [prefix]
 */
function backupRawData(raw, prefix) {
  const key = (prefix || BACKUP_KEY_PREFIX) + new Date().toISOString();
  try {
    localStorage.setItem(key, raw);
    return key;
  } catch (error) {
    console.warn('Не удалось сохранить резервную копию:', error);
    return null;
  }
}

// Разбирает строку из памяти браузера.
// damaged = true, если строка повреждена или часть задач пришлось отбросить.
function parseTasks(/** @type {any} */ raw) {
  if (!raw) {
    return { tasks: [], damaged: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn('Не удалось загрузить задачи:', error);
    return { tasks: [], damaged: true };
  }
  if (!Array.isArray(parsed)) {
    return { tasks: [], damaged: true };
  }

  // Оставляем только корректные задачи
  const valid = parsed.filter(function (t) {
    return t && typeof t.id === 'string' && typeof t.title === 'string';
  });

  const result = valid.map(function (t) {
    // Перевод задач Этапа 2 (поле done) на статусы
    let status = t.status;
    if (!STATUS_LABELS[status]) {
      status = t.done === true ? 'done' : 'todo';
    }
    return {
      id: t.id,
      title: t.title,
      priority: PRIORITY_LABELS[t.priority] ? t.priority : 'medium',
      deadline: typeof t.deadline === 'string' ? t.deadline : '',
      status: status
    };
  });

  return { tasks: result, damaged: valid.length !== parsed.length };
}

// Загружает задачи. Повреждённые данные не теряются: сначала
// делается их резервная копия, и пользователь видит сообщение.
function loadTasks(/** @type {unknown} */ raw) {
  const result = parseTasks(raw);
  if (result.damaged) {
    const backupKey = backupRawData(raw);
    if (backupKey) {
      showNotice('Часть сохранённых данных повреждена и не загружена. ' +
        'Исходные данные сохранены в памяти браузера под ключом «' + backupKey + '».', 'data');
    } else {
      protectStoredData = true;
      showNotice('Часть сохранённых данных повреждена и не загружена. Сделать резервную копию не удалось, ' +
        'поэтому изменения не будут сохраняться, чтобы не затереть старые данные.', 'save-error');
    }
  }
  return result.tasks;
}

// ----- 12. Обработчики событий -----

// Отправка формы новой задачи
taskForm.addEventListener('submit', function (/** @type {Event} */ event) {
  event.preventDefault(); // не перезагружать страницу

  if (taskSubmitButton.disabled) {
    return; // предыдущая задача ещё сохраняется на сервере
  }

  const added = addTask(
    taskTitleInput.value,
    taskPrioritySelect.value,
    taskDeadlineInput.value
  );

  // Очищаем форму для следующей задачи — только если задача сохранена
  function clearForm() {
    taskTitleInput.value = '';
    taskPrioritySelect.value = 'medium';
    taskDeadlineInput.value = '';
    taskTitleInput.focus();
  }

  if (added === true) {
    clearForm(); // гостевой режим: сохранено сразу
  } else if (added && typeof added.then === 'function') {
    // Режим «Аккаунт»: ждём ответа сервера, введённое не стираем
    taskSubmitButton.disabled = true;
    added.then(function (/** @type {boolean} */ saved) {
      taskSubmitButton.disabled = false;
      if (saved) {
        clearForm();
      }
    });
  }
});

// Поиск — срабатывает при каждом вводе символа
sortOrderSelect.addEventListener('change', renderTasks);
loadFeatureFlags();

searchInput.addEventListener('input', function () {
  filters.search = searchInput.value;
  renderTasks();
});

filterStatusSelect.addEventListener('change', function () {
  filters.status = filterStatusSelect.value;
  renderTasks();
});

filterPrioritySelect.addEventListener('change', function () {
  filters.priority = filterPrioritySelect.value;
  renderTasks();
});

filterResetButton.addEventListener('click', resetFilters);

noticeCloseButton.addEventListener('click', hideNotice);

// «Войти» в блоке «Сроки рядом» и в настройках — к форме входа вверху страницы
[dueLoginButton, settingsLoginButton].forEach(function (button) {
  button.addEventListener('click', function () {
    focusField(authEmailInput);
  });
});

// Настройки напоминаний и переходы между видами
dueSettingsButton.addEventListener('click', function () { goToView('reminders'); });
settingsBackButton.addEventListener('click', function () { goToView('tasks'); });
settingsCancelButton.addEventListener('click', function () { goToView('tasks'); });
settingsForm.addEventListener('submit', function (/** @type {Event} */ event) {
  event.preventDefault();
  saveSettings();
});
// Изменили флажок — прежнее сообщение («сохранены», ошибка) больше не относится
settingsForm.addEventListener('change', function () {
  showSettingsMessage();
});
window.addEventListener('hashchange', renderView);

// Задачи изменились в другой вкладке — подхватываем их,
// чтобы вкладки не затирали изменения друг друга
window.addEventListener('storage', function (event) {
  // В режиме «Аккаунт» гостевые задачи из других вкладок не показываем
  if (mode !== 'guest') {
    return;
  }
  // event.key === null — память браузера очищена целиком
  if (event.key === SETTINGS_KEY || event.key === null) {
    reminderSettings = loadGuestSettings();
    fillSettingsForm();
    renderDue();
  }
  if (event.key !== STORAGE_KEY && event.key !== null) {
    return;
  }

  tasks = loadTasks(event.key === null ? null : event.newValue);

  if (editingId !== null && !findTask(editingId)) {
    editingId = null;
    editDraft = null;
    showNotice('Задача, которую вы редактировали, была удалена в другой вкладке.', 'info');
  }
  renderTasks();
});

// ----- 13. Режимы «Гость» и «Аккаунт» -----

// Сколько гостевых задач лежит в этом браузере (без изменения данных)
function countGuestTasks() {
  return parseTasks(readStoredTasks()).tasks.length;
}

// Способы входа текущего аккаунта. Supabase хранит их в user.app_metadata.providers
// (например ['email', 'google']); запасной вариант — user.identities[].provider.
// Если вход через Google и по почте ведёт в один аккаунт, здесь будут оба.
function getLoginMethods(/** @type {CloudUser} */ user) {
  if (!user) return [];
  let list = user.app_metadata && Array.isArray(user.app_metadata.providers)
    ? user.app_metadata.providers
    : [];
  if (list.length === 0 && Array.isArray(user.identities)) {
    list = user.identities.map(function (/** @type {any} */ identity) { return identity && identity.provider; });
  }
  /** @type {any[]} */
  const result = [];
  list.forEach(function (/** @type {string} */ name) {
    if (typeof name === 'string' && name !== '' && result.indexOf(name) === -1) result.push(name);
  });
  return result;
}

function renderLoginMethods() {
  const methods = mode === 'cloud' ? getLoginMethods(currentUser) : [];
  authUserProviders.textContent = methods.length ? 'Способы входа: ' + methods.join(', ') : '';
  authUserProviders.hidden = methods.length === 0;
}

// Обновляет блок «Аккаунт» над статистикой
function renderAuthPanel() {
  authHint.textContent = '';
  renderLoginMethods(); // вне режима «Аккаунт» строка очищается и скрывается
  authImportButton.hidden = true;
  authGoogleButton.hidden = !(cloudAvailable && mode === 'guest' && TechRegCloud.isGoogleEnabled());
  renderPeriods();
  renderAdmin();
  renderPhoneLink();
  renderWhatsApp();
  renderPhoneLogin();

  if (!cloudAvailable) {
    authModeBadge.textContent = 'Гостевой режим';
    authModeBadge.className = 'badge auth-mode-guest';
    authText.textContent = 'Задачи хранятся только в этом браузере.';
    authForm.hidden = true;
    authUserBox.hidden = true;
    authHint.textContent = getCloudUnavailableReason();
    return;
  }

  if (mode === 'loading') {
    authModeBadge.className = 'badge auth-mode-guest';
    authForm.hidden = true;
    authUserBox.hidden = true;
    if (authUnconfirmed) {
      authModeBadge.textContent = 'Нет связи';
      authText.textContent = 'Не удалось подтвердить вход: нет связи с сервером.';
      authHint.textContent = 'Вы не вышли из аккаунта, новое письмо не нужно. ' +
        'Вход восстановится автоматически, когда появится связь (быстрее — обновите страницу).';
    } else {
      authModeBadge.textContent = 'Проверка входа…';
      authText.textContent = authCheckSlow
        ? 'Проверка занимает больше обычного — возможно, нет связи с сервером.'
        : '';
    }
    return;
  }

  if (mode === 'guest') {
    authModeBadge.textContent = 'Гостевой режим';
    authModeBadge.className = 'badge auth-mode-guest';
    authText.textContent = 'Задачи хранятся только в этом браузере. Войдите, чтобы хранить задачи в аккаунте.';
    authForm.hidden = false;
    authUserBox.hidden = true;
    authHint.textContent = 'Вход запоминается отдельно в каждом браузере и для каждого адреса сайта ' +
      '(например, localhost и 127.0.0.1 — разные адреса).';
    return;
  }

  // mode === 'cloud'
  authModeBadge.textContent = 'Аккаунт';
  authModeBadge.className = 'badge auth-mode-cloud';
  authText.textContent = 'Задачи хранятся в облаке.';
  authForm.hidden = true;
  authUserBox.hidden = false;
  authUserEmail.textContent = currentUser && currentUser.email ? currentUser.email : '';

  const guestCount = countGuestTasks();
  if (guestCount > 0) {
    authHint.textContent = 'Гостевых задач в этом браузере: ' + guestCount +
      '. Их можно перенести в аккаунт: в облаке появятся копии, в браузере задачи останутся. ' +
      'Повторный перенос не создаёт дублей и не меняет уже перенесённые задачи.';
    authImportButton.hidden = false;
    authImportButton.disabled = importBusy;
    authImportButton.textContent = importBusy
      ? 'Перенос…'
      : 'Перенести гостевые задачи в аккаунт (' + guestCount + ')';
  }
}

// ----- Привязка телефона к аккаунту -----
// Номер считается привязанным, только если Supabase Auth подтвердил его кодом
// (phone_confirmed_at). Запрошенный, но не подтверждённый номер не показывается
// как привязанный.
function renderPhoneLink() {
  const visible = cloudAvailable && mode === 'cloud' && TechRegCloud.isPhoneLinkEnabled();
  authPhoneBox.hidden = !visible;
  if (!visible) {
    return;
  }
  const confirmed = currentUser && currentUser.phone && currentUser.phone_confirmed_at;
  authPhoneStatus.textContent = confirmed
    ? 'Телефон +' + String(currentUser.phone).replace(/^\+/, '') + ' подтверждён и привязан к аккаунту.'
    : (phonePending ? 'Код отправлен на ' + phonePending + '. Номер будет привязан только после подтверждения кодом.'
                    : 'Телефон не привязан.');
  authPhoneCodeRow.hidden = !phonePending;
  authPhoneSendButton.disabled = phoneBusy;
  authPhoneVerifyButton.disabled = phoneBusy;
}

function requestPhoneCode() {
  if (phoneBusy || mode !== 'cloud') {
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  phoneBusy = true;
  renderPhoneLink();
  return TechRegCloud.requestPhoneLink(authPhoneInput.value).then(function (/** @type {any} */ result) {
    phoneBusy = false;
    if (generation !== cloudGeneration) {
      return false;
    }
    if (result.error) {
      showNotice('Код не отправлен: ' + result.error.message, 'save-error');
      renderPhoneLink();
      return false;
    }
    phonePending = result.data;
    authPhoneCodeInput.value = '';
    showNotice('Код отправлен на ' + phonePending + '. Введите его, чтобы привязать номер.', 'info');
    renderPhoneLink();
    return true;
  });
}

function verifyPhoneCode() {
  if (phoneBusy || mode !== 'cloud' || !phonePending) {
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  const userIdBefore = currentUser && currentUser.id;
  phoneBusy = true;
  renderPhoneLink();
  return TechRegCloud.verifyPhoneLink(phonePending, authPhoneCodeInput.value).then(function (/** @type {any} */ result) {
    phoneBusy = false;
    if (generation !== cloudGeneration) {
      return false;
    }
    if (result.error) {
      showNotice('Телефон не подтверждён: ' + result.error.message, 'save-error');
      renderPhoneLink();
      return false;
    }
    // Привязка не должна менять пользователя: тот же user.id
    if (!result.data || result.data.id !== userIdBefore) {
      showNotice('Телефон не привязан: код относится к другому аккаунту.', 'save-error');
      renderPhoneLink();
      return false;
    }
    currentUser = result.data;
    phonePending = null;
    authPhoneCodeInput.value = '';
    showNotice('Телефон подтверждён и привязан к этому аккаунту.', 'info');
    renderPhoneLink();
    return true;
  });
}

// ----- Привязка номера через WhatsApp -----
// Номер считается привязанным, только когда сервер получил сообщение с кодом
// (запись в whatsapp_links). Выданный, но не отправленный код — не привязка.
function renderWhatsApp() {
  const visible = cloudAvailable && mode === 'cloud' && TechRegCloud.isWhatsAppEnabled();
  authWaBox.hidden = !visible;
  if (!visible) {
    return;
  }
  if (waPending && Date.now() >= waPending.expiresAt) {
    waPending = null;
    authWaStatus.textContent = 'Срок действия кода истёк. Запросите новый код.';
  } else if (waPending) {
    authWaStatus.textContent = 'Отправьте код в WhatsApp на номер ' + TechRegCloud.getWhatsAppNumber() +
      ' с номера ' + waPending.phone + '. В ответ придёт запрос с частично скрытым email аккаунта: ' +
      'если это ваш аккаунт, ответьте «ДА». Номер будет привязан только после подтверждения.';
  } else if (waLink) {
    authWaStatus.textContent = 'WhatsApp ' + waLink.phone + ' подтверждён и привязан к аккаунту.';
  } else if (!authWaStatus.textContent || authWaStatus.textContent.indexOf('истёк') === -1) {
    authWaStatus.textContent = 'WhatsApp не привязан.';
  }
  authWaPending.hidden = !waPending;
  authWaCode.textContent = waPending ? waPending.code : '';
  authWaOpen.href = waPending
    ? 'https://wa.me/' + TechRegCloud.getWhatsAppNumber().replace(/^\+/, '') + '?text=' + encodeURIComponent(waPending.code)
    : '#';
  authWaRequestButton.disabled = waBusy;
  authWaCheckButton.disabled = waBusy;
  // Отвязать можно только подтверждённую привязку
  authWaUnlinkButton.hidden = !(waLink && !waPending);
  authWaUnlinkButton.disabled = waBusy;
}

// Отвязка номера: только после подтверждения; номер перестаёт быть способом входа
function unlinkWhatsApp() {
  if (waBusy || mode !== 'cloud' || !waLink) {
    return Promise.resolve(false);
  }
  if (!window.confirm('Отвязать номер ' + waLink.phone + ' от аккаунта? Входить по этому номеру станет нельзя. ' +
      'Вход по email сохранится.')) {
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  waBusy = true;
  renderWhatsApp();
  return TechRegCloud.unlinkWhatsApp().then(function (/** @type {any} */ result) {
    waBusy = false;
    if (generation !== cloudGeneration) {
      return false;
    }
    if (result.error) {
      showNotice('Номер не отвязан: ' + result.error.message, 'save-error');
      renderWhatsApp();
      return false;
    }
    const status = result.data.status;
    if (status === 'only_login_method') {
      showNotice('Номер не отвязан: это единственный способ входа в аккаунт. Сначала подтвердите email.', 'save-error');
      renderWhatsApp();
      return false;
    }
    waLink = null;
    authWaStatus.textContent = '';
    showNotice(status === 'unlinked' ? 'Номер отвязан. Входить по нему больше нельзя.' : 'Номер уже не привязан.', 'info');
    renderWhatsApp();
    return status === 'unlinked';
  });
}

function loadWhatsAppLink() {
  if (!(cloudAvailable && TechRegCloud.isWhatsAppEnabled())) {
    return Promise.resolve(null);
  }
  const generation = cloudGeneration;
  return TechRegCloud.getWhatsAppLink().then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return null;
    }
    if (!result.error) {
      waLink = result.data;
    }
    renderWhatsApp();
    return result;
  });
}

function requestWhatsAppCode() {
  if (waBusy || mode !== 'cloud') {
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  waBusy = true;
  renderWhatsApp();
  return TechRegCloud.requestWhatsAppCode(authWaInput.value).then(function (/** @type {any} */ result) {
    waBusy = false;
    if (generation !== cloudGeneration) {
      return false;
    }
    if (result.error) {
      showNotice('Код не получен: ' + result.error.message, 'save-error');
      renderWhatsApp();
      return false;
    }
    waPending = result.data;
    authWaStatus.textContent = '';
    showNotice('Код получен. Отправьте его в WhatsApp с номера ' + waPending.phone + '.', 'info');
    renderWhatsApp();
    return true;
  });
}

// Проверка, получил ли сервер сообщение (по кнопке и при возвращении на вкладку)
function checkWhatsAppLink(/** @type {boolean} */ quiet) {
  if (waBusy || mode !== 'cloud' || !waPending) {
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  const expected = waPending.phone;
  waBusy = true;
  renderWhatsApp();
  return TechRegCloud.getWhatsAppLink().then(function (/** @type {any} */ result) {
    waBusy = false;
    if (generation !== cloudGeneration) {
      return false;
    }
    if (result.error) {
      if (!quiet) {
        showNotice('Не удалось проверить привязку: ' + result.error.message, 'save-error');
      }
      renderWhatsApp();
      return false;
    }
    waLink = result.data;
    if (waLink && waLink.phone === expected) {
      waPending = null;
      showNotice('WhatsApp подтверждён и привязан к этому аккаунту.', 'info');
      renderWhatsApp();
      return true;
    }
    if (!quiet) {
      showNotice('Сообщение с кодом ещё не получено. Отправьте код в WhatsApp и проверьте ещё раз.', 'info');
    }
    renderWhatsApp();
    return false;
  });
}

// ----- Вход по номеру телефона (только существующий аккаунт) -----
function renderPhoneLogin() {
  const visible = cloudAvailable && mode === 'guest' && TechRegCloud.isPhoneLoginEnabled();
  authLoginBox.hidden = !visible;
  if (!visible) {
    return;
  }
  authLoginCodeRow.hidden = !loginPhonePending;
  authLoginSendButton.disabled = loginBusy;
  authLoginVerifyButton.disabled = loginBusy;
}

function requestLoginCode() {
  if (loginBusy || mode !== 'guest') {
    return Promise.resolve(false);
  }
  loginBusy = true;
  renderPhoneLogin();
  return TechRegCloud.requestPhoneLogin(authLoginPhone.value).then(function (/** @type {any} */ result) {
    loginBusy = false;
    if (result.error) {
      loginPhonePending = null;
      showNotice('Код не отправлен: ' + result.error.message, 'save-error');
      renderPhoneLogin();
      return false;
    }
    loginPhonePending = result.data;
    authLoginCode.value = '';
    showNotice('Код для входа отправлен на ' + loginPhonePending + '.', 'info');
    renderPhoneLogin();
    return true;
  });
}

// После верного кода Supabase сообщает о входе (onUserChange) — режим «Аккаунт»
function verifyLoginCode() {
  if (loginBusy || mode !== 'guest' || !loginPhonePending) {
    return Promise.resolve(false);
  }
  loginBusy = true;
  renderPhoneLogin();
  return TechRegCloud.verifyPhoneLogin(loginPhonePending, authLoginCode.value).then(function (/** @type {any} */ result) {
    loginBusy = false;
    if (result.error) {
      showNotice('Вход не выполнен: ' + result.error.message, 'save-error');
      renderPhoneLogin();
      return false;
    }
    loginPhonePending = null;
    authLoginCode.value = '';
    renderPhoneLogin();
    return true;
  });
}

// ----- Перенос гостевых задач в аккаунт (только по нажатию) -----
function importGuestTasks() {
  if (mode !== 'cloud' || importBusy) {
    return Promise.resolve(false);
  }
  const guestTasks = parseTasks(readStoredTasks()).tasks;
  if (guestTasks.length === 0) {
    return Promise.resolve(false);
  }
  const confirmed = confirm('Перенести гостевые задачи (' + guestTasks.length + ') в аккаунт? ' +
    'В облаке появятся их копии, задачи в этом браузере не изменятся. ' +
    'Уже перенесённые задачи повторно не создаются и не перезаписываются.');
  if (!confirmed) {
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  importBusy = true;
  renderAuthPanel();
  return TechRegCloud.importLocalTasks(guestTasks).then(function (/** @type {any} */ result) {
    importBusy = false;
    if (generation !== cloudGeneration) {
      return false;
    }
    renderAuthPanel();
    if (result.error) {
      showNotice('Задачи не перенесены: ' + result.error.message, 'save-error');
      return false;
    }
    const r = result.data || {};
    let text = 'Перенос завершён. Добавлено: ' + (r.inserted || 0) +
      '. Уже были в аккаунте: ' + (r.duplicates || 0) + '.';
    if (r.deadline_filled) {
      text += ' Заполнено пустых сроков: ' + r.deadline_filled + '.';
    }
    if (r.invalid) {
      text += ' Пропущено повреждённых: ' + r.invalid + '.';
    }
    showNotice(text, 'info');
    reloadCloudTasks();
    return true;
  });
}

// ----- Рабочие периоды -----
function periodsInUse() {
  return mode === 'cloud' && periodsReady && periods.length > 0;
}

function findPeriod(/** @type {string} */ id) {
  return periods.find(function (p) { return p.id === id; }) || null;
}

// Варианты выбора периода: '' — без периода
function periodOptions() {
  /** @type {Record<string, any>} */
  const options = { '': 'Без периода' };
  periods.forEach(function (p) {
    options[p.id] = p.title + (p.isActive ? ' (активный)' : '');
  });
  return options;
}

function loadPeriods() {
  const generation = cloudGeneration;
  periodsReady = false;
  periods = [];
  return TechRegCloud.checkPeriodsSupport().then(function (/** @type {any} */ support) {
    if (generation !== cloudGeneration) {
      return;
    }
    if (!support.data) {
      renderPeriods(); // таблицы периодов нет — блок скрыт
      return;
    }
    return TechRegCloud.listPeriods().then(function (/** @type {any} */ result) {
      if (generation !== cloudGeneration) {
        return;
      }
      if (result.error) {
        showNotice('Не удалось загрузить периоды: ' + result.error.message, 'save-error');
        return;
      }
      periods = result.data;
      periodsReady = true;
      renderPeriods();
      // Задачи загружены раньше периодов — перезагружаем с полем периода
      reloadCloudTasks();
    });
  });
}

// ----- Админ: все задачи -----
// Сначала спрашиваем сервер, админ ли текущий пользователь. Если роли на
// сервере не настроены (миграция не применена) — ответ «нет», блок скрыт.
function loadAdmin() {
  const generation = cloudGeneration;
  return TechRegCloud.checkIsAdmin().then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return;
    }
    isAdmin = result.data === true;
    renderAdmin();
    if (isAdmin) {
      reloadBackupDate();
      return reloadAdminTasks();
    }
  });
}

// Строка «Последняя успешная копия». Старше двух суток — выделяется красным.
const BACKUP_STALE_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * @param {string} text
 * @param {boolean} [stale]
 */
function showBackupDate(text, stale) {
  adminBackup.textContent = text;
  adminBackup.classList.toggle('backup-stale', stale === true);
}

function reloadBackupDate() {
  const generation = cloudGeneration;
  return TechRegCloud.adminLastBackup().then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration || !isAdmin) {
      return;
    }
    if (result.missing) {
      showBackupDate('');
    } else if (result.error) {
      showBackupDate('Не удалось узнать дату последней копии: ' + result.error.message, true);
    } else if (!result.data) {
      showBackupDate('Резервных копий ещё не было.', true);
    } else {
      const finished = new Date(result.data.finishedAt);
      const stale = Date.now() - finished.getTime() > BACKUP_STALE_MS;
      showBackupDate('Последняя успешная копия: ' +
        finished.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) +
        (stale ? ' — старше двух дней.' : '.'), stale);
    }
  });
}

function reloadAdminTasks() {
  if (!isAdmin || adminState === 'loading') {
    return Promise.resolve();
  }
  const generation = cloudGeneration;
  adminState = 'loading';
  adminError = '';
  renderAdmin();
  return TechRegCloud.adminListTasks().then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return;
    }
    if (result.error) {
      adminState = 'error';
      adminError = result.error.message;
      // Сервер отказал (роль сняли) — список больше не показываем
      if (result.error.kind === 'forbidden') {
        adminTasks = [];
      }
    } else {
      adminState = 'ready';
      adminTasks = result.data;
    }
    renderAdmin();
  });
}

function renderAdmin() {
  adminSection.hidden = !(mode === 'cloud' && isAdmin);
  adminRefreshButton.disabled = adminState === 'loading';
  adminList.innerHTML = '';
  if (adminSection.hidden) {
    adminStatus.textContent = '';
    showBackupDate('');
    return;
  }
  if (adminState === 'loading') {
    adminStatus.textContent = 'Загрузка…';
  } else if (adminState === 'error') {
    adminStatus.textContent = 'Не удалось загрузить все задачи: ' + adminError;
  } else {
    /** @type {Record<string, boolean>} */
    const owners = {};
    adminTasks.forEach(function (t) { owners[t.ownerEmail] = true; });
    adminStatus.textContent = 'Всего задач: ' + adminTasks.length + ', пользователей: ' + Object.keys(owners).length +
      (adminTasks.length >= 1000 ? ' (показаны первые 1000)' : '') + '.';
  }
  adminTasks.forEach(function (task) {
    const item = document.createElement('li');
    item.className = 'period-item admin-item';

    const info = document.createElement('div');
    info.className = 'period-info';
    const title = document.createElement('strong');
    title.className = 'admin-task-title';
    title.textContent = task.title;
    info.appendChild(title);
    info.appendChild(document.createTextNode(' '));
    info.appendChild(createBadge(STATUS_LABELS[task.status] || task.status, 'status-' + task.status));

    const meta = document.createElement('span');
    meta.className = 'period-dates admin-task-meta';
    meta.textContent = (task.ownerEmail || 'владелец неизвестен') +
      ' · приоритет: ' + (PRIORITY_LABELS[task.priority] || task.priority) +
      ' · срок: ' + (task.deadline ? formatDeadline(task.deadline) : 'нет');
    info.appendChild(meta);

    item.appendChild(info);
    adminList.appendChild(item);
  });
}

adminRefreshButton.addEventListener('click', function () {
  reloadBackupDate();
  reloadAdminTasks();
});

function renderPeriods() {
  const visible = mode === 'cloud' && periodsReady;
  periodsSection.hidden = !visible;

  // Выбор периода в форме новой задачи
  const keep = taskPeriodSelect.value;
  taskPeriodSelect.innerHTML = '';
  taskPeriodField.hidden = !periodsInUse();
  if (periodsInUse()) {
    /** @type {Record<string, any>} */
    const options = periodOptions();
    Object.keys(options).forEach(function (value) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = options[value];
      taskPeriodSelect.appendChild(option);
    });
    const active = periods.find(function (p) { return p.isActive; });
    taskPeriodSelect.value = keep && findPeriod(keep) ? keep : (active ? active.id : '');
  }

  periodList.innerHTML = '';
  if (!visible) {
    return;
  }
  if (periods.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'period-item';
    empty.textContent = 'Периодов пока нет.';
    periodList.appendChild(empty);
  }
  periods.forEach(function (period) {
    const item = document.createElement('li');
    item.className = 'period-item';

    const info = document.createElement('div');
    info.className = 'period-info';
    const title = document.createElement('strong');
    title.textContent = period.title;
    info.appendChild(title);
    if (period.isActive) {
      info.appendChild(document.createTextNode(' '));
      info.appendChild(createBadge('Активный', 'status-in_progress'));
    }
    const dates = document.createElement('span');
    dates.className = 'period-dates';
    dates.textContent = formatDeadline(period.startsOn) + ' — ' +
      (period.endsOn ? formatDeadline(period.endsOn) : 'без даты окончания');
    info.appendChild(dates);

    const actions = document.createElement('div');
    actions.className = 'period-actions';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'btn-secondary period-toggle';
    toggle.textContent = period.isActive ? 'Завершить' : 'Сделать активным';
    toggle.disabled = periodBusy;
    toggle.addEventListener('click', function () {
      setPeriodActive(period.id, !period.isActive);
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-secondary period-delete';
    remove.textContent = 'Удалить';
    remove.setAttribute('aria-label', 'Удалить период «' + period.title + '»');
    remove.disabled = periodBusy;
    remove.addEventListener('click', function () {
      deletePeriod(period.id);
    });
    actions.appendChild(toggle);
    actions.appendChild(remove);

    item.appendChild(info);
    item.appendChild(actions);
    periodList.appendChild(item);
  });
}

// Общая обёртка: запрос к серверу, обновление списка, сообщение об ошибке
function runPeriodAction(/** @type {any} */ request, /** @type {string} */ errorPrefix) {
  if (periodBusy) {
    return Promise.resolve(false);
  }
  const generation = cloudGeneration;
  periodBusy = true;
  renderPeriods();
  return request().then(function (/** @type {any} */ result) {
    periodBusy = false;
    if (generation !== cloudGeneration) {
      return false;
    }
    if (result.error) {
      showNotice(errorPrefix + ': ' + result.error.message, 'save-error');
      renderPeriods();
      return false;
    }
    clearCloudError();
    return TechRegCloud.listPeriods().then(function (/** @type {any} */ list) {
      if (generation === cloudGeneration && !list.error) {
        periods = list.data;
      }
      renderPeriods();
      renderTasks();
      return true;
    });
  });
}

function setPeriodActive(/** @type {string} */ id, /** @type {boolean} */ isActive) {
  return runPeriodAction(function () {
    return TechRegCloud.setPeriodActive(id, isActive);
  }, isActive ? 'Период не сделан активным' : 'Период не завершён');
}

function deletePeriod(/** @type {string} */ id) {
  const period = findPeriod(id);
  if (!period || !confirm('Удалить период «' + period.title + '»?')) {
    return Promise.resolve(false);
  }
  return runPeriodAction(function () {
    return TechRegCloud.deletePeriod(id);
  }, 'Период не удалён');
}

// Причина, по которой вход недоступен (из cloud.js)
function getCloudUnavailableReason() {
  if (!window.TechRegCloud) {
    return 'Не удалось загрузить модуль входа (cloud.js).';
  }
  return TechRegCloud.getUnavailableReason();
}

// Переход в гостевой режим: задачи из localStorage
function enterGuest() {
  cloudGeneration++;
  mode = 'guest';
  authUnconfirmed = false;
  authCheckSlow = false;
  currentUser = null;
  listState = 'ready';
  reloadInFlight = null;
  pendingIds.clear();
  editingId = null;
  editDraft = null;

  periods = [];
  periodsReady = false;
  isAdmin = false;
  adminTasks = [];
  adminState = 'idle';
  adminError = '';
  phonePending = null;
  waPending = null;
  waLink = null;
  waBusy = false;
  if (authWaStatus) {
    authWaStatus.textContent = '';
  }
  hideToast(); // название задачи аккаунта не должно остаться на экране
  // Настройки — раньше задач: сообщение о повреждённых задачах важнее
  setSettingsBusy(false);
  reminderSettings = loadGuestSettings();
  fillSettingsForm();
  tasks = loadTasks(readStoredTasks());
  if (!guestLoaded) {
    guestLoaded = true;
    saveTasks(); // сразу сохраняем в новом формате (со статусами)
  }
  renderAuthPanel();
  renderTasks();
}

// Переход в режим «Аккаунт»: задачи пользователя из Supabase.
// Гостевые задачи в localStorage остаются без изменений.
function enterCloud(/** @type {CloudUser} */ user) {
  cloudGeneration++;
  mode = 'cloud';
  authUnconfirmed = false;
  authCheckSlow = false;
  currentUser = user;
  listState = 'loading';
  reloadInFlight = null;
  pendingIds.clear();
  editingId = null;
  editDraft = null;
  tasks = [];
  hideToast();
  // Гостевые настройки к аккаунту не относятся: до ответа сервера — по умолчанию
  setSettingsBusy(false);
  showSettingsMessage();
  reminderSettings = defaultReminderSettings();
  accountSettingsState = 'loading';
  fillSettingsForm();
  // Сообщения об ошибках гостевого сохранения к аккаунту не относятся
  if (noticeKind === 'save-error') {
    hideNotice();
  }
  periods = [];
  periodsReady = false;
  isAdmin = false;
  adminTasks = [];
  adminState = 'idle';
  adminError = '';
  waPending = null;
  waLink = null;
  waBusy = false;
  authWaStatus.textContent = '';
  loginPhonePending = null;
  renderAuthPanel();
  renderTasks();
  reloadCloudTasks();
  loadAccountSettings();
  loadPeriods();
  loadWhatsAppLink();
  loadAdmin();
}

// Загружает (или перезагружает) задачи пользователя с сервера
function reloadCloudTasks() {
  const generation = cloudGeneration;
  reloadInFlight = generation;

  return TechRegCloud.listTasks().then(function (/** @type {any} */ result) {
    if (generation !== cloudGeneration) {
      return;
    }
    reloadInFlight = null;
    lastCloudLoadAt = Date.now();

    if (result.error) {
      // Уже показанный список не стираем; при первой загрузке — сообщение
      if (listState !== 'ready') {
        listState = 'error';
        tasks = [];
      }
      showNotice('Не удалось загрузить задачи: ' + result.error.message, 'save-error');
      renderTasks();
      return;
    }

    tasks = result.data;
    listState = 'ready';
    if (editingId !== null && !findTask(editingId)) {
      editingId = null;
      editDraft = null;
      showNotice('Задача, которую вы редактировали, была удалена на другом устройстве или в другой вкладке.', 'info');
    } else {
      clearCloudError();
    }
    renderTasks();
  });
}

// Вошёл, вышел или сменился пользователь.
// event — событие Supabase ('SIGNED_IN', 'SIGNED_OUT', 'INITIAL_SESSION'…)
/**
 * @param {CloudUser | null} user
 * @param {string} [event]
 */
function applyUser(user, event) {
  if (user) {
    if (mode === 'cloud' && currentUser && currentUser.id === user.id) {
      currentUser = user; // тот же пользователь (например, обновился токен)
      renderLoginMethods(); // мог добавиться способ входа (USER_UPDATED)
      return;
    }
    enterCloud(user);
    return;
  }

  // Сессии нет в ответе, но она сохранена в браузере и выхода не было:
  // значит, сервер просто недоступен. Не показываем «Гостевой режим»,
  // иначе пользователь решит, что вход потерян, и запросит новое письмо.
  if (event !== 'SIGNED_OUT' && TechRegCloud.hasStoredSession()) {
    if (mode === 'loading') {
      markAuthUnconfirmed();
    }
    return;
  }

  if (mode === 'guest') {
    return;
  }
  const wasSignedIn = mode === 'cloud' || authUnconfirmed;
  // Сессия была сохранена при запуске, но сервер её не принял
  const expiredAtStart = mode === 'loading' && hadStoredSessionAtStart;
  hadStoredSessionAtStart = false;
  enterGuest();
  if (wasSignedIn && !signingOut) {
    showNotice('Сеанс входа завершён. Показаны задачи гостевого режима этого браузера. ' +
      'Чтобы вернуться в аккаунт, войдите снова.', 'info');
  } else if (expiredAtStart) {
    showNotice('Сеанс входа истёк или был завершён на другом устройстве. ' +
      'Задачи аккаунта сохранены в облаке — войдите снова, чтобы их увидеть. ' +
      'Сейчас показаны задачи гостевого режима этого браузера.', 'info');
  }
}

// Вход сохранён, но не подтверждён — ждём связи и проверяем снова
function markAuthUnconfirmed() {
  authUnconfirmed = true;
  renderAuthPanel();
  renderTasks();
}

// Результат проверки входа (при запуске и при повторных попытках)
function handleAuthCheck(/** @type {any} */ result) {
  if (mode !== 'loading') {
    return;
  }
  if (result.data) {
    applyUser(result.data, 'CHECK');
    return;
  }
  if (result.error) {
    console.warn('Не удалось проверить вход:', result.error.message);
    if (TechRegCloud.hasStoredSession()) {
      markAuthUnconfirmed();
      return;
    }
  }
  applyUser(null, 'CHECK');
}

// Повторная проверка входа, если связи не было
function retryAuthCheck() {
  if (!cloudAvailable || mode !== 'loading' || !authUnconfirmed || authCheckInFlight) {
    return;
  }
  authCheckInFlight = true;
  TechRegCloud.getUser().then(function (/** @type {any} */ result) {
    authCheckInFlight = false;
    handleAuthCheck(result);
  });
}

// При возвращении на вкладку перезагружаем задачи из облака:
// они могли измениться на другом устройстве или в другой вкладке
function refreshCloudOnReturn() {
  if (authUnconfirmed) {
    retryAuthCheck();
    return;
  }
  if (mode !== 'cloud' || reloadInFlight !== null || pendingIds.size > 0) {
    return;
  }
  if (Date.now() - lastCloudLoadAt < 3000) {
    return;
  }
  reloadCloudTasks();
}

// Повторная отправка письма — не чаще раза в минуту
function startMagicLinkCooldown(/** @type {number} */ seconds) {
  let left = seconds;
  authSubmitButton.disabled = true;
  authSubmitButton.textContent = 'Повторно через ' + left + ' с';
  const timer = setInterval(function () {
    left--;
    if (left <= 0) {
      clearInterval(timer);
      authSubmitButton.disabled = false;
      authSubmitButton.textContent = AUTH_SUBMIT_TEXT;
      return;
    }
    authSubmitButton.textContent = 'Повторно через ' + left + ' с';
  }, 1000);
}

// Вход: отправка ссылки на email
authForm.addEventListener('submit', function (/** @type {Event} */ event) {
  event.preventDefault();
  if (!cloudAvailable || authSubmitButton.disabled) {
    return;
  }
  const email = authEmailInput.value.trim();
  if (email === '') {
    return;
  }

  authSubmitButton.disabled = true;
  authSubmitButton.textContent = 'Отправка…';

  TechRegCloud.sendMagicLink(email).then(function (/** @type {any} */ result) {
    if (result.error) {
      authSubmitButton.disabled = false;
      authSubmitButton.textContent = AUTH_SUBMIT_TEXT;
      showNotice('Ссылка для входа не отправлена: ' + result.error.message, 'save-error');
      return;
    }
    showNotice('Ссылка для входа отправлена на ' + email +
      '. Откройте письмо и перейдите по ссылке. Гостевые задачи останутся в этом браузере.', 'info');
    startMagicLinkCooldown(60);
  });
});

// Перенос гостевых задач в аккаунт
authImportButton.addEventListener('click', importGuestTasks);

// Привязка телефона
authPhoneSendButton.addEventListener('click', requestPhoneCode);
authPhoneVerifyButton.addEventListener('click', verifyPhoneCode);
authWaRequestButton.addEventListener('click', requestWhatsAppCode);
authWaUnlinkButton.addEventListener('click', unlinkWhatsApp);
authLoginSendButton.addEventListener('click', requestLoginCode);
authLoginVerifyButton.addEventListener('click', verifyLoginCode);
authWaCheckButton.addEventListener('click', function () { checkWhatsAppLink(false); });

// Вход через Google (кнопка видна, только если провайдер настроен)
authGoogleButton.addEventListener('click', function () {
  authGoogleButton.disabled = true;
  TechRegCloud.signInWithGoogle().then(function (/** @type {any} */ result) {
    authGoogleButton.disabled = false;
    if (result.error) {
      showNotice('Вход через Google не выполнен: ' + result.error.message, 'save-error');
    }
  });
});

// Новый рабочий период. Правила (один активный, даты) проверяет база.
periodForm.addEventListener('submit', function (/** @type {Event} */ event) {
  event.preventDefault();
  const title = periodTitleInput.value.trim();
  if (title === '' || periodStartInput.value === '') {
    alert('Введите название и дату начала периода');
    return;
  }
  runPeriodAction(function () {
    return TechRegCloud.createPeriod({
      title: title,
      startsOn: periodStartInput.value,
      endsOn: periodEndInput.value,
      isActive: periodActiveInput.checked
    });
  }, 'Период не создан').then(function (/** @type {boolean} */ ok) {
    if (ok) {
      periodForm.reset();
      periodStartInput.value = getToday();
    }
  });
});
periodStartInput.value = getToday();

// Выход из аккаунта. Возвращает Promise<boolean>: вышли или нет.
function logOut() {
  if (hasUnsavedChanges() && !confirm('Есть несохранённые изменения в задаче. Выйти без сохранения?')) {
    return Promise.resolve(false);
  }

  signingOut = true;
  authLogoutButton.disabled = true;

  return TechRegCloud.signOut().then(function (/** @type {any} */ result) {
    // Проверяем, действительно ли сессия завершена
    return TechRegCloud.getUser().then(function (/** @type {any} */ check) {
      authLogoutButton.disabled = false;
      if (check.data) {
        signingOut = false;
        const reason = result.error ? result.error.message : 'попробуйте ещё раз.';
        showNotice('Не удалось выйти из аккаунта: ' + reason, 'save-error');
        return false;
      }
      applyUser(null);
      signingOut = false;
      showNotice('Вы вышли из аккаунта. Показаны задачи гостевого режима этого браузера.', 'info');
      return true;
    });
  });
}

authLogoutButton.addEventListener('click', logOut);

document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible') {
    refreshCloudOnReturn();
  }
});
window.addEventListener('focus', refreshCloudOnReturn);
// Вернулись из WhatsApp — тихо проверяем, получено ли сообщение с кодом
window.addEventListener('focus', function () { checkWhatsAppLink(true); });

// Связь появилась — сразу проверяем вход ещё раз
window.addEventListener('online', retryAuthCheck);
setInterval(retryAuthCheck, 20000);

// ----- 14. Запуск -----
cloudAvailable = Boolean(window.TechRegCloud) && TechRegCloud.init(window.TECHREG_CONFIG);
renderView(); // вид по адресу, с которым открыли страницу

if (!cloudAvailable) {
  // Supabase не настроен — работаем только в гостевом режиме, как раньше
  enterGuest();
} else {
  // Пока выясняем, выполнен ли вход, гостевые задачи не показываем,
  // чтобы не смешивать их с задачами аккаунта
  hadStoredSessionAtStart = TechRegCloud.hasStoredSession();
  renderAuthPanel();
  renderTasks();
  TechRegCloud.onUserChange(applyUser);
  authCheckInFlight = true;
  TechRegCloud.getUser().then(function (/** @type {any} */ result) {
    authCheckInFlight = false;
    handleAuthCheck(result);
  });
  // Если проверка затянулась — объясняем, что происходит
  setTimeout(function () {
    if (mode === 'loading' && !authUnconfirmed) {
      authCheckSlow = true;
      renderAuthPanel();
    }
  }, 8000);
}

console.log('TechReg Task Tracker загружен. Режим: ' + mode + '. Задач: ' + tasks.length);
