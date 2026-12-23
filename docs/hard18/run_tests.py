"""HARD №18 — запуск локальных серверных тестов и сохранение доказательств.

Что делает:
  1. Поднимает локальный веб-сервер на 127.0.0.1 (случайный свободный порт),
     корень — папка репозитория (нужна настоящая миграция из supabase/migrations).
  2. Для каждого запуска открывает docs/hard18/tests/run.html в headless Chrome
     с временным пустым профилем.
  3. Страница создаёт НОВУЮ базу PGlite в памяти, применяет миграции
     (и контрольную ошибку, если задана), выполняет тест и отправляет
     результат POST-запросом на /result этого же локального сервера.
  4. Chrome закрывается, временный профиль удаляется.
  5. Результаты сохраняются в docs/hard18/results/.

Сетевые обращения: только 127.0.0.1. PGlite берётся из docs/hard18/vendor
(сначала запустите fetch_pglite.py). Рабочая база Supabase не используется.

usage:
  python -I docs/hard18/run_tests.py            # все наборы и контрольные ошибки
  python -I docs/hard18/run_tests.py 1          # только тест 1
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
import urllib.parse

CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
RESULTS = os.path.join(HERE, "results")
VENDOR_INDEX = os.path.join(HERE, "vendor", "pglite-0.5.13", "dist", "index.js")
TIMEOUT = 180

# Набор -> запуски: правильная реализация и контрольные ошибки
PLAN = {
    "1": ["correct", "t1_import_overwrites"],
    "2": ["correct", "t2a_second_active_period", "t2b_delete_referenced_period"],
    "3": ["correct", "t3a_link_unverified_google", "t3b_link_phone_on_request",
          "t3c_tasks_visible_to_all", "t3d_tasks_update_any", "t3e_phone_only_signup"],
    "4": ["correct", "t4a_reusable_code", "t4b_expired_code", "t4c_code_any_target", "t4d_no_rate_limit"],
    "5": ["correct", "t5a_reusable_code", "t5b_expired_code", "t5c_any_sender", "t5d_duplicate_phone",
          "t5e_redelivery", "t5f_consume_by_browser", "t5g_no_attempt_limit",
          "t5h_finish_trusts_webhook", "t5i_no_auth_conflict_check", "t5j_link_without_consent",
          "t5k_consent_any_number", "t5l_no_session_check", "t5m_no_purge", "t5n_unlink_without_session",
          "t5o_unlink_locks_out", "t5p_unlink_keeps_auth_phone"],
    "6": ["correct", "t6a_links_writable_by_users", "t6b_consume_by_users", "t6c_request_by_anon"],
    "7": ["correct", "t7a_profiles_writable", "t7b_list_without_role_check", "t7c_is_admin_any_user",
          "t7d_admin_policy_on_tasks", "t7e_default_grants_kept"],
}


class Server:
    def __init__(self):
        self.result = None
        self.event = threading.Event()
        server = self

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
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                server.result = body.decode("utf-8")
                self.send_response(204)
                self.end_headers()
                server.event.set()

        self.httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def run_page(self, query):
        self.result = None
        self.event.clear()
        url = "http://127.0.0.1:%d/docs/hard18/tests/run.html?%s" % (self.port, query)
        profile = tempfile.mkdtemp(prefix="chrome-hard18-")
        proc = subprocess.Popen(
            [CHROME, "--headless=new", "--disable-gpu", "--no-first-run",
             "--no-default-browser-check", "--disable-background-networking",
             "--disable-component-update", "--disable-sync",
             "--user-data-dir=" + profile, url],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            ok = self.event.wait(TIMEOUT)
        finally:
            proc.kill()
            proc.wait()
            shutil.rmtree(profile, ignore_errors=True)
        if not ok:
            return {"runner_error": "нет результата за %d с" % TIMEOUT, "cases": [], "failed": ["RUNNER"]}
        return json.loads(self.result)

    def close(self):
        self.httpd.shutdown()


# Сколько проверок должно выполниться в каждом наборе: если тест оборвался
# на середине, запуск не засчитывается.
EXPECTED_CASES = {"1": 9, "2": 11, "3": 18, "4": 14, "5": 37, "6": 7, "7": 16}


def verdict(suite, variant, res):
    """correct: выполнены ВСЕ проверки набора и все прошли (PASS).
    Контрольная ошибка: ожидается FAIL на нарушенном правиле."""
    failed = set(res.get("failed", []))
    complete = res.get("total") == EXPECTED_CASES[suite]
    if variant == "correct":
        ok = complete and not failed
        return ("PASS" if ok else "FAIL"), ok
    expected = set((res.get("broken") or {}).get("expected_failures", []))
    detected = complete and bool(expected) and expected.issubset(failed) and "SETUP" not in failed
    return ("FAIL" if failed else "PASS"), detected


def infra_error(res):
    """Ни одной проверки не выполнено из-за среды: нет ответа страницы или не загрузился модуль."""
    if res.get("runner_error"):
        return True
    cases = res.get("cases") or []
    return (len(cases) == 1 and cases[0].get("id") == "SETUP"
            and "Failed to fetch dynamically imported module" in cases[0].get("detail", ""))


def git_head():
    try:
        out = subprocess.run(["git", "-C", REPO, "rev-parse", "--short", "HEAD"],
                             capture_output=True, text=True, timeout=10)
        return out.stdout.strip()
    except Exception:
        return "?"


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    if not os.path.exists(VENDOR_INDEX):
        print("Нет PGlite в docs/hard18/vendor. Сначала: python -I docs/hard18/fetch_pglite.py")
        sys.exit(1)
    suites = sys.argv[1:] or sorted(PLAN)
    os.makedirs(RESULTS, exist_ok=True)
    started = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    server = Server()
    rows = []
    log = ["Запуск %s, коммит %s, команда: python -I docs/hard18/run_tests.py %s" % (
        started, git_head(), " ".join(sys.argv[1:]))]
    try:
        for suite in suites:
            for variant in PLAN[suite]:
                query = urllib.parse.urlencode({"suite": suite, "variant": variant})
                res = server.run_page(query)
                # Сбой инфраструктуры (Chrome не вернул результат или не загрузил PGlite)
                # до первой проверки — не результат теста: один повтор, факт пишется в журнал.
                if infra_error(res):
                    log.append("Тест %s | %s: сбой окружения (%s) — повтор" % (
                        suite, variant, (res.get("runner_error") or res["cases"][0]["detail"])[:120]))
                    res = server.run_page(query)
                outcome, evidence_ok = verdict(suite, variant, res)
                res["outcome"] = outcome
                res["evidence_ok"] = evidence_ok
                res["git_commit"] = git_head()
                name = "test%s-%s.json" % (suite, variant)
                with open(os.path.join(RESULTS, name), "w", encoding="utf-8") as f:
                    json.dump(res, f, ensure_ascii=False, indent=2)
                rows.append((suite, variant, outcome, evidence_ok, res))
                line = "Тест %s | %-30s | %-4s | проверок %s, не прошло: %s | %s" % (
                    suite, variant, outcome, res.get("total", 0), ",".join(res.get("failed", [])) or "-",
                    "доказательство OK" if evidence_ok else "НЕ КАК ОЖИДАЛОСЬ")
                log.append(line)
                print(line)
    finally:
        server.close()

    lines = ["# Результаты локальных тестов HARD №18", "",
             "Запуск: %s, коммит `%s`." % (started, git_head()),
             "Среда: PGlite 0.5.13 (PostgreSQL в WebAssembly) в headless Chrome + имитация окружения Supabase. "
             "Это локальные тесты, не интеграционные проверки рабочей базы.", "",
             "Команда: `python -I docs/hard18/run_tests.py %s`" % " ".join(sys.argv[1:]), "",
             "| Тест | Вариант | Итог | Проверок | Не прошли | Ожидалось | Доказательство |",
             "|---|---|---|---|---|---|---|"]
    for suite, variant, outcome, ok, res in rows:
        expected = "все PASS" if variant == "correct" else "FAIL на " + ", ".join((res.get("broken") or {}).get("expected_failures", []))
        lines.append("| %s | %s | %s | %s | %s | %s | %s |" % (
            suite, variant, outcome, res.get("total", 0), ", ".join(res.get("failed", [])) or "—",
            expected, "✅" if ok else "❌"))
    lines.append("")
    lines.append("Подробности каждой проверки — в файлах `test<N>-<вариант>.json` в этой папке.")
    with open(os.path.join(RESULTS, "summary.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    log.append("Итог: " + ("все доказательства как ожидалось" if all(r[3] for r in rows) else "ЕСТЬ ОТКЛОНЕНИЯ"))
    with open(os.path.join(RESULTS, "run_log.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(log) + "\n")
    print("Сохранено:", RESULTS)
    sys.exit(0 if all(ok for *_, ok, _ in rows) else 1)


if __name__ == "__main__":
    main()
