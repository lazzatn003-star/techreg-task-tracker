// Общий тестовый стенд: собирает страницу приложения в iframe из НАСТОЯЩИХ
// файлов проекта (index.html, config.js, cloud.js, app.js).
const ROOT = window.APP_ROOT || new URL('../../', location.href).href; // корень репозитория
const KEY = 'techreg-tasks';
const CLOSE = '<' + '/script>';

function readFile(name) {
  const x = new XMLHttpRequest();
  x.open('GET', ROOT + name, false);
  x.send();
  return x.responseText;
}
const HTML = readFile('index.html');
const APP = readFile('app.js');
const CLOUD = readFile('cloud.js');
const CONFIG = readFile('config.js');
function esc(code) { return code.split(CLOSE).join('<\\/script>'); }

// Правка ТОЛЬКО для тестов режима «Аккаунт»: iframe с srcdoc имеет адрес
// about:srcdoc, поэтому проверку протокола и адрес возврата подменяем.
const CLOUD_PROTOCOL_CHECK = "if (location.protocol !== 'http:' && location.protocol !== 'https:') {";
const CLOUD_REDIRECT = 'emailRedirectTo: location.origin + location.pathname,';
function cloudForTests() {
  if (CLOUD.indexOf(CLOUD_PROTOCOL_CHECK) === -1 || CLOUD.indexOf(CLOUD_REDIRECT) === -1) {
    throw new Error('cloud.js changed: test patch points not found');
  }
  return CLOUD.replace(CLOUD_PROTOCOL_CHECK, 'if (false) {')
    .replace(CLOUD_REDIRECT, "emailRedirectTo: 'https://techreg-task-tracker.vercel.app/',");
}

function stub(opts) {
  return `<script>
window.__alerts=[];window.__confirms=[];window.__confirmAnswer=true;window.__errors=[];window.__warns=[];
window.alert=function(m){__alerts.push(String(m));};
window.confirm=function(m){__confirms.push(String(m));return __confirmAnswer;};
window.addEventListener('error',function(e){__errors.push(e.message);});
window.addEventListener('unhandledrejection',function(e){__errors.push('unhandled: '+(e.reason&&e.reason.message||e.reason));});
console.warn=function(){__warns.push(Array.prototype.map.call(arguments,String).join(' '));};
window.__storageBroken=${opts.breakSetItem ? 'true' : 'false'};
(function(){var o=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){
 if(window.__storageBroken||(${opts.breakBackup ? 'true' : 'false'}&&String(k).indexOf('techreg-tasks-backup-')===0)) throw new DOMException('QuotaExceededError','QuotaExceededError');
 return o.call(this,k,v);};})();
${opts.mock ? 'window.supabase = window.parent.createMockSupabase(window);' : ''}
${CLOSE}`;
}

function makeFrame(opts) {
  opts = opts || {};
  return new Promise(function (resolve) {
    const f = document.createElement('iframe');
    f.style.width = (opts.width || 800) + 'px';
    f.style.height = (opts.height || 900) + 'px';
    const doc = HTML
      .replace('<head>', '<head><base href="' + ROOT + '">')
      // SDK с CDN не загружаем: в тестах вместо него имитация (или ничего)
      .replace(/<script src="https:\/\/cdn\.jsdelivr\.net[^>]*>\s*<\/script>/, '')
      // Pico CSS — локальная копия (tests/regression/fetch_pico.py); integrity из index.html браузер проверяет и здесь
      .replace(/href=\"https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/picocss\/[\d.]+\/pico\.min\.css\"/, 'href="tests/regression/vendor/pico.min.css"')
      .replace('<script src="config.js">' + CLOSE, stub(opts) + '<script>' + esc(opts.configCode || CONFIG) + CLOSE)
      .replace('<script src="cloud.js">' + CLOSE, '<script>' + esc(opts.patchProtocol ? cloudForTests() : CLOUD) + CLOSE)
      .replace('<script src="app.js">' + CLOSE, '<script>' + esc(APP) + CLOSE);
    if (/cdn\.jsdelivr|cdnjs\.cloudflare|src="(config|cloud|app)\.js"/.test(doc)) {
      throw new Error('script tags not replaced');
    }
    f.onload = function () { resolve(f); };
    f.srcdoc = doc;
    document.getElementById('frames').appendChild(f);
  });
}

// ===== Имитация Supabase: таблица tasks с правилами как в миграции =====
window.mockDb = null;
function resetMockDb() {
  window.mockDb = {
    rows: [], session: null, seq: 0, hold: false, queue: [], failNext: null,
    otpCalls: [], rpcCalls: [], createClientCalls: [], log: [], listeners: [],
    // Таблицы work_periods нет (как в рабочей базе до миграции 20261116090000)
    periodsTable: false, rpcArgs: [], rpcResult: null, oauthCalls: [],
    // true — при запуске SDK отбрасывает сохранённую сессию (истёк refresh token)
    expireStoredSession: false,
    // Привязка телефона (ИМИТАЦИЯ Supabase Auth): есть ли SMS-провайдер, выданный код
    phoneProvider: false, phoneOtp: null, updateUserCalls: [], verifyOtpCalls: [],
    // Привязка через WhatsApp (ИМИТАЦИЯ сервера): применена ли миграция, привязки по user.id,
    // запросы кода, чтения whatsapp_links, следующая ошибка лимита
    waServer: false, waLinks: {}, waRequests: [], waReads: 0, waRate: null, waCode: 'TR-ABCD-2345',
    // Вход по телефону (ИМИТАЦИЯ Supabase Auth): номер -> существующий пользователь,
    // выданный код входа, вызовы, созданные по номеру пользователи
    phoneUsers: {}, loginOtp: null, phoneLoginCalls: [], createdByPhone: [],
    // Роли (ИМИТАЦИЯ сервера, миграция 20261118100000): применена ли миграция, кто админ,
    // почта владельцев задач, вызовы is_admin/admin_list_tasks (отдельно от rpcCalls)
    rolesServer: false, admins: {}, emails: {}, adminCalls: [], adminRevoked: false,
    // Журнал копий: есть ли функция на сервере и время последней копии
    backupServer: true, backupAt: null
  };
}
resetMockDb();
function releaseHeld() {
  const q = mockDb.queue; mockDb.queue = []; mockDb.hold = false;
  q.forEach(function (fn) { fn(); });
}

function createMockSupabase(win) {
  return {
    createClient: function (url, key, options) {
      mockDb.createClientCalls.push({ url: url, key: key, options: options });
      return mockClient(win);
    }
  };
}

function mockClient(win) {
  const db = mockDb;
  function later(fn) {
    return new win.Promise(function (resolve) {
      const go = function () { setTimeout(function () { resolve(fn()); }, 0); };
      if (db.hold) { db.queue.push(go); } else { go(); }
    });
  }
  function fail() {
    if (db.failNext) {
      const f = db.failNext; db.failNext = null;
      // как supabase-js: HTTP-статус в ответе, а не в объекте ошибки
      const status = f.httpStatus; const error = Object.assign({}, f); delete error.httpStatus;
      return status ? { data: null, error: error, status: status } : { data: null, error: error };
    }
    return null;
  }
  const VALID_P = ['low', 'medium', 'high'], VALID_S = ['todo', 'in_progress', 'done'];
  function checkRow(r) {
    if (typeof r.title !== 'string' || !/\S/.test(r.title) || r.title.length > 1000 ||
        VALID_P.indexOf(r.priority) === -1 || VALID_S.indexOf(r.status) === -1 ||
        (r.deadline !== null && !/^\d{4}-\d{2}-\d{2}$/.test(r.deadline))) {
      return { code: '23514', message: 'new row violates check constraint' };
    }
    return null;
  }
  function uid() { return db.session ? db.session.user.id : null; }
  function exec(q) {
    return later(function () {
      if (q.table === 'whatsapp_links') {
        db.waReads++;
        if (!db.waServer) {
          return { data: null, status: 404, error: { code: 'PGRST205', message: "Could not find the table 'public.whatsapp_links' in the schema cache" } };
        }
        if (!uid()) return { data: null, status: 401, error: { code: '42501', message: 'permission denied for table whatsapp_links' } };
        const link = db.waLinks[uid()];  // RLS: только своя строка
        return { data: link ? [{ phone: link.phone, verified_at: link.verified_at }] : [], error: null };
      }
      if (q.table !== 'tasks') {
        if (!db.periodsTable) {
          return { data: null, status: 404, error: { code: 'PGRST205', message: "Could not find the table 'public." + q.table + "' in the schema cache" } };
        }
        return { data: [], error: null };
      }
      db.log.push(q.op);
      const f = fail(); if (f) return f;
      const me = uid();
      if (!me) return { data: null, error: { code: '42501', message: 'permission denied for table tasks' } };
      const match = function (r) {
        return r.user_id === me && q.filters.every(function (p) { return r[p[0]] === p[1]; });
      };
      const out = function (r) { const c = Object.assign({}, r); delete c.user_id; return c; };
      if (q.op === 'select') {
        const rows = db.rows.filter(match).sort(function (a, b) { return a.created_at < b.created_at ? 1 : -1; });
        return { data: rows.map(out), error: null };
      }
      if (q.op === 'insert') {
        const r = Object.assign({ priority: 'medium', status: 'todo', deadline: null }, q.row);
        if (r.user_id && r.user_id !== me) return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
        const e = checkRow(r); if (e) return { data: null, error: e };
        // Как первичный ключ tasks: занятый id отклоняется
        if (r.id && db.rows.some(function (x) { return x.id === r.id; })) {
          return { data: null, status: 409, error: { code: '23505', message: 'duplicate key value violates unique constraint "tasks_pkey"' } };
        }
        db.seq++;
        const row = Object.assign({ id: 'uuid-' + db.seq }, r, { user_id: me, local_id: null,
          created_at: new Date(Date.UTC(2026, 10, 15, 0, 0, db.seq)).toISOString() });
        db.rows.push(row);
        return { data: q.single ? out(row) : [out(row)], error: null };
      }
      if (q.op === 'update') {
        const allowed = ['title', 'priority', 'deadline', 'status'];
        if (Object.keys(q.row).some(function (k) { return allowed.indexOf(k) === -1; })) {
          return { data: null, error: { code: '42501', message: 'permission denied for column' } };
        }
        const rows = db.rows.filter(match);
        for (const r of rows) { const e = checkRow(Object.assign({}, r, q.row)); if (e) return { data: null, error: e }; }
        rows.forEach(function (r) { Object.assign(r, q.row); });
        return { data: rows.map(out), error: null };
      }
      if (q.op === 'delete') {
        const rows = db.rows.filter(match);
        db.rows = db.rows.filter(function (r) { return rows.indexOf(r) === -1; });
        return { data: rows.map(function (r) { return { id: r.id }; }), error: null };
      }
    });
  }
  function builder(table) {
    const q = { table: table || 'tasks', op: 'select', filters: [], row: null, single: false };
    const b = {
      select: function () { return b; },
      order: function () { return b; },
      limit: function () { return b; },
      insert: function (row) { q.op = 'insert'; q.row = row; return b; },
      update: function (row) { q.op = 'update'; q.row = row; return b; },
      delete: function () { q.op = 'delete'; return b; },
      eq: function (c, v) { q.filters.push([c, v]); return b; },
      single: function () { q.single = true; return b; },
      then: function (res, rej) { return exec(q).then(res, rej); }
    };
    return b;
  }
  const listeners = [];
  db.listeners.push(function (event, session) { listeners.forEach(function (cb) { cb(event, session); }); });
  return {
    from: function (table) { return builder(table); },
    rpc: function (name, args) {
      // Дата копии: как admin_last_backup() миграции 20261224090000 (null — копий не было)
      if (name === 'admin_last_backup') {
        return later(function () {
          if (db.backupServer === false) {
            return { data: null, status: 404, error: { code: 'PGRST202', message: 'Could not find the function public.admin_last_backup' } };
          }
          if (!db.session || db.admins[db.session.user.id] !== true) return { data: null, status: 403, error: { code: '42501', message: 'Только для администратора' } };
          return { data: db.backupAt ? { finished_at: db.backupAt, file_name: 'test.zip.gpg', size_bytes: 1 } : null, error: null };
        });
      }
      // Роли: как функции миграции 20261118100000 — роль проверяет «сервер»
      if (name === 'is_admin' || name === 'admin_list_tasks') {
        return later(function () {
          db.adminCalls.push(name);
          if (!db.rolesServer) {
            return { data: null, status: 404, error: { code: 'PGRST202', message: 'Could not find the function public.' + name + ' without parameters in the schema cache' } };
          }
          if (!db.session) return { data: null, status: 401, error: { code: '42501', message: 'permission denied for function ' + name } };
          const admin = db.admins[db.session.user.id] === true && !db.adminRevoked;
          if (name === 'is_admin') return { data: admin, error: null };
          if (!admin) return { data: null, status: 403, error: { code: '42501', message: 'Только для администратора' } };
          const rows = db.rows.slice().sort(function (a, b) { return a.created_at < b.created_at ? 1 : -1; });
          return { data: rows.map(function (r) {
            return { id: r.id, user_id: r.user_id, owner_email: db.emails[r.user_id] || null, title: r.title,
              priority: r.priority, deadline: r.deadline, status: r.status, created_at: r.created_at };
          }), error: null };
        });
      }
      db.rpcCalls.push(name); db.rpcArgs.push(args);
      if (name === 'unlink_whatsapp') {
        return later(function () {
          db.waUnlinkCalls = (db.waUnlinkCalls || 0) + 1;
          if (!db.session) return { data: null, status: 401, error: { code: '42501', message: 'Нужен вход в аккаунт' } };
          if (db.waUnlinkResult) return db.waUnlinkResult;
          const link = db.waLinks[db.session.user.id];
          if (!link) return { data: { status: 'not_linked' }, error: null };
          delete db.waLinks[db.session.user.id];
          return { data: { status: 'unlinked', phone_masked: '+7******' + link.phone.slice(-4) }, error: null };
        });
      }
      if (name === 'request_whatsapp_code') {
        return later(function () {
          db.waRequests.push(args);
          if (!db.waServer) {
            return { data: null, status: 404, error: { code: 'PGRST202', message: 'Could not find the function public.request_whatsapp_code(p_phone) in the schema cache' } };
          }
          if (!db.session) return { data: null, status: 401, error: { code: '42501', message: 'Нужен вход в аккаунт' } };
          if (db.waRate) { const e = db.waRate; db.waRate = null; return { data: null, status: 429, error: e }; }
          if (db.waSessionInvalid) return { data: null, status: 403, error: { code: '42501', message: 'Нужна действующая сессия: войдите в аккаунт заново' } };
          return { data: { code: db.waCode, phone: args.p_phone, expires_at: new Date(Date.now() + 600000).toISOString() }, error: null };
        });
      }
      return later(function () { return db.rpcResult || { data: null, error: null }; });
    },
    auth: {
      storageKey: 'sb-mock-auth-token',
      getSession: function () {
        if (db.expireStoredSession) { win.localStorage.removeItem('sb-mock-auth-token'); }
        return win.Promise.resolve({ data: { session: db.session }, error: null });
      },
      // updateUser({ phone }): код отправлен, номер ещё НЕ подтверждён (как в Supabase Auth)
      updateUser: function (attrs) {
        return later(function () {
          db.updateUserCalls.push(attrs);
          if (!db.session) return { data: { user: null }, error: { code: 'no_session', message: 'Auth session missing!' } };
          if (attrs.phone && !db.phoneProvider) {
            return { data: { user: null }, status: 400, error: { code: 'phone_provider_disabled', message: 'Unsupported phone provider' } };
          }
          if (attrs.phone && db.smsFails) {
            return { data: { user: null }, status: 500, error: { code: 'sms_send_failed', message: 'Error sending sms OTP: The phone number is unverified. Trial accounts cannot send messages to unverified numbers' } };
          }
          db.phoneOtp = { phone: attrs.phone, token: '246810', used: false };
          db.session.user = Object.assign({}, db.session.user, { new_phone: attrs.phone.replace(/^\+/, '') });
          return { data: { user: db.session.user }, error: null };
        });
      },
      // verifyOtp({ type: 'phone_change' }): одноразовый код только для этого номера
      verifyOtp: function (args) {
        return later(function () {
          db.verifyOtpCalls.push(args);
          if (args.type === 'sms') {
            const l = db.loginOtp;
            if (!l || l.used || args.phone !== l.phone || args.token !== l.token) {
              return { data: { user: null, session: null }, status: 403, error: { code: 'otp_expired', message: 'Token has expired or is invalid' } };
            }
            l.used = true;
            db.session = { user: Object.assign({}, l.user) };
            db.listeners.forEach(function (fn) { fn('SIGNED_IN', db.session); });
            return { data: { user: db.session.user, session: db.session }, error: null };
          }
          const o = db.phoneOtp;
          if (!o || o.used || args.type !== 'phone_change' || args.phone !== o.phone || args.token !== o.token) {
            return { data: { user: null, session: null }, status: 403, error: { code: 'otp_expired', message: 'Token has expired or is invalid' } };
          }
          o.used = true;
          db.session.user = Object.assign({}, db.session.user, { phone: o.phone.replace(/^\+/, ''), phone_confirmed_at: '2026-11-15T18:30:00Z', new_phone: null });
          if (db.verifyReturnsOtherUser) return { data: { user: { id: 'user-other', phone: o.phone.replace(/^\+/, ''), phone_confirmed_at: '2026-11-15T18:30:00Z' }, session: null }, error: null };
          return { data: { user: db.session.user, session: db.session }, error: null };
        });
      },
      signInWithOAuth: function (args) {
        return later(function () { db.oauthCalls.push(args); return { data: {}, error: null }; });
      },
      onAuthStateChange: function (cb) {
        listeners.push(cb);
        setTimeout(function () { cb('INITIAL_SESSION', db.session); }, 0);
        return { data: { subscription: { unsubscribe: function () {} } } };
      },
      signInWithOtp: function (args) {
        return later(function () {
          if (args.phone) {
            // Как Supabase: без shouldCreateUser: false неизвестный номер создаёт НОВОГО пользователя
            db.phoneLoginCalls.push(JSON.parse(JSON.stringify(args)));
            let user = db.phoneUsers[args.phone];
            if (!user && args.options && args.options.shouldCreateUser === false) {
              return { data: {}, status: 422, error: { code: 'otp_disabled', message: 'Signups not allowed for otp' } };
            }
            if (!user) { user = { id: 'user-new-' + args.phone, phone: args.phone.replace(/^\+/, '') }; db.createdByPhone.push(user.id); }
            db.loginOtp = { phone: args.phone, token: '135246', used: false, user: user };
            return { data: {}, error: null };
          }
          db.otpCalls.push(args);
          const f = fail(); if (f) return f;
          return { data: {}, error: null };
        });
      },
      signOut: function () {
        return later(function () {
          const f = fail(); if (f) return f;
          db.session = null;
          db.listeners.forEach(function (l) { l('SIGNED_OUT', null); });
          return { error: null };
        });
      }
    }
  };
}

// Вход/выход «из другого места» (ссылка из письма, истечение сессии)
function mockSignIn(user) {
  mockDb.session = { user: user };
  mockDb.listeners.forEach(function (l) { l('SIGNED_IN', mockDb.session); });
}
function mockSessionEnded() {
  mockDb.session = null;
  mockDb.listeners.forEach(function (l) { l('SIGNED_OUT', null); });
}
