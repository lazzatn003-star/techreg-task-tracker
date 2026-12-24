// =====================================================
// TechReg Task Tracker — работа с Supabase
//
// Вход по email (Magic Link), выход и операции с таблицей tasks
// для режима «Аккаунт». Гостевой режим (localStorage) этот файл
// не затрагивает: он никогда не читает и не пишет ключ 'techreg-tasks'.
//
// Все функции с запросами возвращают { data, error }, где error —
// объект { kind, message } с понятным текстом на русском или null.
// =====================================================

window.TechRegCloud = (function () {
  const TABLE = 'tasks';
  const REQUEST_TIMEOUT_MS = 15000;

  /** @type {any} */

  let client = null;
  let unavailableReason = '';
  let googleEnabled = false;
  let phoneLinkEnabled = false;
  let whatsappEnabled = false;
  let whatsappNumber = '';
  let phoneLoginEnabled = false;
  let phoneLoginChannel = 'sms';

  // ----- Проверка настроек -----

  // Расшифровывает среднюю часть JWT (для проверки роли ключа)
  function readJwtPayload(/** @type {string} */ token) {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return null;
    }
    try {
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(base64));
    } catch (error) {
      return null;
    }
  }

  // Возвращает текст проблемы или '' если настройки подходят
  function checkConfig(/** @type {AppConfig} */ config) {
    if (!config || !config.supabaseUrl || !config.supabasePublishableKey) {
      return 'Вход в аккаунт пока не настроен.';
    }

    const key = String(config.supabasePublishableKey).trim();
    if (key.indexOf('sb_secret_') === 0) {
      return 'В config.js указан СЕКРЕТНЫЙ ключ. Он не должен попадать в браузер — ' +
        'замените его на publishable key и отзовите секретный ключ в панели Supabase.';
    }
    const payload = readJwtPayload(key);
    if (payload && payload.role === 'service_role') {
      return 'В config.js указан ключ service_role. Он не должен попадать в браузер — ' +
        'замените его на anon (publishable) key и смените секретный ключ в панели Supabase.';
    }
    if (key.indexOf('sb_publishable_') !== 0 && !(payload && payload.role === 'anon')) {
      return 'В config.js указан неизвестный ключ. Нужен publishable key (sb_publishable_...) или anon public key.';
    }

    let url;
    try {
      url = new URL(config.supabaseUrl);
    } catch (error) {
      return 'В config.js указан некорректный Project URL.';
    }
    if (url.protocol !== 'https:') {
      return 'Project URL должен начинаться с https://';
    }
    return '';
  }

  // ----- Ошибки -----

  function makeError(/** @type {string} */ kind, /** @type {string} */ message) {
    return { kind: kind, message: message };
  }

  // Переводит ошибку Supabase или сети в понятное сообщение.
  // httpStatus — статус ответа: supabase-js кладёт его в сам ответ
  // (result.status), а не в объект ошибки.
  /**
   * @param {any} error
   * @param {number} [httpStatus]
   */
  function translateError(error, httpStatus) {
    if (!error) {
      return null;
    }
    const code = error.code || '';
    const status = error.status || httpStatus || 0;
    const text = String(error.message || '');

    if (error.name === 'AbortError' || /aborted|timeout/i.test(text)) {
      return makeError('network', 'Сервер не ответил вовремя. Проверьте подключение к интернету и повторите.');
    }
    if (error.name === 'AuthRetryableFetchError' ||
        (/Failed to fetch|NetworkError|Load failed|network/i.test(text) && !code)) {
      return makeError('network', 'Нет связи с сервером. Проверьте подключение к интернету и повторите.');
    }
    // Одноразовый код (OTP) Supabase Auth: неверный, истёкший или уже использованный
    if (code === 'otp_expired' || code === 'otp_disabled' || /token has expired or is invalid|invalid otp/i.test(text)) {
      return makeError('otp', 'Код неверный, истёк или уже использован. Запросите новый код.');
    }
    if (code === 'phone_provider_disabled' || /unsupported phone provider/i.test(text)) {
      return makeError('config', 'Подтверждение телефона не настроено в Supabase (нужен SMS-провайдер).');
    }
    // Ошибка самого SMS-провайдера (например, Twilio Verify: номер не подтверждён
    // в пробном аккаунте Twilio или страна не разрешена) — показываем причину
    if (code === 'sms_send_failed' || /error sending (sms|confirmation)|twilio/i.test(text)) {
      console.warn('Supabase: SMS не отправлено:', code, text);
      return makeError('sms', 'SMS не отправлено провайдером: ' + (text || 'неизвестная ошибка') + '.');
    }
    if (code === 'over_sms_send_rate_limit' || (status === 429 && /sms/i.test(text))) {
      return makeError('rate', 'Код уже отправлен. Повторно запросить его можно чуть позже.');
    }
    if (code === 'phone_exists' || /phone.*already.*registered|already been registered/i.test(text)) {
      return makeError('conflict', 'Этот номер уже привязан к другому аккаунту.');
    }
    if (code === 'PT429') {
      return makeError('rate', text || 'Слишком много запросов. Подождите и повторите.');
    }
    if (status === 401 || code === 'PGRST301' || code === 'PGRST303' || /JWT|session/i.test(text)) {
      return makeError('session', 'Сессия истекла. Выйдите и войдите в аккаунт снова.');
    }
    if (status === 429 || code === 'over_email_send_rate_limit' || /rate limit/i.test(text)) {
      return makeError('rate', 'Слишком много запросов: почта Supabase отправляет лишь несколько писем в час. ' +
        'Подождите (до часа) и повторите. Ссылка из уже полученного письма может ещё действовать.');
    }
    if (code === '42501' || status === 403) {
      // Исходная причина нужна для диагностики (например, нет права на столбец)
      console.warn('Supabase: отказ в доступе:', code, text);
      return makeError('forbidden', 'Нет доступа к этой задаче.');
    }
    if (code === '23505') {
      return makeError('conflict', 'Такая запись уже есть.');
    }
    if (code === '23503') {
      return makeError('referenced', 'Запись связана с другими данными.');
    }
    if (code === '23514' || code === '22P02' || code === '22007' || code === '22008') {
      return makeError('invalid', 'Данные задачи не прошли проверку на сервере.');
    }
    if (code === 'email_address_invalid' || /invalid.*email|email.*invalid/i.test(text)) {
      return makeError('invalid', 'Проверьте адрес электронной почты.');
    }
    console.warn('Supabase:', error);
    return makeError('unknown', 'Не удалось выполнить запрос к серверу. Повторите позже.');
  }

  // fetch с ограничением по времени, чтобы запрос не «висел» бесконечно
  function fetchWithTimeout(/** @type {any} */ input, /** @type {any} */ init) {
    const controller = new AbortController();
    const timer = setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS);
    const options = Object.assign({}, init || {});
    if (options.signal) {
      options.signal.addEventListener('abort', function () { controller.abort(); });
    }
    options.signal = controller.signal;
    return fetch(input, options).finally(function () { clearTimeout(timer); });
  }

  // Выполняет запрос и всегда возвращает { data, error }
  function run(/** @type {() => Promise<any>} */ promiseFactory) {
    let promise;
    try {
      promise = promiseFactory();
    } catch (error) {
      return Promise.resolve({ data: null, error: translateError(error) });
    }
    return Promise.resolve(promise).then(function (result) {
      if (result && result.error) {
        return { data: null, error: translateError(result.error, result.status) };
      }
      return { data: result ? result.data : null, error: null };
    }, function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  // ----- Преобразование строк базы в задачи приложения -----

  function rowToTask(/** @type {DbRow} */ row) {
    return {
      id: row.id,
      title: row.title,
      priority: row.priority,
      deadline: row.deadline || '', // null в базе -> '' в приложении
      status: row.status,
      periodId: row.period_id || '' // '' — без периода (или периодов нет в базе)
    };
  }

  function taskToRow(/** @type {Record<string, any>} */ fields) {
    /** @type {Record<string, any>} */
    const row = {
      title: fields.title,
      priority: fields.priority,
      deadline: fields.deadline || null, // '' в приложении -> null в базе
      status: fields.status
    };
    if (periodsSupported && Object.prototype.hasOwnProperty.call(fields, 'periodId')) {
      row.period_id = fields.periodId || null;
    }
    return row;
  }

  // Рабочие периоды (миграция 20261116090000). Пока миграция не применена,
  // таблицы нет: приложение работает как раньше, без периодов.
  let periodsSupported = false;

  function taskColumns() {
    return 'id, title, priority, deadline, status, created_at' + (periodsSupported ? ', period_id' : '');
  }
  const PERIOD_COLUMNS = 'id, title, starts_on, ends_on, is_active, created_at';

  function rowToPeriod(/** @type {DbRow} */ row) {
    return {
      id: row.id,
      title: row.title,
      startsOn: row.starts_on,
      endsOn: row.ends_on || '',
      isActive: row.is_active === true
    };
  }

  // ----- Публичные функции -----

  // Создаёт клиент. Возвращает true, если режим «Аккаунт» доступен.
  function init(/** @type {AppConfig} */ config) {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      unavailableReason = 'Вход в аккаунт работает, только когда сайт открыт по адресу http(s)://, а не как файл.';
      return false;
    }
    const problem = checkConfig(config);
    if (problem) {
      unavailableReason = problem;
      return false;
    }
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      unavailableReason = 'Не удалось загрузить библиотеку Supabase. Проверьте подключение к интернету и обновите страницу.';
      return false;
    }
    try {
      client = window.supabase.createClient(config.supabaseUrl, config.supabasePublishableKey.trim(), {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true
        },
        global: { fetch: fetchWithTimeout }
      });
      // Вход через Google включается в config.js только после настройки
      // провайдера Google в Supabase (Authentication -> Providers)
      googleEnabled = config.googleAuthEnabled === true;
      // Привязка телефона включается только после настройки SMS-провайдера
      phoneLinkEnabled = config.phoneLinkEnabled === true;
      // Привязка через WhatsApp — только при корректном номере WhatsApp
      whatsappNumber = String(config.whatsappNumber || '').replace(/[\s()-]/g, '');
      whatsappEnabled = config.whatsappVerifyEnabled === true && /^\+[1-9][0-9]{7,14}$/.test(whatsappNumber);
      // Вход по телефону — только для номера, уже подтверждённого в аккаунте
      phoneLoginEnabled = config.phoneLoginEnabled === true;
      phoneLoginChannel = config.phoneLoginChannel === 'whatsapp' ? 'whatsapp' : 'sms';
    } catch (error) {
      console.warn('Supabase:', error);
      unavailableReason = 'Не удалось подключиться к Supabase.';
      client = null;
      return false;
    }
    return true;
  }

  function isAvailable() {
    return client !== null;
  }

  function getUnavailableReason() {
    return unavailableReason;
  }

  // Есть ли в этом браузере сохранённая сессия (вход выполнялся и не завершён).
  // Нужна, чтобы отличать «не входил» от «вошёл, но сейчас нет связи
  // с сервером»: при сбое сети SDK сессию не удаляет.
  function hasStoredSession() {
    if (!client || !client.auth || !client.auth.storageKey) {
      return false;
    }
    try {
      return Boolean(localStorage.getItem(client.auth.storageKey));
    } catch (error) {
      return false;
    }
  }

  // Текущий пользователь (или null)
  function getUser() {
    return run(function () { return client.auth.getSession(); }).then(function (result) {
      const session = result.data && result.data.session;
      return { data: session ? session.user : null, error: result.error };
    });
  }

  // callback(user | null) — вызывается при входе, выходе и смене пользователя.
  // Вызов откладывается через setTimeout: внутри onAuthStateChange нельзя
  // ждать других запросов Supabase.
  function onUserChange(/** @type {Function} */ callback) {
    client.auth.onAuthStateChange(function (/** @type {Event} */ event, /** @type {any} */ session) {
      setTimeout(function () {
        callback(session ? session.user : null, event);
      }, 0);
    });
  }

  // Отправляет письмо со ссылкой для входа
  function sendMagicLink(/** @type {string} */ email) {
    return run(function () {
      return client.auth.signInWithOtp({
        email: email,
        options: {
          emailRedirectTo: location.origin + location.pathname,
          shouldCreateUser: true
        }
      });
    });
  }

  function isGoogleEnabled() {
    return Boolean(client) && googleEnabled;
  }

  // Вход через Google: переход на страницу Google и возврат на сайт.
  // Сессию после возврата подхватывает SDK (detectSessionInUrl).
  function signInWithGoogle() {
    if (!isGoogleEnabled()) {
      return Promise.resolve({ data: null, error: makeError('unknown', 'Вход через Google не настроен.') });
    }
    return run(function () {
      return client.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: location.origin + location.pathname }
      });
    });
  }

  // ----- Привязка телефона к текущему аккаунту (Supabase Auth) -----
  // 1) updateUser({ phone }) — Supabase отправляет код; номер ещё НЕ привязан;
  // 2) verifyOtp({ type: 'phone_change' }) — номер подтверждён и привязан
  //    к той же записи пользователя (тот же user.id). Код одноразовый.
  function isPhoneLinkEnabled() {
    return Boolean(client) && phoneLinkEnabled;
  }

  function normalizePhone(/** @type {string} */ phone) {
    return String(phone || '').replace(/[\s()-]/g, '');
  }

  function requestPhoneLink(/** @type {string} */ phone) {
    const value = normalizePhone(phone);
    if (!/^\+[1-9][0-9]{7,14}$/.test(value)) {
      return Promise.resolve({ data: null, error: makeError('invalid', 'Введите номер в международном формате, например +79991234567.') });
    }
    return run(function () {
      return client.auth.updateUser({ phone: value });
    }).then(function (result) {
      return { data: result.error ? null : value, error: result.error };
    });
  }

  function verifyPhoneLink(/** @type {string} */ phone, /** @type {string} */ code) {
    const value = normalizePhone(phone);
    const token = String(code || '').trim();
    if (!/^[0-9]{4,10}$/.test(token)) {
      return Promise.resolve({ data: null, error: makeError('invalid', 'Введите код из SMS (только цифры).') });
    }
    return run(function () {
      return client.auth.verifyOtp({ phone: value, token: token, type: 'phone_change' });
    }).then(function (result) {
      const user = result.data && result.data.user ? result.data.user : null;
      if (!result.error && !user) {
        return { data: null, error: makeError('unknown', 'Сервер не вернул данные пользователя.') };
      }
      return { data: user, error: result.error };
    });
  }

  // ----- Привязка номера через WhatsApp (обратная проверка) -----
  // 1) request_whatsapp_code(номер) — сервер выдаёт одноразовый код (10 минут);
  // 2) пользователь сам отправляет код в WhatsApp на whatsappNumber;
  // 3) webhook проверяет подпись Twilio и сообщение и привязывает номер;
  // 4) приложение читает свою привязку из whatsapp_links (RLS: только своя).
  // Код не сохраняется в браузере (ни в localStorage, ни в cookies).
  function isWhatsAppEnabled() {
    return Boolean(client) && whatsappEnabled;
  }

  function getWhatsAppNumber() {
    return whatsappNumber;
  }

  // Функции или таблицы нет на сервере — миграция WhatsApp не применена
  function whatsappMissing(/** @type {any} */ error, /** @type {number} */ status) {
    const code = error && error.code;
    return code === 'PGRST202' || code === 'PGRST205' || code === '42883' || code === '42P01' ||
      (status === 404 && !code);
  }

  function requestWhatsAppCode(/** @type {string} */ phone) {
    const value = normalizePhone(phone);
    if (!/^\+[1-9][0-9]{7,14}$/.test(value)) {
      return Promise.resolve({ data: null, error: makeError('invalid', 'Введите номер в международном формате, например +79991234567.') });
    }
    return Promise.resolve().then(function () {
      return client.rpc('request_whatsapp_code', { p_phone: value });
    }).then(function (response) {
      if (response.error) {
        if (whatsappMissing(response.error, response.status)) {
          return { data: null, error: makeError('config', 'Подтверждение через WhatsApp не настроено на сервере.') };
        }
        // Сервер выдаёт код только в действующей сессии (после выхода из аккаунта — нет)
        if (response.error.code === '42501') {
          return { data: null, error: makeError('session', 'Сессия недействительна. Выйдите и войдите в аккаунт снова.') };
        }
        return { data: null, error: translateError(response.error, response.status) };
      }
      const d = response.data || {};
      if (!/^TR-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(d.code || ''))) {
        return { data: null, error: makeError('unknown', 'Сервер не вернул код подтверждения.') };
      }
      return { data: { code: d.code, phone: d.phone || value, expiresAt: Date.parse(d.expires_at) || (Date.now() + 10 * 60 * 1000) }, error: null };
    }, function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  // Своя привязка (RLS отдаёт только строку текущего пользователя).
  // data: { phone, verifiedAt } или null — номер не привязан.
  function getWhatsAppLink() {
    return Promise.resolve().then(function () {
      return client.from('whatsapp_links').select('phone, verified_at');
    }).then(function (response) {
      if (response.error) {
        if (whatsappMissing(response.error, response.status)) {
          return { data: null, error: makeError('config', 'Подтверждение через WhatsApp не настроено на сервере.') };
        }
        return { data: null, error: translateError(response.error, response.status) };
      }
      /** @type {Record<string, any>} */
      const row = Array.isArray(response.data) && response.data.length ? response.data[0] : null;
      return { data: row ? { phone: row.phone, verifiedAt: row.verified_at } : null, error: null };
    }, function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  // ----- Вход по номеру телефона -----
  // Только существующий пользователь, у которого этот номер подтверждён в Supabase
  // Auth: shouldCreateUser: false — Supabase не создаёт нового пользователя
  // (иначе вход по номеру создал бы второй аккаунт вместо входа в существующий).
  function isPhoneLoginEnabled() {
    return Boolean(client) && phoneLoginEnabled;
  }

  function requestPhoneLogin(/** @type {string} */ phone) {
    const value = normalizePhone(phone);
    if (!/^\+[1-9][0-9]{7,14}$/.test(value)) {
      return Promise.resolve({ data: null, error: makeError('invalid', 'Введите номер в международном формате, например +79991234567.') });
    }
    return Promise.resolve().then(function () {
      return client.auth.signInWithOtp({ phone: value, options: { shouldCreateUser: false, channel: phoneLoginChannel } });
    }).then(function (response) {
      const error = response && response.error;
      if (error) {
        const text = String(error.message || '');
        if (error.code === 'otp_disabled' || error.code === 'user_not_found' || /signups not allowed/i.test(text)) {
          return { data: null, error: makeError('not_linked',
            'Этот номер не привязан ни к одному аккаунту. Войдите по email и привяжите номер через WhatsApp.') };
        }
        return { data: null, error: translateError(error, response.status) };
      }
      return { data: value, error: null };
    }, function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  function verifyPhoneLogin(/** @type {string} */ phone, /** @type {string} */ code) {
    const value = normalizePhone(phone);
    const token = String(code || '').trim();
    if (!/^[0-9]{4,10}$/.test(token)) {
      return Promise.resolve({ data: null, error: makeError('invalid', 'Введите код (только цифры).') });
    }
    return run(function () {
      return client.auth.verifyOtp({ phone: value, token: token, type: 'sms' });
    }).then(function (result) {
      const user = result.data && result.data.user ? result.data.user : null;
      if (!result.error && !user) {
        return { data: null, error: makeError('unknown', 'Сервер не вернул данные пользователя.') };
      }
      return { data: user, error: result.error };
    });
  }

  // Отвязка номера: только сам пользователь в действующей сессии (функция в базе).
  // data: { status: 'unlinked' | 'not_linked' | 'only_login_method', phone_masked }
  function unlinkWhatsApp() {
    return Promise.resolve().then(function () {
      return client.rpc('unlink_whatsapp');
    }).then(function (response) {
      if (response.error) {
        if (whatsappMissing(response.error, response.status)) {
          return { data: null, error: makeError('config', 'Подтверждение через WhatsApp не настроено на сервере.') };
        }
        if (response.error.code === '42501') {
          return { data: null, error: makeError('session', 'Сессия недействительна. Выйдите и войдите в аккаунт снова.') };
        }
        return { data: null, error: translateError(response.error, response.status) };
      }
      return { data: response.data || {}, error: null };
    }, function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  function signOut() {
    return run(function () { return client.auth.signOut(); });
  }

  // Все задачи текущего пользователя, новые сверху (RLS отдаёт только свои)
  function listTasks() {
    return run(function () {
      return client.from(TABLE).select(taskColumns()).order('created_at', { ascending: false });
    }).then(function (result) {
      return { data: result.data ? result.data.map(rowToTask) : null, error: result.error };
    });
  }

  // fields.id (необязательно) — номер новой задачи, придуманный приложением.
  // Повтор того же добавления отклоняет первичный ключ tasks (23505). Если эта
  // задача уже есть среди своих, добавление считается успешным и она возвращается.
  function createTask(/** @type {Record<string, any>} */ fields) {
    /** @type {Record<string, any>} */
    const row = taskToRow(fields);
    if (fields.id) {
      row.id = fields.id;
    }
    return run(function () {
      return client.from(TABLE).insert(row).select(taskColumns()).single();
    }).then(function (result) {
      if (!(fields.id && result.error && result.error.kind === 'conflict')) {
        return result;
      }
      return run(function () {
        return client.from(TABLE).select(taskColumns()).eq('id', fields.id);
      }).then(function (found) {
        if (found.error) {
          return found;
        }
        return found.data && found.data.length ? { data: found.data[0], error: null } : result;
      });
    }).then(function (result) {
      return { data: result.data ? rowToTask(result.data) : null, error: result.error };
    });
  }

  // Изменяет задачу. Если задачи уже нет (удалена в другом месте) —
  // ошибка kind = 'not_found'.
  function updateTask(/** @type {string} */ id, /** @type {Record<string, any>} */ fields) {
    // Отправляем только переданные поля (например, только status)
    /** @type {Record<string, any>} */
    const row = {};
    ['title', 'priority', 'status'].forEach(function (name) {
      if (Object.prototype.hasOwnProperty.call(fields, name)) {
        row[name] = fields[name];
      }
    });
    if (Object.prototype.hasOwnProperty.call(fields, 'deadline')) {
      row.deadline = fields.deadline || null;
    }
    if (periodsSupported && Object.prototype.hasOwnProperty.call(fields, 'periodId')) {
      row.period_id = fields.periodId || null;
    }
    return run(function () {
      return client.from(TABLE).update(row).eq('id', id).select(taskColumns());
    }).then(function (result) {
      if (result.error) {
        return result;
      }
      if (!result.data || result.data.length === 0) {
        return { data: null, error: makeError('not_found', 'Задача не найдена — возможно, она удалена на другом устройстве или в другой вкладке.') };
      }
      return { data: rowToTask(result.data[0]), error: null };
    });
  }

  function deleteTask(/** @type {string} */ id) {
    return run(function () {
      return client.from(TABLE).delete().eq('id', id).select('id');
    }).then(function (result) {
      if (result.error) {
        return result;
      }
      if (!result.data || result.data.length === 0) {
        return { data: null, error: makeError('not_found', 'Задача уже удалена на другом устройстве или в другой вкладке.') };
      }
      return { data: true, error: null };
    });
  }

  // ----- Рабочие периоды -----

  // Есть ли в базе таблица периодов. Отсутствие таблицы — не ошибка:
  // значит, миграция 20261116090000 ещё не применена.
  function checkPeriodsSupport() {
    let request;
    try {
      request = client.from('work_periods').select('id').limit(1);
    } catch (error) {
      periodsSupported = false;
      return Promise.resolve({ data: false, error: translateError(error) });
    }
    return Promise.resolve(request).then(function (result) {
      const missing = result && result.error &&
        (result.error.code === 'PGRST205' || result.error.code === '42P01' || result.status === 404);
      periodsSupported = Boolean(result) && !result.error;
      return { data: periodsSupported, error: result && result.error && !missing ? translateError(result.error, result.status) : null };
    }, function (error) {
      periodsSupported = false;
      return { data: false, error: translateError(error) };
    });
  }

  function arePeriodsSupported() {
    return periodsSupported;
  }

  function listPeriods() {
    return run(function () {
      return client.from('work_periods').select(PERIOD_COLUMNS).order('starts_on', { ascending: false });
    }).then(function (result) {
      return { data: result.data ? result.data.map(rowToPeriod) : null, error: result.error };
    });
  }

  // Правила проверяет база: второй активный период -> 23505
  function periodError(/** @type {any} */ error) {
    if (error && error.kind === 'conflict') {
      return makeError('conflict', 'Активный период уже есть. Сначала завершите текущий активный период.');
    }
    if (error && error.kind === 'referenced') {
      return makeError('referenced', 'Период нельзя удалить: к нему привязаны задачи. Сначала отвяжите или удалите их.');
    }
    if (error && error.kind === 'invalid') {
      return makeError('invalid', 'Проверьте название и даты периода (дата окончания не раньше начала).');
    }
    return error;
  }

  function createPeriod(/** @type {Record<string, any>} */ fields) {
    return run(function () {
      return client.from('work_periods').insert({
        title: fields.title,
        starts_on: fields.startsOn,
        ends_on: fields.endsOn || null,
        is_active: fields.isActive === true
      }).select(PERIOD_COLUMNS).single();
    }).then(function (result) {
      return { data: result.data ? rowToPeriod(result.data) : null, error: periodError(result.error) };
    });
  }

  function setPeriodActive(/** @type {string} */ id, /** @type {boolean} */ isActive) {
    return run(function () {
      return client.from('work_periods').update({ is_active: isActive }).eq('id', id).select(PERIOD_COLUMNS);
    }).then(function (result) {
      if (result.error) {
        return { data: null, error: periodError(result.error) };
      }
      if (!result.data || result.data.length === 0) {
        return { data: null, error: makeError('not_found', 'Период не найден — возможно, он удалён в другой вкладке.') };
      }
      return { data: rowToPeriod(result.data[0]), error: null };
    });
  }

  function deletePeriod(/** @type {string} */ id) {
    return run(function () {
      return client.from('work_periods').delete().eq('id', id).select('id');
    }).then(function (result) {
      if (result.error) {
        return { data: null, error: periodError(result.error) };
      }
      if (!result.data || result.data.length === 0) {
        return { data: null, error: makeError('not_found', 'Период уже удалён.') };
      }
      return { data: true, error: null };
    });
  }

  // ----- Роли: пользователь и админ (миграция 20261118100000) -----
  // Роль проверяет сервер: функция is_admin() сообщает роль текущего
  // пользователя, а admin_list_tasks() отказывает (42501) всем, кроме админа.
  // Интерфейс только решает, показывать ли блок «Админ: все задачи».

  // Функции нет на сервере — миграция ролей не применена
  function rolesMissing(/** @type {any} */ error, /** @type {number} */ status) {
    const code = error && error.code;
    return code === 'PGRST202' || code === '42883' || (status === 404 && !code);
  }

  // data: true — админ, false — обычный пользователь или роли не настроены
  function checkIsAdmin() {
    return Promise.resolve().then(function () {
      return client.rpc('is_admin');
    }).then(function (response) {
      if (response.error) {
        if (rolesMissing(response.error, response.status)) {
          return { data: false, error: null };
        }
        return { data: false, error: translateError(response.error, response.status) };
      }
      return { data: response.data === true, error: null };
    }, function (error) {
      return { data: false, error: translateError(error) };
    });
  }

  // Дата последней успешной копии (миграция backup_runs), только для админа.
  // missing — функции на сервере нет; data: null — копий ещё не было.
  function adminLastBackup() {
    return Promise.resolve().then(function () {
      return client.rpc('admin_last_backup');
    }).then(function (response) {
      if (response.error) {
        if (rolesMissing(response.error, response.status)) {
          return { data: null, missing: true, error: null };
        }
        return { data: null, error: translateError(response.error, response.status) };
      }
      const row = response.data;
      return { data: row && row.finished_at ? { finishedAt: row.finished_at } : null, error: null };
    }, function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  // Все задачи всех пользователей (только чтение). Не админу сервер отвечает 42501.
  function adminListTasks() {
    return Promise.resolve().then(function () {
      return client.rpc('admin_list_tasks');
    }).then(function (response) {
      if (response.error) {
        if (response.error.code === '42501') {
          return { data: null, error: makeError('forbidden', 'Нет прав администратора: сервер отказал в доступе ко всем задачам.') };
        }
        if (rolesMissing(response.error, response.status)) {
          return { data: null, error: makeError('config', 'Роли не настроены на сервере.') };
        }
        return { data: null, error: translateError(response.error, response.status) };
      }
      const rows = Array.isArray(response.data) ? response.data : [];
      return {
        data: rows.map(function (/** @type {DbRow} */ row) {
          return {
            id: row.id,
            ownerEmail: row.owner_email || '',
            title: row.title,
            priority: row.priority,
            deadline: row.deadline || '',
            status: row.status
          };
        }),
        error: null
      };
    }, function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  // ----- Настройки напоминаний (миграция 20261125090000) -----
  // Одна строка на пользователя; доступ только к своей проверяет база (RLS).
  // Таблицы нет — миграция не применена: ошибка kind = 'unsupported'.

  const SETTINGS_TABLE = 'reminder_settings';
  const SETTINGS_FIELDS = ['in_app', 'email', 'd3', 'd1', 'd0', 'overdue'];
  const SETTINGS_COLUMNS = SETTINGS_FIELDS.join(', ');

  /** @param {() => any} promiseFactory */
  function settingsRequest(promiseFactory) {
    return Promise.resolve().then(promiseFactory).then(function (response) {
      const error = response.error;
      if (!error) {
        return { data: response.data || [], error: null };
      }
      if (error.code === 'PGRST205' || error.code === '42P01' || response.status === 404) {
        return { data: null, error: makeError('unsupported', 'Настройки напоминаний не включены на сервере.') };
      }
      if (error.code === '42501' || response.status === 401 || response.status === 403) {
        console.warn('Supabase: отказ в доступе к настройкам:', error.code, error.message);
        return { data: null, error: makeError('forbidden', 'Нет доступа к настройкам напоминаний.') };
      }
      const translated = translateError(error, response.status);
      if (translated && translated.kind === 'invalid') {
        translated.message = 'Настройки не прошли проверку на сервере.';
      }
      return { data: null, error: translated };
    }).catch(function (error) {
      return { data: null, error: translateError(error) };
    });
  }

  // data: настройки пользователя или null, если строки ещё нет
  function getReminderSettings(/** @type {string} */ userId) {
    return settingsRequest(function () {
      return client.from(SETTINGS_TABLE).select(SETTINGS_COLUMNS).eq('user_id', userId).limit(1);
    }).then(function (result) {
      return { data: result.data && result.data[0] ? result.data[0] : null, error: result.error };
    });
  }

  // Изменяет свою строку; если её ещё нет — создаёт. Вторую строку не даст
  // создать первичный ключ: тогда (другая вкладка успела раньше) изменяем.
  // loaded — значения, с которыми была открыта форма. В базу уходят только
  // изменённые поля: старая вкладка не включит обратно письма, от которых
  // пользователь отказался в другой вкладке.
  function saveReminderSettings(/** @type {string} */ userId, /** @type {ReminderSettings} */ settings, /** @type {any} */ loaded) {
    /** @type {Record<string, any>} */
    const row = {};
    /** @type {Record<string, any>} */
    const changes = {};
    SETTINGS_FIELDS.forEach(function (name) {
      row[name] = settings[name] === true;
      if (!loaded || row[name] !== (loaded[name] === true)) {
        changes[name] = row[name];
      }
    });
    function update() {
      return settingsRequest(function () {
        // Ничего не изменено — только читаем строку, как она есть в базе
        const table = client.from(SETTINGS_TABLE);
        if (Object.keys(changes).length === 0) {
          return table.select(SETTINGS_COLUMNS).eq('user_id', userId).limit(1);
        }
        return table.update(changes).eq('user_id', userId).select(SETTINGS_COLUMNS);
      });
    }
    function insert() {
      // user_id передаётся явно: если в браузере уже вход другого человека,
      // база отклонит запись (RLS), а не сохранит чужие настройки ему
      return settingsRequest(function () {
        return client.from(SETTINGS_TABLE)
          .insert(Object.assign({ user_id: userId }, row)).select(SETTINGS_COLUMNS);
      });
    }
    function done(/** @type {any} */ result) {
      if (result.error) {
        return { data: null, error: result.error };
      }
      if (!result.data[0]) {
        return { data: null, error: makeError('unknown', 'Сервер не подтвердил сохранение.') };
      }
      return { data: result.data[0], error: null };
    }
    return update().then(function (updated) {
      if (updated.error || updated.data.length > 0) {
        return done(updated);
      }
      return insert().then(function (inserted) {
        if (inserted.error && inserted.error.kind === 'conflict') {
          return update().then(done);
        }
        return done(inserted);
      });
    });
  }

  // ----- Перенос гостевых задач в аккаунт -----
  // Сервер не создаёт дублей (unique (user_id, local_id)) и не перезаписывает
  // уже перенесённые задачи. localStorage этот вызов не меняет.
  function importLocalTasks(/** @type {Task[]} */ localTasks) {
    return run(function () {
      return client.rpc('import_local_tasks', { p_tasks: localTasks });
    });
  }

  return {
    init: init,
    isAvailable: isAvailable,
    getUnavailableReason: getUnavailableReason,
    hasStoredSession: hasStoredSession,
    getUser: getUser,
    onUserChange: onUserChange,
    sendMagicLink: sendMagicLink,
    signOut: signOut,
    isGoogleEnabled: isGoogleEnabled,
    isPhoneLinkEnabled: isPhoneLinkEnabled,
    requestPhoneLink: requestPhoneLink,
    verifyPhoneLink: verifyPhoneLink,
    isWhatsAppEnabled: isWhatsAppEnabled,
    getWhatsAppNumber: getWhatsAppNumber,
    requestWhatsAppCode: requestWhatsAppCode,
    getWhatsAppLink: getWhatsAppLink,
    unlinkWhatsApp: unlinkWhatsApp,
    isPhoneLoginEnabled: isPhoneLoginEnabled,
    requestPhoneLogin: requestPhoneLogin,
    verifyPhoneLogin: verifyPhoneLogin,
    signInWithGoogle: signInWithGoogle,
    listTasks: listTasks,
    createTask: createTask,
    updateTask: updateTask,
    deleteTask: deleteTask,
    checkIsAdmin: checkIsAdmin,
    adminListTasks: adminListTasks,
    adminLastBackup: adminLastBackup,
    checkPeriodsSupport: checkPeriodsSupport,
    arePeriodsSupported: arePeriodsSupported,
    listPeriods: listPeriods,
    createPeriod: createPeriod,
    setPeriodActive: setPeriodActive,
    deletePeriod: deletePeriod,
    importLocalTasks: importLocalTasks,
    getReminderSettings: getReminderSettings,
    saveReminderSettings: saveReminderSettings,
    // Для автотестов
    _checkConfig: checkConfig,
    _taskToRow: taskToRow
  };
})();
