"""PreToolUse-хук Claude Code: не даёт удалить рабочую копию с несохранённой работой.

«Несохранённая» — есть незакоммиченные или новые файлы, либо коммиты, которых
нет ни в одном удалённом репозитории, либо (для основной копии) stash.

Claude Code передаёт вызов инструмента в stdin (JSON). Код выхода 2 — вызов
запрещён, текст из stderr получает Claude. Код 0 — решение не меняется.

Что разбирается: rm, rmdir, rd, del, erase, Remove-Item (ri), find -delete,
git worktree remove, инструмент ExitWorktree (action=remove), а также эти же
команды внутри bash -c / cmd /c / powershell -Command.
Чего хук НЕ видит: удаление из программы (shutil.rmtree, fs.rmSync), из
скрипта в файле, из проводника или из терминала вне Claude Code.
"""
import glob
import json
import os
import re
import subprocess
import sys
import tempfile

DELETE = {"rm", "rmdir", "rd", "del", "erase", "remove-item", "ri"}
CD = {"cd", "set-location", "sl", "chdir", "pushd", "push-location"}
SHELLS = {"bash", "sh", "cmd", "powershell", "pwsh"}
VALUE_PARAMS = {"-erroraction", "-ea", "-filter", "-include", "-exclude"}
MAX_DEPTH = 4


def segments(command):
    """Делит строку на простые команды; кавычки учитываются, \\ остаётся как есть."""
    parts, words, word, quote = [], [], None, None
    for ch in command:
        if quote:
            if ch == quote:
                quote = None
            else:
                word += ch
        elif ch in "\"'":
            quote, word = ch, word or ""
        elif ch in ";&|\n\r(){}":
            if word is not None:
                words.append(word)
            word = None
            if words:
                parts.append(words)
            words = []
        elif ch in " \t":
            if word is not None:
                words.append(word)
            word = None
        else:
            word = (word or "") + ch
    if word is not None:
        words.append(word)
    if words:
        parts.append(words)
    return parts


def to_path(raw, cwd):
    if raw == "~" or raw.startswith(("~/", "~\\")):
        raw = os.path.expanduser(raw)
    msys = re.match(r"^/([a-zA-Z])(/.*)?$", raw)
    if os.name == "nt" and msys:
        raw = msys.group(1) + ":" + (msys.group(2) or "/")
    elif os.name == "nt" and (raw == "/tmp" or raw.startswith("/tmp/")):
        raw = tempfile.gettempdir() + raw[4:]
    return os.path.normpath(os.path.join(cwd, raw))


def git(copy, *args):
    done = subprocess.run(["git", "-C", copy, *args], capture_output=True,
                          text=True, encoding="utf-8", errors="replace", timeout=30)
    return done.returncode, done.stdout.strip()


def problems(copy):
    """Список причин, почему копию нельзя удалять. Пустой список — можно."""
    found = []
    code, status = git(copy, "status", "--porcelain", "--untracked-files=all")
    if code != 0:
        return ["git не смог прочитать состояние копии"]
    if status:
        found.append("незакоммиченных и новых файлов: %d" % len(status.splitlines()))
    main = os.path.isdir(os.path.join(copy, ".git"))
    revs = ["HEAD", "--branches"] if main else ["HEAD"]
    if git(copy, "rev-parse", "-q", "--verify", "HEAD")[0] == 0:
        code, log = git(copy, "log", "--oneline", *revs, "--not", "--remotes")
        if code != 0:
            found.append("не удалось проверить, запушены ли коммиты")
        elif log:
            found.append("незапушенных коммитов: %d" % len(log.splitlines()))
    if main and git(copy, "stash", "list")[1]:
        found.append("есть stash")
    return found


def copies_under(target):
    """Рабочие копии, которые пропадут при удалении target."""
    if os.path.basename(target).lower() == ".git":
        target = os.path.dirname(target)
    if not os.path.isdir(target):
        return []
    result, base = [], target.rstrip("\\/").count(os.sep)
    for root, dirs, files in os.walk(target):
        if ".git" in dirs or ".git" in files:
            result.append(root)
        if root.count(os.sep) - base >= MAX_DEPTH:
            dirs[:] = []
        dirs[:] = [d for d in dirs if d not in (".git", "node_modules")]
    return result


def expand(raw, cwd):
    """Все пути, которые команда собирается удалить по аргументу raw."""
    path = to_path(raw, cwd)
    if not any(c in raw for c in "*?["):
        return [path]
    paths = glob.glob(path) + glob.glob(os.path.join(os.path.dirname(path), ".*"))
    # «rm -rf *» внутри копии уничтожает её файлы, хотя .git остаётся
    if os.path.basename(path) == "*":
        paths.append(os.path.dirname(path))
    return paths


def targets(words, cwd, depth=0):
    """(пути на удаление, аргументы, которые нельзя разобрать) для одной команды."""
    name = os.path.basename(words[0]).lower()
    name = name[:-4] if name.endswith(".exe") else name
    args, paths, unknown = words[1:], [], []

    if name in SHELLS and depth < 3:
        for i, arg in enumerate(args):
            if arg.lower() in ("-c", "/c", "-command", "-lc"):
                for inner in segments(" ".join(args[i + 1:])):
                    p, u = targets(inner, cwd, depth + 1)
                    paths += p
                    unknown += u
        return paths, unknown

    if name == "git":
        where = cwd
        while len(args) > 1 and args[0] == "-C":
            where, args = to_path(args[1], where), args[2:]
        if args[:2] != ["worktree", "remove"]:
            return [], []
        raw = [a for a in args[2:] if not a.startswith("-")]
        cwd = where
    elif name == "find" and ("-delete" in args or "rm" in args):
        raw = []
        for a in args:
            if a.startswith("-"):
                break
            raw.append(a)
        raw = raw or ["."]
    elif name in DELETE:
        raw, skip = [], False
        for a in args:
            if skip:
                skip = False
            elif a.lower() in VALUE_PARAMS:
                skip = True
            elif a.startswith("-") or a.startswith(("2>", ">")):
                continue
            elif name != "rm" and re.match(r"^/[a-zA-Z]$", a):
                continue  # ключи cmd: /s /q
            else:
                raw += [x for x in a.split(",") if x]
        if not raw:
            return [], ["%s без пути (путь приходит по конвейеру)" % words[0]]
    else:
        return [], []

    for item in raw:
        if "$" in item or "`" in item or re.search(r"%\w+%", item):
            unknown.append(item)
        else:
            paths += expand(item, cwd)
    return paths, unknown


def check(payload):
    """Текст отказа или None."""
    tool = payload.get("tool_name", "")
    data = payload.get("tool_input") or {}
    cwd = payload.get("cwd") or os.getcwd()
    paths, unknown = [], []

    if tool == "ExitWorktree":
        if data.get("action") != "remove":
            return None
        paths = [cwd]
    elif tool in ("Bash", "PowerShell"):
        for words in segments(data.get("command") or ""):
            if os.path.basename(words[0]).lower() in CD and len(words) > 1:
                rest = [w for w in words[1:] if not w.startswith("-") and w.lower() != "/d"]
                if rest:
                    cwd = to_path(rest[-1], cwd)
                continue
            found, bad = targets(words, cwd)
            paths += found
            unknown += bad
    else:
        return None

    lines, seen = [], set()
    for path in paths:
        for copy in copies_under(path):
            key = os.path.normcase(os.path.realpath(copy))
            if key in seen:
                continue
            seen.add(key)
            why = problems(copy)
            if why:
                lines.append("  %s — %s" % (copy, "; ".join(why)))
    if lines:
        return ("ХУК ОСТАНОВИЛ УДАЛЕНИЕ. В рабочей копии есть несохранённая работа:\n"
                + "\n".join(lines)
                + "\nСначала закоммитьте и запушьте (или спросите владельца).")
    if unknown:
        return ("ХУК ОСТАНОВИЛ УДАЛЕНИЕ. Нельзя понять, что удаляется: %s.\n"
                "Напишите путь явно, без переменных и конвейера." % ", ".join(unknown))
    return None


def main():
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        reason = check(json.loads(sys.stdin.buffer.read().decode("utf-8-sig")))
    except Exception as error:  # сломанный хук не должен молча пропускать удаление
        reason = "ХУК ОСТАНОВИЛ КОМАНДУ: ошибка самой проверки (%s)." % error
    if reason:
        print(reason, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
