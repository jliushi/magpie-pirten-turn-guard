"""Send the handoff directly or wait for an optional branch query in the same Codex thread."""

import ctypes as ct
from datetime import datetime
import json
import re
import subprocess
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
        # A picker hides the cursor and can leave it above or below the menu.
        top = max(info.window[1], info.window[3] - 36)
        for y in range(top, info.window[3] + 1):
            if not kernel.ReadConsoleOutputCharacterW(handle, buf, width, Coord(0, y), ct.byref(n)):
                raise ct.WinError(ct.get_last_error())
            rows.append(buf[:n.value].rstrip())
        split = max(0, info.cursor.y - top + 1)
        return info.cursor.x, rows[:split], rows[split:]
    finally:
        kernel.CloseHandle(handle)


def composer_matches(frame, model, expected=None, check_error=False):
    x, rows, footer = frame
    # Only a model label at the start of a status row identifies the model.
    # Quota text, shortcuts and directory names may also contain slashes.
    if not rows or any(line.strip() for line in footer[4:]):
        return False
    for line in footer:
        label = re.match(r"^\s*(?:→\s*)?([\w.-]+(?:/[\w.-]+)+)(?=\s|$)", line)
        if label and label[1] != model and not re.fullmatch(r"\d+/\d+", label[1]):
            return False
    if expected is None:
        if x != 2 or rows[-1].strip() != "› Ask Codex to do anything":
            return False
        if check_error:
            history = "".join("".join(rows[-19:-1]).split()).replace("，", ",").upper()
            return any(error in history for error in (
                "本会话累计调用已达100次上限,请新开会话继续",
                "当前会话已达100轮上限,请新开会话继续",
                "当前会话上下文已接近250K上限,请直接新开一个会话继续",
            ))
        return True
    start = next((i for i in reversed(range(len(rows))) if rows[i].startswith("› ")), None)
    if start is None:
        return False
    rendered = "".join(rows[start:])[2:]
    return "".join(rendered.split()) == "".join(expected.split())


def composer(pid, model, expected=None):
    return attached(pid) and composer_matches(screen(), model, expected)


def current_worktree_selected(frame):
    """Only confirm the specific /new picker with the current directory highlighted."""
    _, rows, footer = frame
    lines = [" ".join(row.split()) for row in (rows + footer)[-14:] if row.strip()]
    if len(lines) < 4 or not re.fullmatch(r"enter\s*select\s*[·•]?\s*esc\s*back", lines[-1], re.I):
        return False
    question = "Where should the new conversation run?"
    if question not in lines:
        return False
    choices = lines[lines.index(question) + 1:-1]
    return (
        len(choices) >= 2
        and re.match(r"^›\s*1\.\s*Use current Git worktree(?: |$)", choices[0]) is not None
        and any(line.startswith("2. Create new Git worktree") for line in choices[1:])
    )


def ready_to_switch(pid, model, rollout, version):
    # A background terminal can lag behind the completed Codex log entry.
    # Recheck the same error without submitting any message or retrying the API.
    deadline = time.monotonic() + 30
    stable = False
    while time.monotonic() < deadline:
        if not attached(pid) or rollout.stat().st_mtime_ns != version:
            return False
        ready = composer_matches(screen(), model, check_error=True)
        if ready and stable:
            return True
        stable = ready
        time.sleep(0.2)
    return False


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


def submit(pid, lock, model, text, current=lambda: True):
    if codex_owner(lock) != pid or not composer(pid, model) or not current():
        return False
    send(pid, text)
    if not wait_for(lambda: composer(pid, model, text), 6):
        return False
    # Let Codex finish detecting a paste before sending Enter.
    time.sleep(0.25)
    if codex_owner(lock) != pid or not composer(pid, model, text) or not current():
        return False
    send(pid, "\r")
    return True


def branch_state(file, sid, model, question):
    """Read only the fresh thread. Never treat a tool return as a finished turn."""
    asked = False
    turn_id = None
    complete = False
    with file.open("rb") as stream:
        for line in stream:
            if not line.endswith(b"\n"):
                return "waiting"
            event = json.loads(line)
            data = event.get("payload") or {}
            kind = data.get("type")
            if event["type"] == "session_meta":
                if data.get("id") != sid or data.get("originator") != "codex-tui":
                    return "stop"
            elif event["type"] == "turn_context" and data.get("model") != model:
                return "stop"
            elif event["type"] == "event_msg":
                if kind == "turn_aborted" or (kind == "task_started" and turn_id):
                    return "stop"
                if kind == "task_started":
                    turn_id = data.get("turn_id")
                if kind == "task_complete":
                    if not asked or not turn_id or turn_id != data.get("turn_id") or data.get("error"):
                        return "stop"
                    complete = True
            elif event["type"] == "response_item" and kind == "message" and data.get("role") == "user":
                text = "\n".join(part.get("text", "") for part in data.get("content", [])).strip()
                if text.startswith(("# AGENTS.md instructions for ", "<environment_context>")):
                    continue
                if asked or text != question:
                    return "stop"
                asked = True
    return "ready" if complete else "waiting"


def queued_handoff(pid, lock, model, question, prompt):
    sid = lock.stem
    created = datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
    folder = lock.parent.parent / "sessions" / created.strftime("%Y/%m/%d")
    file = None
    version = None
    state = "waiting"
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline and attached(pid) and lock.is_file():
        if file is None:
            file = next(folder.glob("rollout-*-" + sid + ".jsonl"), None)
        if file is not None:
            info = file.stat()
            changed = (info.st_size, info.st_mtime_ns)
            if version != changed:
                version = changed
                state = branch_state(file, sid, model, question)
            if state == "stop":
                return BUSY
            if state == "ready" and composer(pid, model):
                def current():
                    return branch_state(file, sid, model, question) == "ready"

                return 0 if submit(pid, lock, model, prompt, current) else BUSY
        time.sleep(0.2)
    return BUSY


def switch(pid, locks, model, prompt, still_current=lambda: True, *, question=None):
    before = set(locks.glob("*.lock"))
    if not still_current():
        return BUSY
    send(pid, "/new")
    if not wait_for(lambda: composer(pid, model, "/new"), 5) or not still_current():
        return INCOMPLETE
    send(pid, "\r")
    confirmed = False

    def new_thread():
        nonlocal confirmed
        if not attached(pid):
            return None
        created = set(locks.glob("*.lock")) - before
        owned = [p for p in created if UUID.fullmatch(p.stem) and codex_owner(p) == pid]
        if owned:
            return owned[0] if len(owned) == 1 else None
        if not confirmed and current_worktree_selected(screen()):
            time.sleep(0.15)
            if attached(pid) and current_worktree_selected(screen()):
                send(pid, "\r")
                confirmed = True
        return None

    new_lock = wait_for(new_thread, 20)
    if not new_lock or not wait_for(lambda: composer(pid, model), 10):
        return INCOMPLETE
    if not submit(pid, new_lock, model, question or prompt):
        return INCOMPLETE
    if not question:
        return 0
    return queued_handoff(pid, new_lock, model, question, prompt)


def new_tab(command, locks, model, question, prompt):
    # Windows Terminal starts this helper in its new console. Codex inherits it.
    # The CLI may run via node, so bind to the writer in this console only.
    before = set(locks.glob("*.lock"))
    child = subprocess.Popen([*command, question])

    try:
        deadline = time.monotonic() + 30
        while child.poll() is None and time.monotonic() < deadline:
            created = set(locks.glob("*.lock")) - before
            targets = []
            for lock in created:
                if UUID.fullmatch(lock.stem):
                    pid = codex_owner(lock)
                    if pid and attached(pid):
                        targets.append((pid, lock))
            if targets:
                if len(targets) == 1:
                    pid, lock = targets[0]
                    queued_handoff(pid, lock, model, question, prompt)
                break
            time.sleep(0.2)
    except (OSError, ValueError, KeyboardInterrupt):
        # Leave the interactive Codex process in control if the queue was cancelled.
        pass
    while child.poll() is None:
        try:
            child.wait()
        except KeyboardInterrupt:
            continue
    return child.returncode


def main(saved, model, prompt, question=None, command=()):
    sid = saved.parent.name
    if not UUID.fullmatch(sid) or saved.name != "brief.json" or saved.parents[1].name != "pirten-handoff":
        return BUSY
    if not prompt.startswith("【Pirten 自动接续 " + sid + "】") or any(c in prompt for c in "\r\n\x00"):
        return BUSY
    if question is not None and question != "查询当前git分支":
        return BUSY
    brief = json.loads(saved.read_text(encoding="utf-8"))
    rollout = Path(brief["rollout"])
    if brief["source"] != sid or not rollout.name.endswith("-" + sid + ".jsonl"):
        return BUSY
    locks = saved.parents[2] / "thread-writer-locks"
    if command:
        return new_tab(command, locks, model, question, prompt)
    version = rollout.stat().st_mtime_ns
    pid = codex_owner(rollout)
    if not pid or codex_owner(locks / (sid + ".lock")) != pid:
        return UNAVAILABLE
    kernel.FreeConsole()
    if not kernel.AttachConsole(pid):
        return UNAVAILABLE
    try:
        if not ready_to_switch(pid, model, rollout, version):
            return BUSY

        def still_current():
            return (
                attached(pid)
                and codex_owner(locks / (sid + ".lock")) == pid
                and rollout.stat().st_mtime_ns == version
            )

        return switch(pid, locks, model, prompt, still_current, question=question)
    finally:
        kernel.FreeConsole()


if __name__ == "__main__":
    question = sys.argv[4] if len(sys.argv) > 4 else None
    sys.exit(main(Path(sys.argv[1]), sys.argv[2], sys.argv[3], question, sys.argv[5:]))
