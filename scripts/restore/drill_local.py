"""Пробное восстановление настоящей копии в новую пустую базу на этом компьютере.

    python -I scripts/restore/drill_local.py          скачать, восстановить, показать запись
    python -I scripts/restore/drill_local.py --sql       напечатать SQL подсчёта строк для продакшна
    python -I scripts/restore/drill_local.py --compare prod.json   сверить копию с ответом продакшна
    python -I scripts/restore/drill_local.py --cleanup   остановить базу и удалить открытые данные

Запускает владелец: ключ шифрования вводится с клавиатуры и никуда не пишется.
Продакшн здесь не подключается вообще.
"""
import argparse
import datetime
import glob
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common  # noqa: E402

DRILL = os.path.join(tempfile.gettempdir(), "techreg-restore-drill")
STATE = os.path.join(DRILL, "state.json")
REPORT = os.path.join(common.REPO, "tmp", "drill-report")
RECORD = ("select title, priority, status, coalesce(deadline::text,'—') as deadline, "
          "to_char(created_at, 'DD.MM.YYYY HH24:MI') as created from public.tasks "
          "order by created_at desc limit 1")


def tool(name):
    return os.path.join(common.PG_BIN, name + ".exe")


def quiet(*command):
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def download(second_dir, downloads):
    """Владелец скачивает копию из веб-Диска; время — от Enter до готового файла."""
    files = sorted(glob.glob(os.path.join(second_dir, "techreg-backup-*.zip.gpg")))
    if not files:
        sys.exit("Нет копий в " + second_dir)
    name, size = os.path.basename(files[-1]), os.path.getsize(files[-1])
    pattern = os.path.join(downloads, name.replace(".zip.gpg", "") + "*.gpg")
    old = set(glob.glob(pattern))
    print("\nШАГ 1. Скачать копию из Google Диска (не из папки H:).")
    print("Откройте в браузере drive.google.com → TechReg-backups. Нужен файл:")
    print("   ", name, "(%.0f МБ)" % (size / 1e6))
    input("Нажмите здесь Enter и СРАЗУ нажмите «Скачать» в браузере: ")
    started = time.perf_counter()
    print("Жду файл в", downloads, "...")
    while time.perf_counter() - started < 1800:
        for path in set(glob.glob(pattern)) - old:
            if os.path.getsize(path) == size:
                seconds = time.perf_counter() - started
                print("Скачано за %.0f с" % seconds)
                return path, seconds
        time.sleep(1)
    sys.exit("Файл не появился за 30 минут.")


def compare(prod_json):
    """Сверка восстановленной копии; порт, пароль и время копии берутся из папки проверки."""
    manifest = os.path.join(DRILL, "manifest.json")
    if not os.path.exists(manifest):
        sys.exit("Сначала восстановите копию: drill_local.py")
    script = [sys.executable, "-I", os.path.join(HERE, "compare_counts.py")]
    if prod_json is None:
        with open(manifest, encoding="utf-8") as f:
            created = json.load(f)["created_at"]
        return subprocess.run(script + ["--print-sql", "--backup-time", created]).returncode
    with open(STATE, encoding="utf-8") as f:
        state = json.load(f)
    os.makedirs(REPORT, exist_ok=True)
    env = dict(os.environ, PGPASSWORD_COPY=state["password"])
    return subprocess.run(script + ["--copy-host", "127.0.0.1", "--copy-port", str(state["port"]),
                                    "--prod-json", prod_json, "--manifest", manifest,
                                    "--out", os.path.join(REPORT, "counts.md")], env=env).returncode


def cleanup():
    if not os.path.exists(DRILL):
        print("Убирать нечего.")
        return
    data = os.path.join(DRILL, "data")
    if os.path.exists(data):
        subprocess.run([tool("pg_ctl"), "-D", data, "-m", "fast", "-w", "stop"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if os.path.exists(STATE):
        with open(STATE, encoding="utf-8") as f:
            downloaded = json.load(f).get("file")
        if downloaded and os.path.exists(downloaded):
            os.remove(downloaded)
            print("Удалён скачанный файл:", downloaded)
    shutil.rmtree(DRILL)
    print("Временная база и открытые данные удалены.")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cleanup", action="store_true")
    ap.add_argument("--sql", action="store_true", help="SQL подсчёта строк для продакшна")
    ap.add_argument("--compare", metavar="PROD.JSON", help="сверить копию с ответом продакшна")
    ap.add_argument("--file", help="готовый файл копии (без шага скачивания)")
    ap.add_argument("--download-seconds", type=float,
                    help="время скачивания, если --file уже скачан из Google Диска")
    args = ap.parse_args()
    if args.cleanup:
        return cleanup()
    if args.sql or args.compare:
        sys.exit(compare(args.compare))
    if os.path.exists(DRILL):
        sys.exit("Прошлая проверка не убрана. Сначала: drill_local.py --cleanup")

    if args.file:
        file, seconds = args.file, args.download_seconds
    else:
        with open(common.CONFIG, encoding="utf-8") as f:
            second = json.load(f)["second_dir"]
        file, seconds = download(second, os.path.join(os.path.expanduser("~"), "Downloads"))

    data = os.path.join(DRILL, "data")
    os.makedirs(DRILL)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    password = secrets.token_urlsafe(24)
    state = {"port": port, "password": password, "download_seconds": seconds,
             "file": None if args.file and seconds is None else file, "name": os.path.basename(file)}
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump(state, f)

    print("\nШАГ 2. Создаю новую пустую базу на этом компьютере...")
    pwfile = os.path.join(DRILL, "pw")
    with open(pwfile, "w", encoding="ascii") as f:
        f.write(password)
    quiet(tool("initdb"), "-D", data, "-U", "postgres", "-A", "scram-sha-256",
          "--pwfile", pwfile, "-E", "UTF8", "--locale=C")
    os.remove(pwfile)
    quiet(tool("pg_ctl"), "-D", data, "-l", os.path.join(DRILL, "log.txt"), "-w", "-o",
          "-p %d -c listen_addresses=127.0.0.1" % port, "start")

    print("\nШАГ 3. Восстановление. Адрес: 127.0.0.1 (это НЕ продакшн).")
    env = dict(os.environ, PGPASSWORD_COPY=password)
    done = subprocess.run([sys.executable, "-I", os.path.join(HERE, "restore.py"),
                           "--file", file, "--host", "127.0.0.1", "--port", str(port),
                           "--user", "postgres", "--target", "local", "--out", DRILL], env=env)
    if done.returncode:
        cleanup() if args.file and seconds is None else print("Убрать: drill_local.py --cleanup")
        sys.exit(1)

    config = {"host": "127.0.0.1", "port": port, "user": "postgres", "database": "postgres",
              "sslmode": "disable"}
    pg = common.pg_env(config, password)
    print("\nШАГ 4. Настоящая запись из восстановленной копии (127.0.0.1:%d):" % port)
    # SQL через stdin: в аргументе Windows исказила бы нелатинские знаки
    record = common.run([tool("psql"), "-X", "-x"], data=RECORD.encode("utf-8"), env=pg,
                        what="psql").decode("utf-8")
    print(record)

    # в проект попадают только числа и время, без списка файлов из manifest
    with open(os.path.join(DRILL, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    with open(os.path.join(DRILL, "restore-times.json"), encoding="utf-8") as f:
        times = json.load(f)["seconds"]
    if seconds is not None:
        times = dict({"Скачивание из Google Диска": seconds}, **times)
    os.makedirs(REPORT, exist_ok=True)
    with open(os.path.join(REPORT, "drill.json"), "w", encoding="utf-8") as f:
        json.dump({"file": state["name"], "created_at": manifest["created_at"],
                   "rows": manifest["rows"], "seconds": times,
                   "target": "127.0.0.1:%d" % port,
                   "finished": datetime.datetime.now().astimezone().isoformat(timespec="seconds")},
                  f, ensure_ascii=False, indent=2)
    print("Готово. Сделайте снимок этого окна и напишите Claude «готово».")
    print("Базу пока не убирайте: сначала сверка (--sql, затем --compare prod.json).")


if __name__ == "__main__":
    main()
