"""Тесты интерфейса TechReg Task Tracker (настоящие index.html, app.js, cloud.js, config.js в iframe).

  tests.html        — гостевой режим (localStorage)
  cloud-tests.html  — режим «Аккаунт» с ИМИТАЦИЕЙ Supabase (createMockSupabase в harness.js).
                      Это проверка логики приложения, а не работы реального Supabase.
  reminders-tests.html — напоминания о сроках: блок, «Готово», настройки (та же имитация)

Локальный сервер 127.0.0.1 (случайный порт), headless Chrome с временным профилем.
Сеть наружу не используется: SDK с CDN в тестах не загружается.

usage: python -I tests/ui/run_ui_tests.py [tests.html|cloud-tests.html ...]
       python -I tests/ui/run_ui_tests.py --baseline <коммит> cloud-tests.html
         контроль: app.js, cloud.js и style.css берутся из указанного коммита (git show),
         тесты — текущие. Показывает, какие проверки падают на старом коде.
       python -I tests/ui/run_ui_tests.py --controls
         контрольные ошибки напоминаний: копия app.js с одной намеренной поломкой (в памяти);
         названные проверки reminders-tests.html обязаны дать FAIL. Итог — results/reminders-controls.txt.
Код выхода 0 — все проверки PASS и нет горизонтальной прокрутки
(в режиме --baseline код выхода всегда 0, итог — в results/baseline-*.txt).
"""
import datetime
import html
import http.server
import json
import os
import re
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
PAGES = ["tests.html", "cloud-tests.html", "reminders-tests.html"]

# Контрольные ошибки: (что сломано, фрагмент app.js, замена, проверки, которые обязаны упасть)
CONTROLS = {
    "double_click": ("принимается второй щелчок двойного нажатия",
                     "if (event.detail > 1) {", "if (false) {", {"F04"}),
    "done_not_saved": ("«Готово» не меняет статус",
                       "const result = setStatus(id, 'done');", "const result = true;", {"F02", "F16"}),
    "guest_settings_in_account": ("в аккаунте действуют гостевые настройки",
                                  "  reminderSettings = defaultReminderSettings();\n  accountSettingsState = 'loading';",
                                  "  reminderSettings = loadGuestSettings();\n  accountSettingsState = 'loading';", {"S16"}),
    "error_shown_as_empty": ("ошибка загрузки не отличается от пустого списка",
                             "if (noConnection || listState === 'error') {", "if (false) {", {"D11", "D15"}),
    "no_validation": ("настройки без единого срока сохраняются",
                      "  if (problem) {\n    showSettingsMessage('warn', problem);",
                      "  if (false) {\n    showSettingsMessage('warn', problem);", {"S05"}),
}


BASELINE = {}  # путь -> содержимое файла из старого коммита


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=REPO, **kw)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in BASELINE:
            body = BASELINE[path]
            self.send_response(200)
            self.send_header("Content-Type", ("text/css" if path.endswith(".css") else "text/javascript") + "; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def git_head():
    try:
        h = subprocess.run(["git", "-C", REPO, "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
        d = subprocess.run(["git", "-C", REPO, "status", "--porcelain"], capture_output=True, text=True).stdout.strip()
        return h + (" + незакоммиченные изменения" if d else "")
    except Exception:
        return "?"


def run_page(port, page):
    profile = tempfile.mkdtemp(prefix="chrome-ui-")
    try:
        out = subprocess.run(
            [CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
             "--disable-background-networking", "--disable-component-update", "--disable-sync",
             "--user-data-dir=" + profile, "--virtual-time-budget=120000", "--dump-dom",
             "http://127.0.0.1:%d/tests/ui/%s" % (port, page)],
            capture_output=True, timeout=300)
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    dom = out.stdout.decode("utf-8", "replace")
    m = re.search(r'<pre id="out">(.*?)</pre>', dom, re.S)
    text = html.unescape(m.group(1)) if m else "NO OUTPUT"
    try:
        return json.loads(text)
    except Exception:
        return {"error": text[:3000], "results": []}


def run_controls():
    source = open(os.path.join(REPO, "app.js"), "rb").read().replace(b"\r\n", b"\n").decode("utf-8")
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    started = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    lines = ["Контрольные ошибки напоминаний (reminders-tests.html)",
             "Запуск: %s, коммит: %s" % (started, git_head()), ""]
    all_ok = True
    try:
        for name, (title, old, new, must) in CONTROLS.items():
            if source.count(old) != 1:
                raise SystemExit("%s: фрагмент найден %d раз(а), ожидался 1" % (name, source.count(old)))
            BASELINE["/app.js"] = source.replace(old, new).encode("utf-8")
            res = run_page(httpd.server_address[1], "reminders-tests.html")
            failed = {r["id"] for r in res.get("results", []) if not r["pass"]}
            ok = must <= failed
            all_ok = all_ok and ok
            lines.append("%s (%s): %s; FAIL: %s" % (
                name, title, "обнаружено" if ok else "НЕ ОБНАРУЖЕНО, ожидались " + ", ".join(sorted(must)),
                ", ".join(sorted(failed)) or "нет"))
    finally:
        BASELINE.clear()
        httpd.shutdown()
    lines += ["", "Итог: " + ("каждая контрольная ошибка даёт FAIL" if all_ok else "ЕСТЬ НЕОБНАРУЖЕННЫЕ")]
    os.makedirs(RESULTS, exist_ok=True)
    with open(os.path.join(RESULTS, "reminders-controls.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    sys.exit(0 if all_ok else 1)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    args = sys.argv[1:]
    if "--controls" in args:
        run_controls()
    baseline = None
    if "--baseline" in args:
        i = args.index("--baseline")
        baseline = args[i + 1]
        del args[i:i + 2]
        for name in ("app.js", "cloud.js", "style.css"):
            BASELINE["/" + name] = subprocess.run(["git", "-C", REPO, "show", baseline + ":" + name],
                                                  capture_output=True, check=True).stdout
    pages = args or PAGES
    os.makedirs(RESULTS, exist_ok=True)
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    started = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    commit = git_head() + (" | app.js, cloud.js, style.css из коммита " + baseline if baseline else "")
    all_ok = True
    lines = ["Тесты интерфейса TechReg Task Tracker", "Запуск: %s, коммит: %s" % (started, commit), ""]
    try:
        for page in pages:
            res = run_page(httpd.server_address[1], page)
            res["started_at"], res["git_commit"], res["page"] = started, commit, page
            name = ("baseline-%s-" % baseline if baseline else "") + page.replace(".html", "")
            with open(os.path.join(RESULTS, name + ".json"), "w", encoding="utf-8") as f:
                json.dump(res, f, ensure_ascii=False, indent=1)
            items = res.get("results", [])
            fails = [r for r in items if not r["pass"]]
            scroll = [r["width"] for r in res.get("responsive", []) if r["horizontalScroll"]]
            ok = bool(items) and not fails and not scroll and "error" not in res
            all_ok = all_ok and ok
            lines.append("%s: %d проверок, PASS %d, FAIL %d%s" % (
                page, len(items), len(items) - len(fails), len(fails),
                "" if "responsive" not in res else ", горизонтальная прокрутка: " + (", ".join(map(str, scroll)) + " px" if scroll else "нет (320–1024 px)")))
            if "error" in res:
                lines.append("  ОШИБКА СТЕНДА: " + res["error"][:500])
            for r in fails:
                lines.append("  FAIL %s %s | %s" % (r["id"], r["name"], str(r.get("detail", ""))[:300]))
    finally:
        httpd.shutdown()
    lines.append("")
    lines.append("Итог: " + ("все проверки PASS" if all_ok else "ЕСТЬ FAIL"))
    with open(os.path.join(RESULTS, ("baseline-%s-" % baseline if baseline else "") + "summary.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    sys.exit(0 if (all_ok or baseline) else 1)


if __name__ == "__main__":
    main()
