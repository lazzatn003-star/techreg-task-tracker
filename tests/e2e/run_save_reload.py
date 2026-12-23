"""Сквозной тест по пути из прогона в Chrome (docs/submission/task28/chrome-report.md, раздел 2):
задача на сегодня → «Готово» в блоке «Сроки рядом» → настройки напоминаний → перезагрузка →
добавление без сети → перезагрузка.

Берёт стенд tests/e2e/stand.html: настоящие index.html, cloud.js, app.js, supabase-js и
PostgreSQL (PGlite) с миграциями; ИМИТАЦИЯ — окружение Supabase, HTTP-слой и Auth.
Сценарий стенда подменяется в памяти. Рабочий сайт и рабочая база не используются.

Тест падает (код выхода 1), если запрос на сохранение не отправлен или отклонён,
после перезагрузки на экране не то, что сохраняли, или сбой сети выдан за сохранение.
«Без сети» — запросы стенда обрываются; настоящую сеть тест не отключает.

Нарочные поломки (меняются только копии в памяти, файлы проекта не трогаются):
  --break silent  приложение не отправляет изменение задачи, но показывает его как сохранённое
  --break server  база отклоняет изменение статуса (как 15.11.2026, когда не было права на срок)
  --break offline при сбое сети приложение пишет «Задача сохранена» вместо ошибки

usage: python -I tests/e2e/run_save_reload.py [--break silent|server|offline] [--shot ПАПКА]
"""
import datetime
import html
import http.server
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading

CHROME = os.environ.get("CHROME_PATH", r"C:\Program Files\Google\Chrome\Application\chrome.exe")
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
START = "  // ===== База со всеми миграциями ====="
END = "} catch (e) {\n  net.fail = false; net.gate = null; net.loseTaskInsert = false;"
# Строка cloud.js, которую подменяет --break silent
SEND = "      return client.from(TABLE).update(row).eq('id', id).select(taskColumns());\n"
# Вместо UPDATE — только чтение, а в ответ подставляются новые значения
FAKE = ("      return client.from(TABLE).select(taskColumns()).eq('id', id)"
        ".then(function (r) { Object.assign(r.data[0], row); return r; });\n")
# Строка app.js, которую подменяет --break offline
ERROR = "      showNotice('Задача не сохранена: ' + result.error.message, 'save-error');\n"
LIE = "      showToast('Задача сохранена'); document.getElementById('task-form').reset();\n"
# Место в стенде, где обрываются все запросы к данным (в самом стенде обрыв есть только для настроек)
REST = "  // --- REST ---\n"
OFF = "  if (net.offline) throw new TypeError('Failed to fetch');\n"
BREAKS = {
    None: "нет (код как в папке)",
    "silent": "приложение не отправляет изменение задачи, но показывает его сохранённым",
    "server": "у роли authenticated отозвано право UPDATE на tasks.status",
    "offline": "при сбое сети приложение пишет «Задача сохранена» вместо ошибки",
}

SCENARIO = r"""
  const BREAK = new URLSearchParams(location.search).get('break');
  await freshDb(true);
  await locked(async () => { await db.exec("reset role; select set_config('request.jwt.claims', '', false);"); await db.exec(FILES.m6); });
  if (BREAK === 'server') await admin('revoke update (status) on public.tasks from authenticated');
  localStorage.clear();
  storeSession(A);
  let w = await openApp();
  const ready = () => settled(w) && w.eval('periodsReady') && w.eval('accountSettingsState') === 'ready';
  await until(ready);
  const jsErrors = [];

  // Настоящая перезагрузка страницы приложения: новый документ, всё читается из базы заново
  async function reload() {
    jsErrors.push(...errorsOf(w));
    w.__beforeReload = true;
    await new Promise(res => { frame.onload = res; frame.contentWindow.location.reload(); });
    w = frame.contentWindow;
    if (w.__beforeReload) throw new Error('страница не перезагрузилась');
    await until(() => ready() && titles(w).length === 1);
  }
  const writes = path => httpLog.filter(r => r.method !== 'GET' && r.path === path);
  const accepted = log => log.length === 1 && log[0].status === 200 && log[0].rows === 1;
  const request = log => log.length ? log.map(r => r.method + ' ' + r.path + ' → ' + r.status + (r.message ? ' ' + r.message : '')).join('; ') : 'запрос не отправлен';
  const dueNames = () => Array.from(w.document.querySelectorAll('.due-name')).map(e => e.textContent);
  const shown = () => ({
    title: titles(w)[0] || null,
    done: Boolean((w.document.querySelector('#task-list .task-checkbox') || {}).checked),
    inDueBlock: dueNames(),
    emailChecked: $(w, 'set-email').checked
  });
  const now = new Date();
  const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  const TITLE = 'Тест: справка на сегодня';

  httpLog.length = 0;
  await addTaskUi(w, TITLE, 'medium', today);
  await until(() => settled(w));
  check('S01', 'Добавить задачу на сегодня: запрос на сохранение принят базой', accepted(writes('tasks')), request(writes('tasks')));
  await reload();
  let s = shown();
  check('S02', 'После перезагрузки задача на месте и стоит в блоке «Сроки рядом»',
    s.title === TITLE && !s.done && s.inDueBlock.includes(TITLE), s);

  httpLog.length = 0;
  const doneButton = w.document.querySelector('.due-done');
  if (doneButton) doneButton.click();
  await sleep(100);
  await until(() => settled(w));
  check('S03', '«Готово» в блоке «Сроки рядом»: запрос на сохранение принят базой', accepted(writes('tasks')), request(writes('tasks')));

  httpLog.length = 0;
  $(w, 'due-settings').click();
  await sleep(30);
  if ($(w, 'set-email').checked) $(w, 'set-email').click();
  $(w, 'settings-save').click();
  await until(() => !w.eval('settingsSaving'));
  await sleep(30);
  // Первое сохранение: изменение не находит строки (0), затем строка создаётся (1)
  const saved = writes('reminder_settings');
  check('S04', 'Настройки: снять письмо-сводку, «Сохранить» — запрос принят базой',
    saved.every(r => r.status === 200) && saved.some(r => r.rows === 1) && $(w, 'settings-message').textContent.startsWith('Настройки сохранены.'),
    request(writes('reminder_settings')));

  await reload();
  s = shown();
  check('S05', 'После перезагрузки задача выполнена, в блоке сроков её нет', s.done && !s.inDueBlock.includes(TITLE), s);
  check('S06', 'После перезагрузки флажок письма-сводки снят', !s.emailChecked, s);

  // Снимок для отчёта: блок сроков, список и флажок писем после перезагрузки
  w.document.querySelectorAll('input[type=checkbox]').forEach(el => el.toggleAttribute('checked', el.checked));
  const part = id => { const el = w.document.getElementById(id); return (el.closest('article, section') || el).outerHTML; };
  await fetch('/snapshot', { method: 'POST', body: '<!DOCTYPE html><html lang="ru"><head>' + w.document.head.innerHTML +
    '</head><body><main class="container">' + part('due-section') + part('task-list') + $(w, 'settings-mail').outerHTML + '</main></body></html>' });

  const OFFLINE = 'Тест: задача без сети';
  net.offline = true;
  $(w, 'task-title').scrollIntoView();
  $(w, 'task-title').value = OFFLINE;
  $(w, 'task-deadline').value = today;
  $(w, 'task-form').requestSubmit();
  // Ждём любой ответ приложения: ошибку или (при поломке) очищенную форму
  await until(() => notice(w).includes('не сохранена') || $(w, 'task-title').value === '');
  await sleep(100);
  const box = $(w, 'notice').getBoundingClientRect();
  const offline = { notice: notice(w), field: $(w, 'task-title').value, listed: titles(w),
    onScreen: box.height > 0 && box.top >= 0 && box.bottom <= w.innerHeight };
  check('S07', 'Без сети «Добавить»: «Задача не сохранена» на экране, название осталось в поле, в списке задачи нет',
    offline.notice.includes('Задача не сохранена') && offline.onScreen && offline.field === OFFLINE && !offline.listed.includes(OFFLINE), offline);
  net.offline = false;
  await reload();
  const rows = await admin("select count(*)::int as n from public.tasks where title = '" + OFFLINE + "'");
  const after = { rows: rows, listed: titles(w) };
  check('S08', 'Сеть вернулась, перезагрузка: этой задачи нет ни в базе, ни на экране, прежняя на месте',
    JSON.stringify(rows).includes('"n":0') && after.listed.length === 1 && after.listed[0] === TITLE, after);

  jsErrors.push(...errorsOf(w));
  check('S09', 'Ошибок JavaScript на странице нет', jsErrors.length === 0, jsErrors);
"""


def report_page(lines, ok, broken):
    colour = "#1b7f3b" if ok else "#b3261e"
    rows = "".join('<div style="color:%s">%s</div>' % (
        "#b3261e" if " FAIL " in line else "#111", html.escape(line)) for line in lines)
    return ('<!DOCTYPE html><meta charset="utf-8"><body style="margin:16px;font:14px/1.5 Consolas,monospace;'
            'background:#fff;color:#111"><div style="font:bold 22px sans-serif;color:%s">%s</div>'
            '<div style="font:14px sans-serif;margin:4px 0 10px">Нарочная поломка: %s</div>'
            '<div style="white-space:pre-wrap">%s</div>'
            '<div style="font:bold 14px sans-serif;margin:14px 0 4px">Приложение после перезагрузки '
            '(проверки S05 и S06), снято тестом:</div>'
            '<iframe src="/snapshot.html" style="width:100%%;height:620px;border:2px solid %s"></iframe>'
            % (colour, "ТЕСТ ПРОШЁЛ" if ok else "ТЕСТ УПАЛ", html.escape(BREAKS[broken]), rows, colour))


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    args = sys.argv[1:]
    broken = args[args.index("--break") + 1] if "--break" in args else None
    shot_dir = os.path.abspath(args[args.index("--shot") + 1]) if "--shot" in args else None
    if broken not in BREAKS:
        print("Неизвестная поломка: %s (есть silent, server, offline)" % broken)
        sys.exit(2)
    with open(os.path.join(HERE, "stand.html"), encoding="utf-8") as f:
        stand = f.read().replace("\r\n", "\n")
    if stand.count(START) != 1 or stand.count(END) != 1 or stand.count(REST) != 1:
        print("stand.html изменился: не найдены границы сценария")
        sys.exit(2)
    page = stand[:stand.index(START)] + SCENARIO + stand[stand.index(END):]
    page = page.replace(REST, OFF + REST)
    with open(os.path.join(REPO, "cloud.js"), encoding="utf-8") as f:
        cloud = f.read().replace("\r\n", "\n")
    if broken == "silent":
        if cloud.count(SEND) != 1:
            print("cloud.js изменился: не найдена строка сохранения")
            sys.exit(2)
        cloud = cloud.replace(SEND, FAKE)
    with open(os.path.join(REPO, "app.js"), encoding="utf-8") as f:
        app = f.read().replace("\r\n", "\n")
    if broken == "offline":
        if app.count(ERROR) != 1:
            print("app.js изменился: не найдена строка ошибки сохранения")
            sys.exit(2)
        app = app.replace(ERROR, LIE)
    served = {
        "/tests/e2e/stand.html": (page.encode("utf-8"), "text/html; charset=utf-8"),
        "/cloud.js": (cloud.encode("utf-8"), "text/javascript; charset=utf-8"),
        "/app.js": (app.encode("utf-8"), "text/javascript; charset=utf-8"),
    }
    state = {}
    done = threading.Event()

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=REPO, **kw)

        def log_message(self, *a):
            pass

        def guess_type(self, path):
            if path.endswith(".wasm"):
                return "application/wasm"
            if path.endswith(".js"):
                return "text/javascript"
            return super().guess_type(path)

        def do_GET(self):
            item = served.get(self.path.split("?")[0])
            if item is None:
                return super().do_GET()
            self.send_response(200)
            self.send_header("Content-Type", item[1])
            self.send_header("Content-Length", str(len(item[0])))
            self.end_headers()
            self.wfile.write(item[0])

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            self.send_response(204)
            self.end_headers()
            if self.path == "/snapshot":
                served["/snapshot.html"] = (body, "text/html; charset=utf-8")
            else:
                state["result"] = body.decode("utf-8")
                done.set()

    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % httpd.server_address[1]

    def chrome(*extra):
        profile = tempfile.mkdtemp(prefix="chrome-save-")
        return profile, subprocess.Popen(
            [CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
             "--disable-background-networking", "--disable-component-update", "--disable-sync",
             "--user-data-dir=" + profile] + list(extra),
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def stop(profile, proc):
        # вместе с дочерними процессами Chrome, иначе они остаются и держат вывод
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
        proc.wait()
        shutil.rmtree(profile, ignore_errors=True)

    profile, proc = chrome(base + "/tests/e2e/stand.html" + ("?break=" + broken if broken else ""))
    try:
        ok = done.wait(180)
    finally:
        stop(profile, proc)
    if not ok:
        print("Нет результата за 180 с")
        sys.exit(2)

    res = json.loads(state["result"])
    lines = []
    for c in res["cases"]:
        lines.append("%-5s %s %s" % (c["id"], "PASS" if c["pass"] else "FAIL", c["name"]))
        if not c["pass"]:
            lines.append("      " + c["detail"][:300])
    lines.append("")
    lines.append("Итог: %d из %d PASS, не прошли: %s" % (
        res["passed"], res["total"], ", ".join(res["failed"]) or "нет"))
    passed = res["total"] > 0 and not res["failed"]
    command = "python -I tests/e2e/run_save_reload.py" + (" --break " + broken if broken else "")
    header = ["Сквозной тест: сохранение и перезагрузка",
              "Запуск: " + datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
              "Команда: " + command,
              "Нарочная поломка: " + BREAKS[broken], res["environment"], ""]
    text = "\n".join(header + lines) + "\n"
    name = "save-reload" + ("-break-" + broken if broken else "")
    with open(os.path.join(HERE, "results", name + ".txt"), "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print(text, flush=True)

    if shot_dir and "/snapshot.html" in served:
        os.makedirs(shot_dir, exist_ok=True)
        shot = os.path.join(shot_dir, name + ".png")
        served["/report.html"] = (report_page(header[1:3] + [""] + lines, passed, broken).encode("utf-8"),
                                  "text/html; charset=utf-8")
        profile, proc = chrome("--window-size=900,1170", "--hide-scrollbars", "--screenshot=" + shot,
                               base + "/report.html")
        try:
            proc.wait(60)
            print("Снимок: " + shot)
        except subprocess.TimeoutExpired:
            print("Снимок не сделан: Chrome не ответил за 60 с")
        finally:
            stop(profile, proc)
    httpd.shutdown()
    sys.exit(0 if passed else 1)


if __name__ == "__main__":
    main()
