"""Воспроизведение: старая форма редактирования отменяет «Готово» из другой вкладки.

Берёт стенд tests/e2e/stand.html (настоящие приложение, supabase-js, PostgreSQL PGlite
с миграциями; ИМИТАЦИЯ — окружение Supabase, HTTP-слой и Auth), заменяет в памяти его
сценарий на сценарий с двумя вкладками (два iframe) и запускает в headless Chrome.
stand.html и сохранённые результаты e2e не меняются. Рабочая база не используется.

PASS — приложение ведёт себя правильно.
--control — копия app.js сохраняет все поля формы, как раньше; A1, A3 и A5 обязаны дать FAIL.
Результат: tests/e2e/results/stale-form.txt (контроль: stale-form-control.txt).
Код выхода: без --control 0 — все PASS; с --control 0 — поломка обнаружена.

usage: python -I tests/e2e/run_stale_form.py [--control]
"""
import datetime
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
FIX = "        delete fields[name];\n"  # строка app.js, которую убирает --control
START = "  // ===== База со всеми миграциями ====="
END = "} catch (e) {\n  net.fail = false; net.gate = null; net.loseTaskInsert = false;"

SCENARIO = r"""
  const dbStatus = async () => (await admin('select title, status from public.tasks'))[0];
  const guestRow = () => JSON.parse(localStorage.getItem(TASKS_KEY))[0];
  const checkbox = w => w.document.querySelector('#task-list > li .task-checkbox');
  const formStatus = w => { const el = w.document.querySelector('.edit-status'); return el && el.value; };
  const openEdit = w => w.document.querySelector('#task-list > li .task-edit').click();
  async function saveTitle(w, title) {
    const input = w.document.querySelector('.edit-title');
    input.value = title; fire(input, 'input');
    w.document.querySelector('.edit-form').requestSubmit();
    await until(() => !w.document.querySelector('.edit-form'));
    await sleep(100);
  }
  // Две вкладки: openApp не должен удалять первую
  async function secondTab() { const first = frame; frame = null; const w = await openApp(); return { w, first }; }
  function closeTabs() { document.getElementById('frames').textContent = ''; frame = null; }

  // ===== Режим «Аккаунт» =====
  // Форма открыта в А, пока задача todo; Б отмечает «Готово»
  async function accountCase() {
    closeTabs();
    await freshDb(true); localStorage.clear(); storeSession(A);
    const a = await openApp();
    await until(() => settled(a) && a.eval('periodsReady'));
    await addTaskUi(a, 'Отчёт', 'high', '2026-12-01');
    openEdit(a);
    const { w: b } = await secondTab();
    await until(() => settled(b) && titles(b).length === 1);
    checkbox(b).click();
    await until(() => settled(b) && checkbox(b).checked);
    return { a, b, afterB: (await dbStatus()).status };
  }
  async function refresh(a) {                     // вернулись на вкладку А
    await sleep(3100);                            // приложение перечитывает список не чаще раза в 3 с
    a.dispatchEvent(new a.Event('focus'));
    await until(() => a.eval('tasks[0].status') === 'done' && settled(a));
  }
  const taskRow = async () => (await admin('select title, status, priority, deadline::text deadline from public.tasks'))[0];

  {
    const { a, b, afterB } = await accountCase(); // А ещё не перечитала список
    const seenByA = a.eval('tasks[0].status'), inForm = formStatus(a);
    await saveTitle(a, 'Отчёт (уточнён)');
    const row = await taskRow(), shown = checkbox(a).checked;
    check('A1', 'Аккаунт, А ещё не знает о «Готово»: меняет только название — задача остаётся done, список А это показывает',
      afterB === 'done' && seenByA === 'todo' && inForm === 'todo' && row.title === 'Отчёт (уточнён)' && row.status === 'done' && shown &&
      errorsOf(a).concat(errorsOf(b)).length === 0, { afterB, seenByA, inForm, db: row, shown });
  }
  {
    const { a, b, afterB } = await accountCase();
    await refresh(a);
    const inForm = formStatus(a);
    await saveTitle(a, 'Отчёт (уточнён)');
    const row = await taskRow();
    check('A2', 'Аккаунт, А перечитала список: открытая форма показывает done, после сохранения названия задача остаётся done',
      afterB === 'done' && inForm === 'done' && row.title === 'Отчёт (уточнён)' && row.status === 'done' &&
      errorsOf(a).concat(errorsOf(b)).length === 0, { afterB, inForm, db: row });
  }
  {
    const { a, b } = await accountCase();
    await admin("update public.tasks set priority = 'low', deadline = '2026-12-20'"); // ещё изменения вне А
    await saveTitle(a, 'Отчёт (уточнён)');
    const row = await taskRow();
    check('A3', 'Аккаунт: чужие изменения срока и приоритета старая форма тоже не отменяет',
      row.title === 'Отчёт (уточнён)' && row.status === 'done' && row.priority === 'low' && row.deadline === '2026-12-20' &&
      errorsOf(a).concat(errorsOf(b)).length === 0, { db: row });
  }
  {
    const { a, b } = await accountCase();
    const select = a.document.querySelector('.edit-status');
    select.value = 'in_progress'; fire(select, 'change');
    await saveTitle(a, 'Отчёт (уточнён)');
    const row = await taskRow();
    check('A4', 'Аккаунт: статус, который в старой форме изменили сами, сохраняется',
      row.status === 'in_progress' && errorsOf(a).concat(errorsOf(b)).length === 0, { db: row });
  }
  {
    const { a, b } = await accountCase();
    httpLog.length = 0;
    a.document.querySelector('.edit-form').requestSubmit(); // «Сохранить» без правок
    await until(() => !a.document.querySelector('.edit-form'));
    await sleep(100);
    const row = await taskRow(), writes = httpLog.filter(r => r.path === 'tasks').length;
    check('A5', 'Аккаунт: «Сохранить» без правок в старой форме закрывает её и ничего не отправляет',
      row.status === 'done' && writes === 0 && !a.document.querySelector('.edit-form') &&
      errorsOf(a).concat(errorsOf(b)).length === 0, { db: row, writes });
  }

  // ===== Гостевой режим (localStorage) =====
  closeTabs(); localStorage.clear();
  const a = await openApp();
  await until(() => a.eval('mode') === 'guest');
  await addTaskUi(a, 'Отчёт', 'high', '2026-12-01');
  openEdit(a);
  const { w: b } = await secondTab();
  await until(() => b.eval('mode') === 'guest' && titles(b).length === 1);
  checkbox(b).click();
  await until(() => a.eval('tasks[0].status') === 'done');
  const afterB = guestRow().status, inForm = formStatus(a);
  await saveTitle(a, 'Отчёт (уточнён)');
  const detail = { afterB, inForm, stored: guestRow(), errors: errorsOf(a).concat(errorsOf(b)) };
  check('G1', 'Гость: Б записала done — открытая форма А это показывает', afterB === 'done' && inForm === 'done', detail);
  check('G2', 'Гость: А меняет только название в старой форме — задача остаётся done',
    guestRow().title === 'Отчёт (уточнён)' && guestRow().status === 'done', detail);
"""


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    with open(os.path.join(HERE, "stand.html"), encoding="utf-8") as f:
        stand = f.read().replace("\r\n", "\n")
    if stand.count(START) != 1 or stand.count(END) != 1:
        print("stand.html изменился: не найдены границы сценария")
        sys.exit(2)
    page = (stand[:stand.index(START)] + SCENARIO + stand[stand.index(END):]).encode("utf-8")
    control = "--control" in sys.argv[1:]
    with open(os.path.join(REPO, "app.js"), encoding="utf-8") as f:
        app = f.read().replace("\r\n", "\n")
    if control:
        if app.count(FIX) != 1:
            print("app.js изменился: не найдена строка исправления")
            sys.exit(2)
        app = app.replace(FIX, "")
    app = app.encode("utf-8")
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
            path = self.path.split("?")[0]
            if path == "/tests/e2e/stand.html":
                body, kind = page, "text/html; charset=utf-8"
            elif path == "/app.js":
                body, kind = app, "text/javascript; charset=utf-8"
            else:
                return super().do_GET()
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            state["result"] = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode("utf-8")
            self.send_response(204)
            self.end_headers()
            done.set()

    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    profile = tempfile.mkdtemp(prefix="chrome-stale-")
    url = "http://127.0.0.1:%d/tests/e2e/stand.html" % httpd.server_address[1]
    proc = subprocess.Popen([CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                             "--disable-background-networking", "--disable-component-update", "--disable-sync",
                             "--user-data-dir=" + profile, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ok = done.wait(180)
    finally:
        proc.kill()
        proc.wait()
        shutil.rmtree(profile, ignore_errors=True)
        httpd.shutdown()
    if not ok:
        print("Нет результата за 180 с")
        sys.exit(2)

    res = json.loads(state["result"])
    lines = ["Старая форма редактирования и «Готово» из другой вкладки",
             "Запуск: " + datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
             "Команда: python -I tests/e2e/run_stale_form.py" + (" --control" if control else ""), res["environment"], ""]
    if control:
        lines.insert(3, "Режим: КОНТРОЛЬ — сохраняются все поля формы; A1, A3 и A5 обязаны дать FAIL")
    for c in res["cases"]:
        lines.append("%-5s %s %s" % (c["id"], "PASS" if c["pass"] else "FAIL", c["name"]))
        lines.append("      " + c["detail"])
    lines.append("")
    lines.append("Итог: %d из %d PASS, не прошли: %s" % (res["passed"], res["total"], ", ".join(res["failed"]) or "нет"))
    text = "\n".join(lines) + "\n"
    name = "stale-form-control.txt" if control else "stale-form.txt"
    with open(os.path.join(HERE, "results", name), "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print(text)
    if control:
        caught = {"A1", "A3", "A5"} <= set(res["failed"]) and "SETUP" not in res["failed"]
        print("Контроль: поломка обнаружена" if caught else "Контроль: поломка НЕ обнаружена")
        sys.exit(0 if caught else 1)
    sys.exit(0 if not res["failed"] else 1)


if __name__ == "__main__":
    main()
