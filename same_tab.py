"""Switch a local Codex TUI to /new after a verified Pirten limit error."""

import ctypes as ct
import json
import re
import sys
import time
from ctypes import wintypes as w
from pathlib import Path

kernel = ct.WinDLL("kernel32", use_last_error=True)
kernel.CreateFileW.restype = w.HANDLE
rm = ct.WinDLL("rstrtmgr")
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}")
UNAVAILABLE = 10
BUSY = 11
INCOMPLETE = 12


class UniqueProcess(ct.Structure):
    _fields_ = [("pid", w.DWORD), ("created", w.FILETIME)]


class ProcessInfo(ct.Structure):
    _fields_ = [
        ("process", UniqueProcess), ("app", w.WCHAR * 256), ("service", w.WCHAR * 64),
        ("kind", w.DWORD), ("status", w.DWORD), ("session", w.DWORD), ("restart", w.BOOL)
    ]


def codex_owner(file):
    """Ask Restart Manager which Codex holds this file. Never select by window title."""
    handle = w.DWORD()
    key = ct.create_unicode_buffer(33)
    if not file.is_file() or rm.RmStartSession(ct.byref(handle), 0, key):
        return None
    try:
        paths = (w.LPCWSTR * 1)(str(file))
        if rm.RmRegisterResources(handle, 1, paths, 0, None, 0, None):
            return None
        count = w.UINT(16)
        entries = (ProcessInfo * count.value)()
        if rm.RmGetList(handle, ct.byref(w.UINT()), ct.byref(count), entries, ct.byref(w.DWORD())):
            return None
        owners = [e.process.pid for e in entries[:count.value] if e.app.lower() == "codex.exe"]
        return owners[0] if len(owners) == 1 else None
    finally:
        rm.RmEndSession(handle)


class Coord(ct.Structure):
    _fields_ = [("x", w.SHORT), ("y", w.SHORT)]


class ScreenInfo(ct.Structure):
    _fields_ = [
        ("size", Coord), ("cursor", Coord), ("attr", w.WORD),
        ("window", w.SHORT * 4), ("maximum", Coord)
    ]


class Key(ct.Structure):
    _fields_ = [
        ("type", w.WORD), ("pressed", w.BOOL), ("repeat", w.WORD),
        ("code", w.WORD), ("scan", w.WORD), ("char", w.WCHAR), ("mods", w.DWORD)
    ]


def attached(pid):
    ids = (w.DWORD * 64)()
    count = kernel.GetConsoleProcessList(ids, len(ids))
    return 0 < count <= len(ids) and pid in ids[:count]


def screen():
    handle = w.HANDLE(kernel.CreateFileW("CONOUT$", 0x80000000, 3, None, 3, 0, None))
    try:
        info = ScreenInfo()
        if not kernel.GetConsoleScreenBufferInfo(handle, ct.byref(info)):
            raise ct.WinError(ct.get_last_error())
        width = info.size.x
        buf = ct.create_unicode_buffer(width + 2)
        n = w.DWORD()
        rows = []
        top = max(info.window[1], info.cursor.y - 18)
        for y in range(top, min(info.cursor.y + 5, info.window[3] + 1)):
            if not kernel.ReadConsoleOutputCharacterW(handle, buf, width, Coord(0, y), ct.byref(n)):
                raise ct.WinError(ct.get_last_error())
            rows.append(buf[:n.value].rstrip())
        return info.cursor.x, rows[:info.cursor.y - top + 1], rows[info.cursor.y - top + 1:]
    finally:
        kernel.CloseHandle(handle)


def composer(pid, model, expected=None, check_error=False):
    if not attached(pid):
        return False
    x, rows, footer = screen()
    # Codex rotates the footer between model, plan and shortcuts, sometimes hiding it.
    visible_model = re.search(r"\b[\w.-]+/[\w.-]+", " ".join(footer))
    if not rows or (visible_model and visible_model.group(0) != model):
        return False
    if expected is None:
        if x != 2 or rows[-1] != "› Ask Codex to do anything":
            return False
        if check_error:
            history = "".join("".join(rows[:-1]).split())
            return "pirten:本会话累计调用已达100次上限" in history
        return True
    start = next((i for i in reversed(range(len(rows))) if rows[i].startswith("› ")), None)
    if start is None:
        return False
    rendered = "".join(rows[start:])[2:]
    return "".join(rendered.split()) == "".join(expected.split())


def send(pid, text):
    # The attached console handles the input even when another tab has focus.
    handle = w.HANDLE(kernel.CreateFileW("CONIN$", 0xC0000000, 3, None, 3, 0, None))
    try:
        events = []
        for char in text:
            code = 13 if char == "\r" else 0xE7
            events.extend(Key(1, down, 1, code, 0, char, 0) for down in (True, False))
        records = (Key * len(events))(*events)
        written = w.DWORD()
        if not attached(pid):
            raise RuntimeError("codex-closed")
        if not kernel.WriteConsoleInputW(handle, records, len(events), ct.byref(written)):
            raise ct.WinError(ct.get_last_error())
        if written.value != len(events):
            raise RuntimeError("short-input")
    finally:
        kernel.CloseHandle(handle)


def wait_for(check, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    return None


def switch(pid, locks, model, prompt):
    before = set(locks.glob("*.lock"))
    send(pid, "/new")
    if not wait_for(lambda: composer(pid, model, "/new"), 2):
        return INCOMPLETE
    send(pid, "\r")

    def new_thread():
        created = set(locks.glob("*.lock")) - before
        owned = [p for p in created if UUID.fullmatch(p.stem) and codex_owner(p) == pid]
        return owned[0] if len(owned) == 1 else None

    new_lock = wait_for(new_thread, 10)
    if not new_lock or not wait_for(lambda: composer(pid, model), 6):
        return INCOMPLETE
    if codex_owner(new_lock) != pid or not composer(pid, model):
        return INCOMPLETE
    send(pid, prompt)
    if not wait_for(lambda: composer(pid, model, prompt), 3):
        return INCOMPLETE
    # Let Codex finish detecting a paste before sending Enter.
    time.sleep(0.25)
    if codex_owner(new_lock) != pid or not composer(pid, model, prompt):
        return INCOMPLETE
    send(pid, "\r")
    return 0


def main(saved, model, prompt):
    sid = saved.parent.name
    if not UUID.fullmatch(sid) or saved.name != "brief.json" or saved.parents[1].name != "pirten-handoff":
        return BUSY
    if not prompt.startswith("【Pirten 自动接续 " + sid + "】") or any(c in prompt for c in "\r\n\x00"):
        return BUSY
    brief = json.loads(saved.read_text(encoding="utf-8"))
    rollout = Path(brief["rollout"])
    if brief["source"] != sid or not rollout.name.endswith("-" + sid + ".jsonl"):
        return BUSY
    locks = saved.parents[2] / "thread-writer-locks"
    version = rollout.stat().st_mtime_ns
    pid = codex_owner(rollout)
    if not pid or codex_owner(locks / (sid + ".lock")) != pid:
        return UNAVAILABLE
    kernel.FreeConsole()
    if not kernel.AttachConsole(pid):
        return UNAVAILABLE
    try:
        if not composer(pid, model, check_error=True) or rollout.stat().st_mtime_ns != version:
            return BUSY
        return switch(pid, locks, model, prompt)
    finally:
        kernel.FreeConsole()


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]), sys.argv[2], sys.argv[3]))
