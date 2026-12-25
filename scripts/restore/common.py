"""Общее для восстановления копии: вызовы psql, gpg и пути."""
import os
import re
import shutil
import subprocess

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PG_BIN = os.environ.get("TECHREG_PG_BIN") or os.path.join(
    REPO, "tests", "status", "vendor", "postgresql-17.11-1", "pgsql", "bin")
CONFIG = os.path.join(os.path.expanduser("~"), ".techreg-backup.json")

class BackupError(Exception):
    pass


def find_gpg():
    for path in (r"C:\Program Files\Git\usr\bin\gpg.exe", shutil.which("gpg")):
        if path and os.path.exists(path):
            return path
    raise BackupError("Не найден gpg (ставится вместе с Git)")


def run(args, data=None, env=None, what=""):
    done = subprocess.run(args, input=data, env=env, capture_output=True)
    if done.returncode != 0:
        message = done.stderr.decode("utf-8", "replace").strip()
        raise BackupError("%s: ошибка (код %d)\n%s" % (what or args[0], done.returncode, message))
    return done.stdout


def pg_env(config, password):
    env = dict(os.environ)
    env.update(PGHOST=config["host"], PGPORT=str(config["port"]), PGUSER=config["user"],
               PGDATABASE=config["database"], PGPASSWORD=password,
               PGSSLMODE=config.get("sslmode", "require"), PGCLIENTENCODING="UTF8")
    return env


def psql(env, sql, variables=()):
    args = [os.path.join(PG_BIN, "psql.exe"), "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"]
    for name, value in variables:
        args += ["-v", "%s=%s" % (name, value)]
    return run(args, data=sql.encode("utf-8"), env=env, what="psql").decode("utf-8").strip()


def gpg_args(gpg):
    # --no-symkey-cache: иначе gpg запомнит ключ и проверка расшифровки пройдёт «сама»
    return [gpg, "--batch", "--yes", "--quiet", "--pinentry-mode", "loopback",
            "--no-symkey-cache", "--passphrase-fd", "0"]


def check_passphrase(passphrase):
    if len(passphrase) < 16 or not re.fullmatch(r"[!-~]+", passphrase):
        raise BackupError("Ключ шифрования: не короче 16 знаков, латиница, цифры и знаки без пробелов")
