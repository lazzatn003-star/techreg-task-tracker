"""Проверка хука guard_worktree.py на временных репозиториях.

Репозитории создаются в новой временной папке (или в папке из первого
аргумента). Хук запускается так же, как его запускает Claude Code: отдельным
процессом, с JSON в stdin. Сами команды удаления НЕ выполняются.

usage: python -I test_guard_worktree.py [папка]
"""
import json
import os
import subprocess
import sys
import tempfile

HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..",
                    ".claude", "hooks", "guard_worktree.py")


def git(where, *args):
    subprocess.run(["git", "-C", where, "-c", "user.name=test",
                    "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
                    *args], check=True, capture_output=True)


def write(path, text):
    with open(path, "a", encoding="utf-8") as f:
        f.write(text)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    base = tempfile.mkdtemp(prefix="guard-", dir=sys.argv[1] if len(sys.argv) > 1 else None)
    remote = os.path.join(base, "remote.git")
    main_copy = os.path.join(base, "main")
    subprocess.run(["git", "init", "--bare", "-b", "main", remote], check=True, capture_output=True)
    subprocess.run(["git", "init", "-b", "main", main_copy], check=True, capture_output=True)
    os.makedirs(os.path.join(main_copy, "sub"))
    write(os.path.join(main_copy, "sub", "file.txt"), "one\n")
    git(main_copy, "add", "sub/file.txt")
    git(main_copy, "commit", "-m", "first")
    git(main_copy, "remote", "add", "origin", remote)
    git(main_copy, "push", "-u", "origin", "main")

    trees = os.path.join(base, "trees")
    wt = {}
    for name in ("clean", "dirty", "untracked", "unpushed"):
        wt[name] = os.path.join(trees, name)
        git(main_copy, "worktree", "add", "-b", name, wt[name])
        git(wt[name], "push", "-u", "origin", name)
    write(os.path.join(wt["dirty"], "sub", "file.txt"), "changed\n")
    write(os.path.join(wt["untracked"], "new.txt"), "new\n")
    write(os.path.join(wt["unpushed"], "sub", "file.txt"), "local only\n")
    git(wt["unpushed"], "commit", "-am", "not pushed")

    slash = {k: v.replace("\\", "/") for k, v in wt.items()}
    cases = [
        # (описание, инструмент, ввод, папка запуска, ожидается запрет)
        ("чистая запушенная копия: git worktree remove", "Bash",
         "git worktree remove '%s'" % slash["clean"], main_copy, False),
        ("чистая запушенная копия: rm -rf", "Bash", "rm -rf '%s'" % slash["clean"], base, False),
        ("незапушенный коммит: git worktree remove", "Bash",
         "git worktree remove '%s'" % slash["unpushed"], main_copy, True),
        ("незапушенный коммит: rm -rf", "Bash", "rm -rf '%s'" % slash["unpushed"], base, True),
        ("незакоммиченное изменение: --force", "Bash",
         "git worktree remove --force '%s'" % slash["dirty"], main_copy, True),
        ("новый файл: PowerShell Remove-Item", "PowerShell",
         'Remove-Item -Recurse -Force "%s"' % wt["untracked"], base, True),
        ("cmd /c rmdir /s /q", "Bash",
         'cmd /c "rmdir /s /q %s"' % wt["dirty"], base, True),
        ("сначала cd, потом rm -rf .", "Bash",
         "cd '%s' && rm -rf ." % slash["dirty"], base, True),
        ("удаление папки, где лежат копии", "Bash", "rm -rf trees", base, True),
        ("rm -rf * внутри копии", "Bash", "rm -rf *", wt["untracked"], True),
        ("удаление .git основной копии", "Bash", "rm -rf main/.git", base, True),
        ("путь в переменной", "PowerShell", "Remove-Item -Recurse $dir", base, True),
        ("ExitWorktree remove, есть незапушенное", "ExitWorktree", "remove", wt["unpushed"], True),
        ("ExitWorktree remove, всё запушено", "ExitWorktree", "remove", wt["clean"], False),
        ("ExitWorktree keep", "ExitWorktree", "keep", wt["unpushed"], False),
        ("обычная команда", "Bash", "git status && ls", wt["dirty"], False),
        ("удаление одного файла в копии", "Bash", "rm sub/file.txt", wt["dirty"], False),
        ("удаление подпапки в копии", "Bash", "rm -rf sub", wt["clean"], False),
    ]

    failed, shown = 0, None
    print("временная папка:", base)
    for title, tool, value, cwd, expect in cases:
        key = "action" if tool == "ExitWorktree" else "command"
        payload = {"hook_event_name": "PreToolUse", "tool_name": tool,
                   "tool_input": {key: value}, "cwd": cwd}
        done = subprocess.run([sys.executable, "-I", HOOK], capture_output=True,
                              input=json.dumps(payload).encode("utf-8"))
        blocked = done.returncode == 2
        ok = done.returncode in (0, 2) and blocked == expect
        failed += not ok
        print("%s  %-45s %s" % ("PASS" if ok else "FAIL", title,
                                "остановлено" if blocked else "разрешено"))
        if title.startswith("незапушенный коммит: git"):
            shown = (value, done.stderr.decode("utf-8", "replace"))

    print("\nПример отказа:\n$ %s\n%s" % shown)
    # после пуша та же копия удаляется свободно
    git(wt["unpushed"], "push")
    payload = {"tool_name": "Bash", "cwd": main_copy,
               "tool_input": {"command": "git worktree remove '%s'" % slash["unpushed"]}}
    done = subprocess.run([sys.executable, "-I", HOOK], capture_output=True,
                          input=json.dumps(payload).encode("utf-8"))
    ok = done.returncode == 0
    failed += not ok
    print("%s  после git push та же команда разрешена" % ("PASS" if ok else "FAIL"))
    total = len(cases) + 1
    print("\nИтог: PASS %d из %d" % (total - failed, total))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
