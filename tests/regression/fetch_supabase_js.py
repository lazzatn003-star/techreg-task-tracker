"""Загружает supabase-js той же версии, что подключает index.html, и сверяет
sha384 с атрибутом integrity из index.html. Нужен регрессионному тесту, чтобы
работал настоящий SDK, а не его подделка.

Сеть: только cdn.jsdelivr.net. Файл кладётся в tests/regression/vendor/
(не коммитится).

usage: python -I tests/regression/fetch_supabase_js.py
"""
import base64
import hashlib
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
TARGET = os.path.join(HERE, "vendor", "supabase.js")


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    with open(os.path.join(REPO, "index.html"), encoding="utf-8") as f:
        page = f.read()
    m = re.search(r'<script src="(https://cdn\.jsdelivr\.net/npm/@supabase/supabase-js@[\d.]+/dist/umd/supabase\.js)"\s+'
                  r'integrity="(sha384-[A-Za-z0-9+/=]+)"', page)
    if not m:
        print("В index.html не найден тег supabase-js с integrity")
        sys.exit(1)
    url, integrity = m.groups()
    if os.path.exists(TARGET) and check(TARGET, integrity):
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


def sha384(data):
    return "sha384-" + base64.b64encode(hashlib.sha384(data).digest()).decode()


def check(path, integrity):
    with open(path, "rb") as f:
        return sha384(f.read()) == integrity


if __name__ == "__main__":
    main()
