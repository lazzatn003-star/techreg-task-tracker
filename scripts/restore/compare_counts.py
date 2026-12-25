"""Сверка числа строк: восстановленная копия против продакшна. С замером времени.

Обе базы только читаются (транзакция read only). Пароли берутся из переменных
окружения PGPASSWORD_COPY и PGPASSWORD_PROD и никуда не печатаются.

Продакшн можно не подключать: выполнить SQL из --print-sql в SQL Editor (или
через MCP только для чтения), сохранить ответ в файл и передать --prod-json.

  python -I compare_counts.py --print-sql --backup-time 2026-12-25T21:00:00+05:00
  python -I compare_counts.py --copy-host 127.0.0.1 --copy-port 55432 ^
      --copy-user postgres --copy-db restore_test ^
      --prod-json prod.json --backup-time 2026-12-25T21:00:00+05:00
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import time

PROD_REF = "gxqpululgxyvisccxilp"
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
PSQL = os.path.join(os.environ.get("TECHREG_PG_BIN") or os.path.join(
    ROOT, "tests", "status", "vendor", "postgresql-17.11-1", "pgsql", "bin"), "psql.exe")
# таблица -> столбец времени, по которому видно строки новее бэкапа
TABLES = {
    "public.tasks": "created_at",
    "public.work_periods": "created_at",
    "public.profiles": "created_at",
    "public.reminder_settings": "updated_at",
    "public.reminder_log": "updated_at",
    "auth.users": "created_at",
    "auth.identities": "created_at",
}


def count_sql(backup_time):
    rows = []
    for table, column in TABLES.items():
        newer = ("count(*) filter (where %s::timestamptz > '%s'::timestamptz)" % (column, backup_time)
                 if backup_time else "0")
        rows.append("select '%s' as table_name, count(*) as total, %s as newer from %s"
                    % (table, newer, table))
    return "\nunion all\n".join(rows)


def is_prod(host, user):
    return PROD_REF in (host or "") or PROD_REF in (user or "")


def query(psql, host, port, user, db, password_var, sql):
    # PG*-переменные убираются: PGHOSTADDR или PGSERVICE могли бы увести в другую базу
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
    env["PGPASSWORD"] = os.environ.get(password_var, "")
    env["PGCONNECT_TIMEOUT"] = "20"
    env["PGCLIENTENCODING"] = "UTF8"
    command = [psql, "-X", "-q", "-w", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1",
               "-h", host, "-p", str(port), "-U", user, "-d", db,
               "-c", "begin transaction read only; %s; commit;" % sql]
    done = subprocess.run(command, capture_output=True, env=env,
                          text=True, encoding="utf-8", errors="replace")
    if done.returncode:
        sys.exit("ОШИБКА psql (%s): %s" % (host, done.stderr.strip()))
    result = {}
    for line in done.stdout.splitlines():
        name, total, newer = line.split("|")
        result[name] = (int(total), int(newer))
    return result


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--print-sql", action="store_true")
    ap.add_argument("--backup-time", help="когда снят бэкап, ISO 8601 с часовым поясом")
    for side, port in (("copy", 5432), ("prod", 5432)):
        ap.add_argument("--%s-host" % side)
        ap.add_argument("--%s-port" % side, type=int, default=port)
        ap.add_argument("--%s-user" % side, default="postgres")
        ap.add_argument("--%s-db" % side, default="postgres")
    ap.add_argument("--prod-json", help="ответ на SQL из --print-sql (массив объектов)")
    ap.add_argument("--manifest", help="manifest.json из копии (пишет restore.py)")
    ap.add_argument("--psql", default=PSQL)
    ap.add_argument("--out", help="куда сохранить отчёт (Markdown)")
    args = ap.parse_args()

    in_backup = {}
    if args.manifest:
        with open(args.manifest, encoding="utf-8-sig") as f:
            manifest = json.load(f)
        in_backup = manifest["rows"]
        args.backup_time = args.backup_time or manifest["created_at"]

    if args.backup_time:
        if not re.match(r"^[0-9T:+\-. Z]+$", args.backup_time):
            sys.exit("--backup-time: нужен формат 2026-12-25T21:00:00+05:00")
        parsed = datetime.datetime.fromisoformat(args.backup_time.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            sys.exit("--backup-time: укажите часовой пояс, например +05:00")
    if args.print_sql:
        print(count_sql(args.backup_time) + ";")
        return
    if not args.copy_host or bool(args.prod_json) == bool(args.prod_host):
        ap.error("нужны --copy-host и ровно одно из --prod-json / --prod-host")
    if is_prod(args.copy_host, args.copy_user):
        sys.exit("ОТКАЗ: адрес «копии» указывает на продакшн.")
    if args.prod_host and not is_prod(args.prod_host, args.prod_user):
        sys.exit("ОТКАЗ: --prod-host не похож на продакшн (%s)." % PROD_REF)

    print("Копия:    %s:%s, база %s" % (args.copy_host, args.copy_port, args.copy_db))
    print("Продакшн: %s (только чтение)" % (args.prod_host or "файл " + args.prod_json))
    started = time.perf_counter()
    sql = count_sql(args.backup_time)
    copy = query(args.psql, args.copy_host, args.copy_port, args.copy_user,
                 args.copy_db, "PGPASSWORD_COPY", sql)
    if args.prod_json:
        with open(args.prod_json, encoding="utf-8-sig") as f:
            prod = {r["table_name"]: (int(r["total"]), int(r["newer"])) for r in json.load(f)}
    else:
        prod = query(args.psql, args.prod_host, args.prod_port, args.prod_user,
                     args.prod_db, "PGPASSWORD_PROD", sql)
    seconds = time.perf_counter() - started

    lines = ["| Таблица | Копия | Продакшн | Разница | Новее бэкапа | Вывод |",
             "|---|---:|---:|---:|---:|---|"]
    bad = 0
    for table in TABLES:
        if table not in prod or table not in copy:
            sys.exit("ОШИБКА: нет данных по таблице " + table)
        total, newer = prod[table]
        diff = total - copy[table][0]
        if table in in_backup and in_backup[table] != copy[table][0]:
            verdict, bad = "ПОТЕРЯ: в копии было %d" % in_backup[table], bad + 1
        elif diff == 0:
            verdict = "совпадает"
        elif args.backup_time and 0 < diff <= newer:
            verdict = "объяснимо: строки появились или изменены после бэкапа"
        else:
            verdict, bad = "НЕ ОБЪЯСНЕНО", bad + 1
        lines.append("| %s | %d | %d | %+d | %s | %s |" % (
            table, copy[table][0], total, diff,
            newer if args.backup_time else "—", verdict))
    report = "\n".join(lines) + "\n\nБэкап снят: %s. Сверка заняла %.1f с (%s).\n" % (
        args.backup_time or "не указано", seconds,
        datetime.datetime.now().astimezone().isoformat(timespec="seconds"))
    print("\n" + report)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(report)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
