"""Восстановление зашифрованной копии TechReg в НОВУЮ ПУСТУЮ базу. С замером времени.

  python -I scripts/restore/restore.py --file <копия.zip.gpg> \
      --host <адрес> --user <пользователь> [--port 5432] [--db postgres] \
      --target supabase|local --out <папка отчёта>

supabase — новый пустой проект Supabase; local — пустой PostgreSQL на этом
компьютере (окружение Supabase имитируется). Продакшн как цель запрещён.
Пароль базы и ключ шифрования спрашиваются с клавиатуры, не сохраняются
и не печатаются.
"""
import argparse
import getpass
import hashlib
import io
import json
import os
import re
import sys
import tempfile
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # с ключом -I папка скрипта сама не добавляется
import common  # noqa: E402
from compare_counts import is_prod  # noqa: E402

LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")
# Триггер стоит на auth.users, поэтому в копию схемы public он не попадает
TRIGGER_FILE = os.path.join(common.REPO, "supabase", "migrations",
                            "20261118100000_roles_admin.sql")
LOCAL_STUB = """
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname='supabase_auth_admin') then create role supabase_auth_admin nologin; end if;
end $$;
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
create function auth.uid() returns uuid language sql stable as
  $f$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $f$;
create function auth.jwt() returns jsonb language sql stable as
  $f$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;
grant execute on function auth.uid(), auth.jwt() to anon, authenticated, service_role;
"""
# Права по умолчанию нового проекта убираются, чтобы остались только права из копии
NO_DEFAULT_GRANTS = """
alter default privileges in schema public revoke all on tables from anon, authenticated, service_role;
alter default privileges in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges in schema public revoke all on functions from anon, authenticated, service_role;
"""


def step(times, name, started):
    times.append((name, time.perf_counter() - started))
    print("%-40s %.1f с" % (name, times[-1][1]))


def pg_restore(env, dump, *options):
    return common.run([os.path.join(common.PG_BIN, "pg_restore.exe")] + list(options) + [dump],
                      env=env, what="pg_restore").decode("utf-8", "replace")


def local_auth_tables(env, dump):
    """Пустые auth-таблицы с теми столбцами, что есть в копии (только для local)."""
    sql = pg_restore(env, dump, "-f", "-")
    found = re.findall(r"^COPY auth\.(\w+) \(([^)]*)\) FROM stdin;", sql, re.M)
    for table, columns in found:
        fields = ", ".join("%s uuid primary key" % c if c.strip() == "id" and table == "users"
                           else "%s text" % c for c in (x.strip() for x in columns.split(",")))
        common.psql(env, "create table auth.%s (%s)" % (table, fields))


def restore(config, password, passphrase, file, target, out):
    if is_prod(config["host"], config["user"]):
        raise common.BackupError("ОТКАЗ: это адрес продакшна.")
    if target == "local" and config["host"] not in LOCAL_HOSTS:
        raise common.BackupError("--target local допускает только адрес этого компьютера")
    env = common.pg_env(config, password)
    times = []

    if common.psql(env, "select to_regclass('public.tasks') is null") != "t" or (
            common.psql(env, "select to_regclass('auth.users') is not null") == "t"
            and common.psql(env, "select count(*) from auth.users") != "0"):
        raise common.BackupError("ОТКАЗ: база не пустая.")

    with tempfile.TemporaryDirectory() as folder:  # расшифрованное удаляется само
        started = time.perf_counter()
        gpg = common.find_gpg()
        plain = common.run(common.gpg_args(gpg) + ["--decrypt", file],
                           data=passphrase.encode("ascii") + b"\n", what="gpg расшифровка")
        archive = zipfile.ZipFile(io.BytesIO(plain))
        manifest = json.loads(archive.read("manifest.json"))
        paths = {}
        for name, expected in manifest["sha256"].items():
            data = archive.read(name)
            if hashlib.sha256(data).hexdigest() != expected:
                raise common.BackupError("Контрольная сумма не совпала: " + name)
            if not name.startswith("db/"):
                continue  # код и файлы проверены, открытым текстом на диск не пишутся
            paths[name] = os.path.join(folder, os.path.basename(name))
            with open(paths[name], "wb") as f:
                f.write(data)
        step(times, "Расшифровка и проверка сумм", started)

        started = time.perf_counter()
        connect = ["-d", config["database"], "--no-owner", "--exit-on-error",
                   "--single-transaction"]
        if target == "local":
            common.psql(env, LOCAL_STUB)
            local_auth_tables(env, paths["db/auth_users.dump"])
        pg_restore(env, paths["db/auth_users.dump"], "--data-only", *connect)
        common.psql(env, NO_DEFAULT_GRANTS)
        # схема public уже есть; права по умолчанию чужих ролей менять нельзя
        keep = [line for line in pg_restore(env, paths["db/public.dump"], "-l").splitlines()
                if " SCHEMA - public " not in line and "SCHEMA public " not in line
                and " DEFAULT ACL " not in line]
        listing = os.path.join(folder, "list.txt")
        with open(listing, "w", encoding="utf-8") as f:
            f.write("\n".join(keep) + "\n")
        if target == "local":
            common.psql(env, "grant usage on schema public to anon, authenticated, service_role")
        pg_restore(env, paths["db/public.dump"], "-L", listing, *connect)
        with open(TRIGGER_FILE, encoding="utf-8") as f:
            trigger = re.search(r"create trigger on_auth_user_created.*?;", f.read(), re.S).group(0)
        common.psql(env, trigger)
        step(times, "Восстановление в новую базу", started)

    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    with open(os.path.join(out, "restore-times.json"), "w", encoding="utf-8") as f:
        json.dump({"target": "%s@%s:%s/%s" % (config["user"], config["host"], config["port"],
                                              config["database"]),
                   "file": os.path.basename(file), "seconds": dict(times)},
                  f, ensure_ascii=False, indent=2)
    return manifest, times


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--file", required=True)
    ap.add_argument("--host", required=True)
    ap.add_argument("--port", type=int, default=5432)
    ap.add_argument("--user", required=True)
    ap.add_argument("--db", default="postgres")
    ap.add_argument("--target", choices=("supabase", "local"), required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    config = {"host": args.host, "port": args.port, "user": args.user, "database": args.db,
              "sslmode": "disable" if args.target == "local" else "require"}
    try:
        if is_prod(args.host, args.user):
            raise common.BackupError("ОТКАЗ: это адрес продакшна.")
        address = "%s@%s:%s/%s" % (args.user, args.host, args.port, args.db)
        print("ВОССТАНАВЛИВАЮ В:  ", address)
        print("Прочтите ещё раз:  ", address)
        if input("Введите адрес (host) ещё раз вручную: ").strip() != args.host:
            raise common.BackupError("Адрес не совпал, ничего не сделано.")
        password = os.environ.get("PGPASSWORD_COPY")
        if password is None:
            password = getpass.getpass("Пароль НОВОЙ базы (не виден): ")
        passphrase = os.environ.get("TECHREG_BACKUP_KEY")
        for attempt in range(3):
            if passphrase:
                break
            typed = getpass.getpass("Ключ шифрования копии (не виден): ")
            try:
                common.check_passphrase(typed)
                passphrase = typed
            except common.BackupError:
                print("Это не ключ: в нём есть русские буквы или пробелы, или он слишком короткий.")
                print("Скопируйте из Bitwarden поле пароля записи «TechReg — ключ копий» и вставьте ещё раз.")
        if not passphrase:
            raise common.BackupError("Ключ не введён, ничего не сделано.")
        manifest, times = restore(config, password, passphrase, args.file, args.target, args.out)
    except common.BackupError as error:
        print("\nНЕ ВОССТАНОВЛЕНО:", error)
        sys.exit(1)
    print("\nВОССТАНОВЛЕНО из копии от", manifest["created_at"])
    print("Всего: %.1f с" % sum(t for _, t in times))


if __name__ == "__main__":
    main()
