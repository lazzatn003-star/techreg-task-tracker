"""Сквозной локальный тест (tests/e2e/stand.html): настоящее приложение + PostgreSQL (PGlite) + ИМИТАЦИЯ PostgREST/Auth.

1. Поднимает локальный веб-сервер на 127.0.0.1 (случайный порт), корень — репозиторий.
2. Открывает tests/regression/deadline_grant.html в headless Chrome с временным профилем.
3. Страница создаёт новые базы PGlite в памяти, применяет миграции проекта,
   выполняет проверки и отправляет результат POST-запросом на /result.
4. Результат сохраняется в tests/regression/results/.

Нужны: docs/hard18/vendor (python -I docs/hard18/fetch_pglite.py) и
tests/regression/vendor/supabase.js (python -I tests/regression/fetch_supabase_js.py).
Сетевые обращения: только 127.0.0.1. Рабочая база Supabase не используется.
Код выхода 0 — все проверки PASS.

usage: python -I tests/e2e/run_e2e.py            # тест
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
RESULTS = os.path.join(HERE, "results")
NEEDED = {
    os.path.join(REPO, "docs", "hard18", "vendor", "pglite-0.5.13", "dist", "index.js"): "python -I docs/hard18/fetch_pglite.py",
    os.path.join(REPO, "tests", "regression", "vendor", "supabase.js"): "python -I tests/regression/fetch_supabase_js.py",
}
TIMEOUT = 600  # в контрольном режиме проверки ждут таймаутов
# Что обязано упасть в контрольном запуске (без исправления)
CONTROL_MUST_FAIL = {"R05", "R06", "R08", "R09", "R20", "N03", "G01", "G02"}


def git_head():
    try:
        out = subprocess.run(["git", "-C", REPO, "rev-parse", "--short", "HEAD"], capture_output=True, text=True, timeout=10)
        dirty = subprocess.run(["git", "-C", REPO, "status", "--porcelain"], capture_output=True, text=True, timeout=10)
        return out.stdout.strip() + (" + незакоммиченные изменения" if dirty.stdout.strip() else "")
    except Exception:
        return "?"


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    # --control [rls_open] — политика чтения tasks открыта для всех (обязаны упасть E16, E21, E23);
    # --control phone_signup — вход по номеру с shouldCreateUser: true (обязана упасть E27);
    # --control no_task_id — номер новой задачи не отправляется (обязаны упасть E46, E47);
    # --control full_save — настройки сохраняются всеми полями формы (обязана упасть E50);
    # --control email_stuck — изменение флажка «Письма» не отправляется (обязана упасть E51)
    args = sys.argv[1:]
    control = None
    if "--control" in args:
        i = args.index("--control")
        control = args[i + 1] if i + 1 < len(args) and not args[i + 1].startswith("-") else "rls_open"
    name = {None: "e2e", "rls_open": "e2e-control-rls", "phone_signup": "e2e-control-phone",
            "no_task_id": "e2e-control-task-id", "full_save": "e2e-control-full-save",
            "email_stuck": "e2e-control-email-stuck"}[control]
    for path, cmd in NEEDED.items():
        if not os.path.exists(path):
            print("Нет файла %s. Сначала: %s" % (path, cmd))
            sys.exit(1)
    state = {}
    done = threading.Event()

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=REPO, **kw)

        def log_message(self, *a):
            pass

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def guess_type(self, path):
            if path.endswith(".wasm"):
                return "application/wasm"
            if path.endswith(".js"):
                return "text/javascript"
            return super().guess_type(path)

        def do_POST(self):
            if self.path != "/result":
                self.send_error(404)
                return
            state["result"] = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode("utf-8")
            self.send_response(204)
            self.end_headers()
            done.set()

    started = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    commit = git_head()
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    profile = tempfile.mkdtemp(prefix="chrome-e2e-")
    url = "http://127.0.0.1:%d/tests/e2e/stand.html%s" % (
        httpd.server_address[1], ("?control=" + control) if control else "")
    proc = subprocess.Popen([CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                             "--disable-background-networking", "--disable-component-update", "--disable-sync",
                             "--user-data-dir=" + profile, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ok = done.wait(TIMEOUT)
    finally:
        proc.kill()
        proc.wait()
        shutil.rmtree(profile, ignore_errors=True)
        httpd.shutdown()
    if not ok:
        print("Нет результата за %d с" % TIMEOUT)
        sys.exit(2)

    res = json.loads(state["result"])
    res["started_at"] = started
    res["git_commit"] = commit
    os.makedirs(RESULTS, exist_ok=True)
    with open(os.path.join(RESULTS, name + ".json"), "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False, indent=2)

    lines = ["Сквозной локальный тест: приложение + PostgreSQL",
             "Запуск: %s, коммит: %s" % (started, commit),
             "Команда: python -I tests/e2e/run_e2e.py%s" % ((" --control " + control) if control else ""),
             "Режим: %s" % ({None: "обычный",
                             "rls_open": "КОНТРОЛЬ — политика чтения tasks открыта для всех; проверки изоляции обязаны дать FAIL",
                             "phone_signup": "КОНТРОЛЬ — вход по номеру с shouldCreateUser: true; E27 обязана дать FAIL",
                             "no_task_id": "КОНТРОЛЬ — номер новой задачи не отправляется в базу; E46 и E47 обязаны дать FAIL",
                             "full_save": "КОНТРОЛЬ — сохраняются все поля формы, а не изменённые; E50 обязана дать FAIL",
                             "email_stuck": "КОНТРОЛЬ — изменение флажка «Письма» не отправляется; E51 обязана дать FAIL"}[control]),

             "Среда: %s" % res.get("environment", ""),
             "PostgreSQL: %s" % res.get("postgres", ""), ""]
    for c in res["cases"]:
        lines.append("%-5s %-4s %s" % (c["id"], "PASS" if c["pass"] else "FAIL", c["name"]))
        if not c["pass"]:
            lines.append("           " + c["detail"][:500])
    lines.append("")
    lines.append("Итог: %d из %d PASS%s" % (res["passed"], res["total"],
                                           "" if not res["failed"] else ", не прошли: " + ", ".join(res["failed"])))
    # Контроль: проверки изоляции обязаны упасть, когда политика чтения открыта
    must = {"rls_open": {"E16", "E21", "E23"}, "phone_signup": {"E27"},
            "no_task_id": {"E46", "E47"}, "full_save": {"E50"}, "email_stuck": {"E51"}}.get(control, set())
    if control:
        missed = sorted(must - set(res["failed"]))
        lines.append("Контроль: " + (("нарушение обнаружено (FAIL на " + ", ".join(sorted(must)) + ")") if not missed
                                     else "НЕ ОБНАРУЖЕНО, прошли: " + ", ".join(missed)))
    with open(os.path.join(RESULTS, name + ".txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    if control:
        sys.exit(0 if must <= set(res["failed"]) else 1)
    sys.exit(0 if not res["failed"] and res["total"] > 0 else 1)


if __name__ == "__main__":
    main()
