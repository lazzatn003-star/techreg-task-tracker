"""Регрессионный тест миграции 20261115160000_restore_update_deadline_grant.sql.

1. Поднимает локальный веб-сервер на 127.0.0.1 (случайный порт), корень — репозиторий.
2. Открывает tests/regression/deadline_grant.html в headless Chrome с временным профилем.
3. Страница создаёт новые базы PGlite в памяти, применяет миграции проекта,
   выполняет проверки и отправляет результат POST-запросом на /result.
4. Результат сохраняется в tests/regression/results/.

Нужны: docs/hard18/vendor (python -I docs/hard18/fetch_pglite.py) и
tests/regression/vendor/supabase.js (python -I tests/regression/fetch_supabase_js.py).
Сетевые обращения: только 127.0.0.1. Рабочая база Supabase не используется.
Код выхода 0 — все проверки PASS.

usage: python -I tests/regression/run_deadline_grant.py            # тест
       python -I tests/regression/run_deadline_grant.py --control  # контроль: без исправления,
                                                                   # проверки исправления обязаны дать FAIL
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
    os.path.join(HERE, "vendor", "supabase.js"): "python -I tests/regression/fetch_supabase_js.py",
}
TIMEOUT = 240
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
    control = "--control" in sys.argv[1:]
    name = "deadline_grant-control" if control else "deadline_grant"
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
    profile = tempfile.mkdtemp(prefix="chrome-regression-")
    url = "http://127.0.0.1:%d/tests/regression/deadline_grant.html%s" % (
        httpd.server_address[1], "?control=no_fix" if control else "")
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

    lines = ["Регрессионный тест: UPDATE deadline (миграция 20261115160000)",
             "Запуск: %s, коммит: %s" % (started, commit),
             "Команда: python -I tests/regression/run_deadline_grant.py%s" % (" --control" if control else ""),
             "Режим: %s" % ("КОНТРОЛЬ — миграция 2 не применяется, проверки исправления обязаны дать FAIL" if control else "тест исправления"),
             "Среда: %s" % res.get("environment", ""),
             "PostgreSQL: %s" % res.get("postgres", ""), ""]
    for c in res["cases"]:
        lines.append("%-5s %-4s %s" % (c["id"], "PASS" if c["pass"] else "FAIL", c["name"]))
        if not c["pass"]:
            lines.append("           " + c["detail"][:500])
    lines.append("")
    lines.append("Итог: %d из %d PASS%s" % (res["passed"], res["total"],
                                           "" if not res["failed"] else ", не прошли: " + ", ".join(res["failed"])))
    if control:
        missed = sorted(CONTROL_MUST_FAIL - set(res["failed"]))
        lines.append("Контроль: %s" % ("тест обнаруживает отсутствие исправления (FAIL на " + ", ".join(sorted(CONTROL_MUST_FAIL)) + ")"
                                         if not missed else "НЕ ОБНАРУЖЕНО, прошли без исправления: " + ", ".join(missed)))
    with open(os.path.join(RESULTS, name + ".txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    if control:
        sys.exit(0 if CONTROL_MUST_FAIL <= set(res["failed"]) else 1)
    sys.exit(0 if not res["failed"] and res["total"] > 0 else 1)


if __name__ == "__main__":
    main()
