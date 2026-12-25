"""Проверка compare_counts.py на временном PostgreSQL на этом компьютере.

Поднимает одноразовый кластер (данные — в папке из первого аргумента), кладёт
туда выдуманные строки и сверяет их с выдуманными ответами «продакшна».
Настоящие базы не подключаются.

usage: python -I test_compare_counts.py <временная папка>
"""
import json
import os
import socket
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.join(HERE, "..", "..", "scripts", "restore")
sys.path.insert(0, SCRIPTS)
import compare_counts as cc  # noqa: E402

BIN = os.path.dirname(cc.PSQL)
BACKUP = "2026-12-25T21:00:00+05:00"


def run(*command, **kw):
    return subprocess.run(command, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", **kw)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    base = tempfile.mkdtemp(prefix="pg-", dir=sys.argv[1])
    data = os.path.join(base, "data")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    subprocess.run([os.path.join(BIN, "initdb.exe"), "-D", data, "-U", "postgres",
                    "-A", "trust", "-E", "UTF8", "--locale=C"], check=True, capture_output=True)
    ctl = os.path.join(BIN, "pg_ctl.exe")
    # без capture_output: сервер унаследовал бы канал, и запуск бы не завершился
    subprocess.run([ctl, "-D", data, "-l", os.path.join(base, "log.txt"), "-o",
                    "-p %d -c listen_addresses=127.0.0.1" % port, "-w", "start"],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    failed = 0
    try:
        setup = ["create schema auth"]
        for table, column in cc.TABLES.items():
            setup.append("create table %s (%s timestamptz)" % (table, column))
            setup.append("insert into %s values ('2026-12-01'), ('2026-12-02')" % table)
        done = run(cc.PSQL, "-X", "-h", "127.0.0.1", "-p", str(port), "-U", "postgres",
                   "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "; ".join(setup))
        assert done.returncode == 0, done.stderr

        def compare(change, copy_host="127.0.0.1", extra=()):
            prod = [{"table_name": t, "total": 2, "newer": 0} for t in cc.TABLES]
            prod[0].update(change)
            path = os.path.join(base, "prod.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(prod, f)
            return run(sys.executable, "-I", os.path.join(SCRIPTS, "compare_counts.py"),
                       "--copy-host", copy_host, "--copy-port", str(port),
                       "--prod-json", path, "--backup-time", BACKUP, *extra)

        cases = [
            ("строки совпадают", compare({}), 0, "совпадает"),
            ("в продакшне новая задача после бэкапа", compare({"total": 3, "newer": 1}),
             0, "объяснимо"),
            ("в копии не хватает строки", compare({"total": 3}), 1, "НЕ ОБЪЯСНЕНО"),
            ("в копии лишняя строка", compare({"total": 1}), 1, "НЕ ОБЪЯСНЕНО"),
            ("копией назван продакшн", compare({}, "db.%s.supabase.co" % cc.PROD_REF),
             1, "ОТКАЗ"),
            ("копией назван продакшн через пользователя пулера",
             compare({}, extra=("--copy-user", "postgres." + cc.PROD_REF)), 1, "ОТКАЗ"),
        ]
        for title, done, code, text in cases:
            out = done.stdout + done.stderr
            ok = done.returncode == code and text in out
            failed += not ok
            print("%s  %-50s код %d" % ("PASS" if ok else "FAIL", title, done.returncode))
            if not ok:
                print(out)
        def manifest(rows):
            path = os.path.join(base, "manifest.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"created_at": BACKUP, "rows": {t: rows for t in cc.TABLES}}, f)
            return ("--manifest", path)

        for title, done, code, text in [
                ("восстановлено всё, что было в копии", compare({}, extra=manifest(2)), 0, "совпадает"),
                ("восстановлено меньше, чем было в копии", compare({}, extra=manifest(3)), 1, "ПОТЕРЯ")]:
            ok = done.returncode == code and text in done.stdout
            failed += not ok
            print("%s  %-50s код %d" % ("PASS" if ok else "FAIL", title, done.returncode))
        # транзакция read only: запись должна отклоняться
        done = run(cc.PSQL, "-X", "-h", "127.0.0.1", "-p", str(port), "-U", "postgres",
                   "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c",
                   "begin transaction read only; delete from public.tasks; commit;")
        ok = done.returncode != 0 and "read-only" in done.stderr
        failed += not ok
        print("%s  %-50s" % ("PASS" if ok else "FAIL", "в транзакции read only удаление отклонено"))
        print("\nПример отчёта:\n" + compare({"total": 3, "newer": 1}).stdout)
    finally:
        subprocess.run([ctl, "-D", data, "-m", "fast", "-w", "stop"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print("Итог: PASS %d из 9" % (9 - failed))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
