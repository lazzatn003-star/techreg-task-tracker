"""HARD №18 — загрузка PGlite 0.5.13 для локальных тестов.

Скачивает файлы пакета @electric-sql/pglite@0.5.13 с cdn.jsdelivr.net
в docs/hard18/vendor/pglite-0.5.13/dist/ и проверяет SHA-256 каждого
файла по значениям, опубликованным jsDelivr для этой версии пакета.
При несовпадении хеша файл удаляется, скрипт завершается с ошибкой.

Сетевые обращения: только https://cdn.jsdelivr.net (16 файлов, ~16 МБ).
Файлы dist/fs/*.js не нужны: их PGlite загружает только для файловых
систем Node.js и OPFS, а тесты используют базу в памяти.
Папка vendor/ не коммитится (.gitignore).

usage: python -I docs/hard18/fetch_pglite.py
"""
import base64
import hashlib
import os
import sys
import urllib.request

VERSION = "0.5.13"
BASE = "https://cdn.jsdelivr.net/npm/@electric-sql/pglite@%s/dist/" % VERSION
HERE = os.path.dirname(os.path.abspath(__file__))
DEST = os.path.join(HERE, "vendor", "pglite-" + VERSION, "dist")

# SHA-256 (base64) из https://data.jsdelivr.com/v1/packages/npm/@electric-sql/pglite@0.5.13?structure=flat
FILES = {
    "index.js": "WoG6MiZOilLXaHHze0eSNlhs+a6QymOiLDYjCA5N55c=",
    "chunk-5NF74D6L.js": "xMhuxRBlWVf9UiNDlc6VukeBV8bTrVCeCVeyk9dlU3s=",
    "chunk-23XIDXWY.js": "8IAlZgxzOFb1FC7B1hkjOUfckqEwT4SO80yl4dWpYBw=",
    "chunk-56IY7CVO.js": "Lb3RywmxCrDTGBlQKIdufuykfChcD6318aJYCEJdmKE=",
    "chunk-74YLKDNW.js": "6UYQENKdiMX7yilFGOQa9z1Pvght7ohRO0J8zYSGYLY=",
    "chunk-CMCHM6ZK.js": "ps6lG7z8758NaOjYGTEQEJhFv43fAPZtJ8TXwF5U38g=",
    "chunk-F4GETNPB.js": "WrEf2f10sllIT0KnhVzZVppf5u4c88AyI4rEOllRHZc=",
    "chunk-IVSF7R5H.js": "n8LMJLpiCJ38shIADzHJIQ3NgWKWfMAOuExucYiot3c=",
    "chunk-NNS5RQRF.js": "4EwU2nHCSNXn4C9F32ZbjisTZSbuC+9BknS7KzRaEBc=",
    "chunk-QY3QWFKW.js": "v/bTFE3W6iaJsA2dDuoeoiZ7nMFFBfuRB7YZTBgyveo=",
    "initdb.js": "RRCUawTw8JuV6+HyG08ZXFblDutRMoXKUZZO7PQavvU=",
    "initdb.wasm": "BzDJHunWvxwGDGGMfByhrcuxQZGCjveUpNd6hfZtll8=",
    "pglite.data": "LkbuB5tKki91FPLW0XCZu8sqwmt9tJODdNZjyqB7Q14=",
    "pglite.js": "hewf8AIVNFJSJvUFFsDKa5Re9FtWvZ//tXhOL7Oi3JY=",
    "pglite.wasm": "kNezhZ7o6eniIsY/HUwpB2BrJ6KUU8UI7puue0ilRMI=",
    "templating.js": "mVCMyuXJhI1Fsi1xSnVknF+BIYQM+AAP2hAADj6q12c=",
}


def sha256_b64(data):
    return base64.b64encode(hashlib.sha256(data).digest()).decode("ascii")


def main():
    os.makedirs(DEST, exist_ok=True)
    for name, expected in FILES.items():
        path = os.path.join(DEST, name)
        if os.path.exists(path):
            with open(path, "rb") as f:
                if sha256_b64(f.read()) == expected:
                    print("ok (уже есть) ", name)
                    continue
        with urllib.request.urlopen(BASE + name, timeout=120) as resp:
            data = resp.read()
        actual = sha256_b64(data)
        if actual != expected:
            print("ОШИБКА ХЕША", name, "ожидался", expected, "получен", actual)
            sys.exit(1)
        with open(path, "wb") as f:
            f.write(data)
        print("загружен     ", name, len(data), "байт")
    print("PGlite", VERSION, "готов:", DEST)


if __name__ == "__main__":
    main()
