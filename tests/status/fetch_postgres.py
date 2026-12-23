"""Загрузка PostgreSQL 17 (официальные сборки EnterpriseDB) для тестов статусов.

Скачивает один архив с https://get.enterprisedb.com в tests/status/vendor/
и распаковывает только папки bin, lib и share. В систему ничего не
устанавливается. SHA-256 архива зафиксирован после первой загрузки
28.11.2026 и проверяется при каждой следующей. Папка vendor/ не коммитится.

usage: python -I tests/status/fetch_postgres.py
"""
import hashlib
import os
import sys
import urllib.request
import zipfile

VERSION = "17.11-1"
NAME = "postgresql-%s-windows-x64-binaries.zip" % VERSION
URL = "https://get.enterprisedb.com/postgresql/" + NAME
SIZE = 340719294
SHA256 = "6eabdf00d2893713b75db4336a23c3fdf505f056e217ec6e2e95d901750cfea3"

HERE = os.path.dirname(os.path.abspath(__file__))
VENDOR = os.path.join(HERE, "vendor")
DOWNLOAD = os.path.join(VENDOR, "download")
ARCHIVE = os.path.join(DOWNLOAD, NAME)
TARGET = os.path.join(VENDOR, "postgresql-" + VERSION)
KEEP = ("pgsql/bin/", "pgsql/lib/", "pgsql/share/")


def file_hash(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    psql = os.path.join(TARGET, "pgsql", "bin", "psql.exe")
    if os.path.exists(psql):
        print("уже распаковано:", TARGET)
        return
    os.makedirs(DOWNLOAD, exist_ok=True)
    if not (os.path.exists(ARCHIVE) and os.path.getsize(ARCHIVE) == SIZE):
        print("загружаю", URL)
        urllib.request.urlretrieve(URL, ARCHIVE)
    size, actual = os.path.getsize(ARCHIVE), file_hash(ARCHIVE)
    print("размер:", size, "байт; SHA-256:", actual)
    if size != SIZE or (SHA256 and actual != SHA256):
        os.remove(ARCHIVE)
        sys.exit("ОШИБКА: размер или SHA-256 не совпали, архив удалён")
    root = os.path.realpath(TARGET)
    with zipfile.ZipFile(ARCHIVE) as z:
        for info in z.infolist():
            if not info.filename.startswith(KEEP):
                continue
            path = os.path.realpath(os.path.join(root, info.filename))
            if not path.startswith(root + os.sep):
                sys.exit("ОШИБКА: путь вне папки назначения: " + info.filename)
            z.extract(info, root)
    print("готово:", TARGET)


if __name__ == "__main__":
    main()
