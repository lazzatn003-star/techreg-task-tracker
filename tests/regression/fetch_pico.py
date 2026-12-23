"""Загружает Pico CSS той же версии, что подключает index.html, и сверяет
sha384 с атрибутом integrity из index.html. Нужен тестам интерфейса и e2e:
они подставляют эту копию вместо CDN, чтобы работать без интернета, а браузер
ещё раз проверяет integrity при загрузке.

Сеть: только cdnjs.cloudflare.com. Файл кладётся в tests/regression/vendor/
(не коммитится).

usage: python -I tests/regression/fetch_pico.py
"""
import base64
import hashlib
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
TARGET = os.path.join(HERE, "vendor", "pico.min.css")


def sha384(data):
    return "sha384-" + base64.b64encode(hashlib.sha384(data).digest()).decode()


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    with open(os.path.join(REPO, "index.html"), encoding="utf-8") as f:
        page = f.read()
    m = re.search(r'<link rel="stylesheet" href="(https://cdnjs\.cloudflare\.com/ajax/libs/picocss/[\d.]+/pico\.min\.css)"\s+'
                  r'integrity="(sha384-[A-Za-z0-9+/=]+)"', page)
    if not m:
        print("В index.html не найден тег Pico CSS с integrity")
        sys.exit(1)
    url, integrity = m.groups()
    if os.path.exists(TARGET):
        with open(TARGET, "rb") as f:
            if sha384(f.read()) == integrity:
                print("Уже загружен и совпадает:", integrity)
                return
    os.makedirs(os.path.dirname(TARGET), exist_ok=True)
    with urllib.request.urlopen(url, timeout=60) as r:
        data = r.read()
    if sha384(data) != integrity:
        print("ХЕШ НЕ СОВПАДАЕТ — файл не сохранён:", url)
        sys.exit(1)
    with open(TARGET, "wb") as f:
        f.write(data)
    print("Сохранено:", TARGET, integrity)


if __name__ == "__main__":
    main()
