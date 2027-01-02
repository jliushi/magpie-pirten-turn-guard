"""Continue in the same Codex window: /resume a prepared thread, or /new and type the handoff."""

import csv
import ctypes as ct
from contextlib import closing
from datetime import datetime
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import unicodedata
from ctypes import wintypes as w
from pathlib import Path, PureWindowsPath

kernel = ct.WinDLL("kernel32", use_last_error=True)
kernel.CreateFileW.restype = w.HANDLE
rm = ct.WinDLL("rstrtmgr")
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}")
RESUME_UNCONFIRMED = 9  # /resume was submitted but the thread did not load here
UNAVAILABLE = 10
BUSY = 11
NEW_ECHO_TIMEOUT = 13
NEW_ECHO_CHANGED = 14
NEW_THREAD_TIMEOUT = 15
NEW_COMPOSER_TIMEOUT = 16
HANDOFF_UNCONFIRMED = 17
NEW_THREAD_ACTIVE = 18
NEW_WRITER_TIMEOUT = 19
# Non-sensitive helper exit codes. Keep in sync with launch.mjs.
LAYOUT = 20
WRONG_MODEL = 21
NOT_EMPTY = 22
NO_LIMIT = 23
CHANGED = 24
NOT_FOCUSED = 25
BACKGROUND = 28  # source still open, no keystrokes sent, the composer is not ours to type in
ATTACH_RETRY = 29
DIVIDERS = "│┃║▏▕"
SIDEBAR_HINT = "ctrl+x a focus Command Center"
HISTORY_HINT = re.compile(r"↑\s*previous\s*·\s*↓\s*next\s*·\s*enter\s+expand\s*·\s*esc\s+back"
                          r"(?:\s+⚠\ufe0f?\s*\d+ warnings?\s*·\s*f2 to view)?", re.I)
IO_STAGES = {"output": 1, "geometry": 2, "read": 3, "input": 4, "write": 5, "file": 6, "cursor": 7}
CONSOLE_ACCESS = 0x80000000 | 0x40000000  # GENERIC_READ | GENERIC_WRITE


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


class CursorInfo(ct.Structure):
    _fields_ = [("size", w.DWORD), ("visible", w.BOOL)]


class Key(ct.Structure):
    _fields_ = [
        ("type", w.WORD), ("pressed", w.BOOL), ("repeat", w.WORD),
        ("code", w.WORD), ("scan", w.WORD), ("char", w.WCHAR), ("mods", w.DWORD)
    ]


kernel.CreateFileW.argtypes = (w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE)
kernel.ReadConsoleOutputCharacterW.argtypes = (w.HANDLE, w.LPWSTR, w.DWORD, Coord, ct.POINTER(w.DWORD))
kernel.GetConsoleScreenBufferInfo.argtypes = (w.HANDLE, ct.POINTER(ScreenInfo))
kernel.GetConsoleCursorInfo.argtypes = (w.HANDLE, ct.POINTER(CursorInfo))
kernel.WriteConsoleInputW.argtypes = (w.HANDLE, ct.POINTER(Key), w.DWORD, ct.POINTER(w.DWORD))
kernel.GetNumberOfConsoleInputEvents.argtypes = (w.HANDLE, ct.POINTER(w.DWORD))


class ConsoleError(OSError):
    def __init__(self, stage, code):
        super().__init__(code, stage)
        self.stage = stage
        self.code = code


def checked(stage, function, *args):
    try:
        result = function(*args)
    except OSError as exc:
        raise ConsoleError(stage, getattr(exc, "winerror", None) or 0) from exc
    if not result or result == w.HANDLE(-1).value:
        raise ConsoleError(stage, ct.get_last_error())
    return result


def io_failure(stage, code, before_input=False):
    # Bun exposes only the low byte of a child's status. Keep the operation
    # in that byte and send the Win32 number separately, with no user text.
    if sys.stderr and not sys.stderr.isatty():
        try:
            print("pirten-win32=" + str(code & 0xffffffff), file=sys.stderr, flush=True)
        except OSError:
            pass
    return (40 if before_input else 30) + IO_STAGES[stage]


typing_claimed = False  # set once this process may have sent a key


def attached(pid):
    ids = (w.DWORD * 64)()
    count = kernel.GetConsoleProcessList(ids, len(ids))
    return 0 < count <= len(ids) and pid in ids[:count]


def read_rows(handle, left, top, width, bottom):
    # Use the same row reader as 1.7.0. Never request the entire viewport
    # in one CHAR_INFO buffer. A failed read never authorizes a keypress.
    buf = ct.create_unicode_buffer(width + 2)
    count = w.DWORD()

    def read(y, offset=0):
        checked("read", kernel.ReadConsoleOutputCharacterW, handle, buf, width - offset,
                Coord(left + offset, y), ct.byref(count))
        return buf[:count.value].rstrip()

    rows = [read(y) for y in range(top, bottom + 1)]
    # ReadConsoleOutputCharacterW can collapse wide cells. Anchor the
    # divider on a physical column, then re-read only from that column on
    # rows where a wide title has shortened the prefix.
    sample = [row for row in rows[-8:] if row.strip()]
    if len(sample) < 3 or not all(any(c in DIVIDERS for c in row) for row in sample):
        return rows
    candidates = set()
    for row in sample:
        offset = 0
        for i, c in enumerate(row):
            if c in DIVIDERS:
                candidates.update(col for col in (i, offset) if 8 <= col < width)
                break
            offset += 2 if unicodedata.east_asian_width(c) in ("W", "F") else 1
    for col in sorted(candidates, reverse=True):
        aligned = []
        for i in range(len(rows) - 1, -1, -1):
            row = rows[i]
            if not row and not aligned:
                continue
            if not any(c in DIVIDERS for c in row):
                break
            suffix = read(top + i, col)
            if not suffix or suffix[0] not in DIVIDERS:
                break
            # Retain only the Codex shortcut that says focus can move TO
            # Command Center. Never use a sidebar title as conversation text.
            hint = SIDEBAR_HINT if row[:col].strip() == SIDEBAR_HINT else ""
            aligned.append((i, hint.ljust(col) + suffix))
        if len(aligned) >= len(sample):
            for i, row in aligned:
                rows[i] = row
            break
    return rows


def screen(expected=None):
    # On this console host a read-only handle allows geometry queries but
    # GetConsoleCursorInfo fails with ERROR_ACCESS_DENIED. Keep the focus check.
    handle = w.HANDLE(checked("output", kernel.CreateFileW, "CONOUT$", CONSOLE_ACCESS, 3, None, 3, 0, None))
    try:
        info = ScreenInfo()
        checked("geometry", kernel.GetConsoleScreenBufferInfo, handle, ct.byref(info))
        cursor = CursorInfo()
        try:
            checked("cursor", kernel.GetConsoleCursorInfo, handle, ct.byref(cursor))
        except ConsoleError as exc:
            # Hosts without cursor visibility reporting still supply cursor
            # coordinates. Keep all location, draft and owner checks.
            if exc.code not in (1, 50, 120):  # invalid function, unsupported, not implemented
                raise
            cursor.visible = True
        left, top, right, bottom = info.window
        rows = read_rows(handle, left, top, right - left + 1, bottom)
        after = ScreenInfo()
        checked("geometry", kernel.GetConsoleScreenBufferInfo, handle, ct.byref(after))
        if (info.window[:] != after.window[:] or info.cursor.x != after.cursor.x
                or info.cursor.y != after.cursor.y):
            return -1, [], []
        split = info.cursor.y - top + 1 if top <= info.cursor.y <= bottom else 0
        return composer_frame(info.cursor.x - left, rows[:split], rows[split:], cursor.visible, expected)
    finally:
        kernel.CloseHandle(handle)


def conversation(frame):
    """Remove only a consistent vertical divider, never an arbitrary prompt prefix."""
    x, rows, footer = frame
    lines = rows + footer
    # Unused rows below the footer may not have a divider.
    while len(lines) > len(rows) and not lines[-1].strip():
        lines.pop()
    if len(lines) < 3:
        return frame
    # The Command Center gutter crosses the composer, status and history.
    # Require aligned cells across several rows, not a bar in a message.
    sample = lines[-8:]
    columns = [i for i, c in enumerate(sample[-1]) if c in DIVIDERS and i >= 8
               and all(len(line) > i and line[i] in DIVIDERS for line in sample)]
    if not columns:
        return frame
    if len(columns) != 1:
        return -1, [], []
    col = columns[0]
    # A partial redraw must never splice sidebar text into an error or menu.
    pane = []
    for line in reversed(lines):
        if len(line) <= col or line[col] not in DIVIDERS:
            break
        pane.append(line[col + 1:])
    pane.reverse()
    split = max(0, len(pane) - (len(lines) - len(rows)))
    return x - col - 1, pane[:split], pane[split:]


def new_command_status(x, rows, require_menu=False, command="/new"):
    # Codex draws the highlighted suggestion ABOVE a separate /new input.
    # A suggestion on its own is never a command we can confirm.
    if not rows or rows[-1].strip() != "› " + command:
        return NOT_EMPTY
    if x != rows[-1].index("›") + 2 + len(command):
        return NOT_FOCUSED
    previous = next((line.strip() for line in reversed(rows[-4:-1]) if line.strip()), "")
    if re.match(r"^›\s*/", previous):
        # The help text varies across CLI versions and terminal widths. Match
        # the selected command token, with an independent exact echo above.
        return 0 if re.match(r"^›\s*" + re.escape(command) + r"(?=\s|$)", previous) else NOT_EMPTY
    return NOT_FOCUSED if require_menu else 0


def classic_footer(line):
    # The classic quota extension can replace the entire shortcuts row.
    if "? for shortcuts" in line or re.match(r"^\s*(?:→\s*)?[\w.-]+/[\w.-]+", line):
        return True
    return re.match(r"^\s*(?:→\s*)?workbuddy(?:-ai)?\s+(?:.*?\s+)?credits\s+"
                    r"\d+(?:\.\d+)?(?:%|/\d+)(?:\s|$)", line, re.I) is not None


def native_status(line):
    return re.fullmatch(r"GPT-[\w. -]+ · [\w. -]+ · .+", line.strip())


BARE_ROUTE = re.compile(r"[\w.-]+(?:/[\w.-]+)+")
# The row can wrap right after a separator.
MODEL_STATUS = re.compile(r"(?:→\s*)?[\w.-]+(?:/[\w.-]+)+(?: [a-z]+)? ·(?: .+)?")


def known_status_row(line):
    """When inferring the input position, account for every row below it."""
    text = line.strip()
    shortcut = r"(?:← for agents\s*·\s*)?\? for shortcuts"
    warning = r"⚠\ufe0f?\s*\d+ warnings?\s*·\s*f2 to view"
    return (not text or re.fullmatch(shortcut + r"(?:\s+" + warning + r")?", text)
            or re.fullmatch(warning, text)
            or native_status(text) or text == "← for agents"
            or re.fullmatch(r"(?:→\s*)?[\w.-]+(?:/[\w.-]+)+", text)
            or (re.match(r"(?:→\s*)?workbuddy(?:-ai)?(?:/\S+)?\s+", text, re.I)
                and re.search(r"\bcredits\s+\d+(?:\.\d+)?(?:%|/\d+)", text, re.I)))


def status_rows(lines):
    """known_status_row() for every line, allowing Codex's own model status row
    ("provider/model effort · directory · title") and its wrapped remainder."""
    wrapped = False
    for line in lines:
        text = line.strip()
        if text.startswith(("›", "■", "•", "enter ")):
            return False
        if MODEL_STATUS.fullmatch(text):
            wrapped = True
        elif not text:
            wrapped = False
        elif not wrapped and not known_status_row(line):
            return False
    return True


def status_heads(lines):
    """Footer lines without the wrapped remainder of a model status row."""
    wrapped = False
    for line in lines:
        text = line.strip()
        if not text:
            wrapped = False
        elif MODEL_STATUS.fullmatch(text):
            wrapped = True
        elif wrapped and (BARE_ROUTE.fullmatch(text) or not known_status_row(line)):
            continue
        else:
            wrapped = False
        yield line


def wrapped_status(footer):
    """One unbroken block under the composer whose model row wrapped. Blank
    padding or anything else in a tall footer does not qualify."""
    body = footer[1:] if footer and not footer[0].strip() else footer
    block = []
    for line in body:
        if not line.strip():
            break
        block.append(line)
    if not block or len(block) != sum(bool(line.strip()) for line in footer):
        return False
    # Long titles may wrap over any number of lines. The shortcut or warning
    # closes that title. Text after those controls is outside the footer.
    if not MODEL_STATUS.fullmatch(block[0].strip()):
        return False
    for index, line in enumerate(block[1:], 1):
        if line.lstrip().startswith(("›", "■", "→", "enter ")):
            return False
        if "? for shortcuts" in line or "f2 to view" in line or line.strip() == "← for agents":
            return index > 1 and all(known_status_row(row) for row in block[index:])
    return False


def parked_composer(x, rows, footer, expected=None):
    """Locate the composer by its own lines when a repaint left the hidden
    cursor elsewhere. None if the cursor is already inside it or unproven."""
    pane_x, _, _ = conversation((x, rows, footer))
    if not rows or pane_x < 0:
        return None
    left = x - pane_x
    lines = rows + footer
    pane = [line[left:] for line in lines]
    start = next((i for i in reversed(range(len(pane))) if pane[i].lstrip().startswith("› ")), None)
    if start is None or start < len(rows):
        return None
    end = start + 1
    while end < len(pane) and pane[end].strip():
        end += 1
    if not status_rows(pane[end:]):
        return None
    slash = expected in ("/new", "/compact")
    caret = pane[start].index("›") + 2 + (len(expected) if slash else 0)
    if slash:
        proven = new_command_status(caret, pane[:end], require_menu=True, command=expected) == 0
    elif expected:
        proven = matches_echo(pane[:end], expected)
    elif left:
        bottom = next((line for line in reversed(lines[end:]) if line.strip()), "")
        proven = bottom[:left - 1].strip() == SIDEBAR_HINT
    else:
        proven = any(classic_footer(line) for line in pane[end:])
    return (left + caret, lines[:end], lines[end:]) if proven else None


def composer_frame(x, rows, footer, visible, expected=None):
    """Codex may draw a caret while Windows reports its hardware cursor hidden."""
    frame = x, rows, footer
    if visible:
        return frame
    parked = parked_composer(x, rows, footer, expected)
    if parked:
        return parked
    pane_x, pane, status = conversation(frame)
    unfocused = -1, rows, footer
    if not pane or pane_x < 0:
        return unfocused
    if not status_rows(status):
        return unfocused
    # Only after this helper typed something. The slash menu and a filled
    # composer hide the idle sidebar shortcut. Keep the strict idle checks
    # before typing; never use this path to accept an existing draft.
    if expected in ("/new", "/compact") and new_command_status(pane_x, pane, True, expected) == 0:
        return frame
    if expected and expected != "/new" and matches_echo(pane, expected):
        return frame
    divider = x - pane_x - 1
    if divider >= 0:
        # A focused sidebar takes the caret with it, so a caret right after
        # the empty prompt proves the composer owns input. The sidebar's own
        # shortcut line is absent in grouped or narrow Command Centers.
        bottom = next((line for line in reversed(footer) if line.strip()), "")
        prompt = pane[-1]
        idle = (prompt.strip() == "› Ask Codex to do anything"
                and pane_x == prompt.index("›") + 2)
        if not idle and bottom[:divider].strip() != SIDEBAR_HINT:
            return unfocused
    else:
        # The shortcut row can disappear while the native status stays.
        # Only trust that status at the physical caret of the empty prompt,
        # never to infer a parked cursor or to ignore an unrecognised row.
        if (expected is None and pane[-1].strip() == "› Ask Codex to do anything"
                and pane_x == pane[-1].index("›") + 2 and any(native_status(line) for line in status)):
            return frame
        if not any(classic_footer(line) for line in status):
            if pane[-1].strip() != "› /new" or pane_x != pane[-1].index("›") + 6:
                return unfocused
    # Only restore the reported position. composer_status still verifies the
    # exact prompt and column, model, error text or full command before input.
    return frame


def matches_echo(rows, expected):
    start = next((i for i in reversed(range(len(rows))) if rows[i].lstrip().startswith("› ")), None)
    if start is None:
        return False
    rendered = rows[start].lstrip()[2:] + "".join(rows[start + 1:])
    return "".join(rendered.split()) == "".join(expected.split())


def error_visible(rows):
    """The CLI's error marker is independent of supplier text and language."""
    end = len(rows) - 1
    while end and not rows[end - 1].strip():
        end -= 1
    for line in reversed(rows[max(0, end - 18):end]):
        if line.lstrip().startswith("■"):
            return True
        if line.lstrip().startswith(("›", "•")):
            break
    return False


def history_navigation(rows, footer):
    # Narrow panes wrap the shortcuts. A warning can follow on the same
    # or a separate line. Ignore older history above the current prompt.
    lines = rows + footer
    for i in reversed(range(len(lines))):
        line = lines[i].lstrip()
        if line.startswith("›"):
            break
        if line.startswith("↑") and HISTORY_HINT.fullmatch(" ".join(lines[i:]).strip()):
            return i
    return None


def unfocused_target(frame):
    # With a hidden cursor the prompt can be anywhere in the frame. Detect
    # a draft after the limit even if the footer wrapped or cannot be parsed.
    _, rows, footer = conversation(frame)
    lines = rows + footer
    start = next((i for i in reversed(range(len(lines))) if lines[i].lstrip().startswith("›")), None)
    if start is None:
        return LAYOUT
    browsing = history_navigation(rows, footer)
    stopped = error_visible(lines[:start + 1])
    if lines[start].strip() != "› Ask Codex to do anything":
        return NOT_EMPTY if browsing is not None or stopped else LAYOUT
    # The history viewer owns Enter. Never manufacture a caret here.
    if browsing is None or not stopped:
        return LAYOUT
    status = [line for line in lines[start + 1:browsing] if line.strip()]
    if not status or not status_rows(status):
        return LAYOUT
    return BACKGROUND


def composer_status(frame, model, expected=None, check_error=False, *, verified=False):
    x, rows, footer = conversation(frame)
    if history_navigation(rows, footer) is not None:
        return NOT_FOCUSED
    # Only a model label at the start of a status row identifies the model.
    # Quota text, shortcuts and directory names may also contain slashes.
    # A narrow pane wraps the model status row to three lines.
    if not rows or (any(line.strip() for line in footer[4:]) and not wrapped_status(footer)):
        return LAYOUT
    for line in status_heads(footer):
        label = re.match(r"^\s*(?:→\s*)?([\w.-]+(?:/[\w.-]+)+)(?=\s|$)", line)
        if label and label[1] != model and not re.fullmatch(r"\d+/\d+", label[1]):
            # quota_line can report a background memory job in the same
            # session. Only ignore its distinctive credits meter, never a
            # separate model label. readHandoff already checked turn.model.
            meter = line[label.end():].strip()
            if (meter.startswith(label[1].split("/", 1)[0] + " ")
                    and re.search(r"\bCredits\s+\d+(?:\.\d+)?%\s+Extra credits\s+\d+(?:\.\d+)?%", meter, re.I)):
                continue
            return WRONG_MODEL
    if x < 0:
        return NOT_FOCUSED
    if expected is None:
        if check_error and any(line.lstrip().startswith(("›", "■", "•", "enter ")) for line in footer):
            return LAYOUT
        prompt = rows[-1]
        if prompt.strip() != "› Ask Codex to do anything":
            # A blank row during repaint is not a draft. The preflight also
            # checks for a wrapped draft starting above the cursor.
            if check_error and not prompt.lstrip().startswith("›"):
                return LAYOUT
            return NOT_EMPTY
        if x != prompt.index("›") + 2:
            return NOT_FOCUSED
        if check_error and not error_visible(rows):
            # A long error may scroll entirely out of view. Only a verified
            # source writer with an idle Codex footer can use this fallback.
            # /new can leave the previous writer alive on the welcome page.
            if any(line.lstrip().startswith(">_ OpenAI Codex") for line in rows):
                return NO_LIMIT
            if not verified or not any(line.strip() for line in footer) or not status_rows(footer):
                return NO_LIMIT
        return 0
    if expected == "/new":
        return new_command_status(x, rows)
    if expected == "/compact":
        return new_command_status(x, rows, require_menu=True, command=expected)
    return 0 if matches_echo(rows, expected) else NOT_EMPTY


def composer_matches(frame, model, expected=None, check_error=False):
    return composer_status(frame, model, expected, check_error) == 0


def composer(pid, model, expected=None):
    return attached(pid) and composer_matches(screen(expected), model, expected)


def current_worktree_selected(frame):
    """Only confirm the specific /new picker with the current directory highlighted."""
    x, rows, footer = conversation(frame)
    if frame[0] >= 0 and x < 0:
        return False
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


def rollout_version(rollout):
    # Windows can defer updating the write time until a writer closes.
    info = rollout.stat()
    return info.st_size, info.st_mtime_ns


def wait_for_composer(pid, model, rollout, version, *, verified=False):
    # A background terminal can lag behind the completed Codex log entry.
    # Recheck the same error without submitting any message or retrying the API.
    deadline = time.monotonic() + 1.2
    previous = None
    saw_draft = False
    reason = LAYOUT
    while time.monotonic() < deadline:
        if not attached(pid):
            return UNAVAILABLE
        if rollout_version(rollout) != version:
            return CHANGED
        frame = screen()
        status = composer_status(frame, model, check_error=True, verified=verified)
        if status == 0 and previous == frame[0]:
            return 0
        if status == NOT_EMPTY or (status in (LAYOUT, NOT_FOCUSED, WRONG_MODEL)
                                   and unfocused_target(frame) == NOT_EMPTY):
            saw_draft = True
        previous = frame[0] if status == 0 else None
        reason = status or LAYOUT
        time.sleep(0.1)
    return NOT_EMPTY if saw_draft else reason


def other_writers(pid, locks, sid):
    # Command Center may keep multiple thread writers in one CLI process.
    return {p.stem for p in locks.glob("*.lock")
            if p.stem != sid and UUID.fullmatch(p.stem) and codex_owner(p) == pid}


def shared_process(pid, locks, sid):
    return bool(other_writers(pid, locks, sid))


def extended_idle_footer(frame, model):
    """Only extra spacing or a wrapped warning may extend the idle status area."""
    x, rows, footer = conversation(frame)
    if not rows or not any(line.strip() for line in footer[4:]):
        return False
    status = [line.strip() for line in footer if line.strip()]
    if not 1 <= len(status) <= 4:
        return False
    if not status_rows(status):
        return False
    # Keep the standard caret, error and model checks. Only remove vertical padding.
    return any(classic_footer(line) for line in status) and composer_status(
        (x, rows, status), model, check_error=True) == 0


def target_status(frame, model, shared, timed_out, *, verified=False):
    status = composer_status(frame, model, check_error=True, verified=verified)
    if status == 0:
        # The visible thread can change between /new and the first message.
        # A matching progress line does not bind console input to a thread.
        return BACKGROUND if shared else 0
    # A draft can appear while resolving the writer, after the polling loop.
    if status in (LAYOUT, NOT_FOCUSED, WRONG_MODEL) and unfocused_target(frame) == NOT_EMPTY:
        return NOT_EMPTY
    if not timed_out or status not in (NO_LIMIT, WRONG_MODEL):
        return status
    # Do not type into the visible conversation. Only an empty, idle pane
    # qualifies; a draft or focus in the sidebar stays pending.
    x, rows, _ = conversation(frame)
    if not rows or rows[-1].strip() != "› Ask Codex to do anything":
        return NOT_EMPTY
    if x != rows[-1].index("›") + 2:
        return NOT_FOCUSED
    if status == WRONG_MODEL and not shared:
        return WRONG_MODEL
    return BACKGROUND


def prepare_handoff(pid, locks, model, rollout, version, brief, current):
    verified = bool(brief.get("stoppedAt"))
    reason = wait_for_composer(pid, model, rollout, version, verified=verified)
    if reason in (LAYOUT, NOT_FOCUSED):
        # Never convert a generic timeout or a single redraw into permission
        # to type. Both fresh frames must show the limit and an idle footer.
        for delay in (0, 0.2):
            if delay:
                time.sleep(delay)
            if not current():
                return CHANGED
            frame = screen()
            target = unfocused_target(frame)
            if target == NOT_EMPTY:
                return NOT_EMPTY
            if target != BACKGROUND and not extended_idle_footer(frame, model):
                return reason
        return BACKGROUND
    if reason not in (0, NO_LIMIT, WRONG_MODEL):
        return reason
    shared = shared_process(pid, locks, brief["source"])
    if not current():
        return CHANGED
    status = target_status(screen(), model, shared, reason != 0, verified=verified)
    if status == BACKGROUND:
        time.sleep(0.2)
        if not current():
            return CHANGED
        frame = screen()
        check = target_status(frame, model, shared, reason != 0, verified=verified)
        if check != BACKGROUND:
            return NOT_EMPTY if check == NOT_EMPTY else LAYOUT
    return status


def delivery_cancelled():
    cancel = os.environ.get("PIRTEN_GUARD_CANCEL")
    if cancel and Path(cancel).exists():
        return True
    stop = os.environ.get("PIRTEN_GUARD_STOP")
    if not stop:
        return False
    try:
        record = json.loads(Path(stop).read_text(encoding="utf-8"))
        return record["at"] > int(os.environ.get("PIRTEN_GUARD_RESUMED") or 0)
    except FileNotFoundError:
        return False
    except (OSError, KeyError, TypeError, ValueError):
        return True


# Virtual key, character and control state. Codex reads key records, so editing
# keys and control chords need their real key codes rather than escape sequences.
# Only CUT_LINE writes Codex's one-slot cut buffer; a moved draft lives there.
LINE_END = (0x45, "\x05", 0x0008)      # Ctrl+E also moves on to the next line's end
LINE_START = (0x41, "\x01", 0x0008)    # Ctrl+A also moves back to the previous line's start
CUT_LINE = ((0x55, "\x15", 0x0008),)    # Ctrl+U: cut to the start of the line
PASTE_CUT = ((0x59, "\x19", 0x0008),)   # Ctrl+Y: paste back what was cut
HOME = ((0x24, "\0", 0x0100),)
JOIN_LINE = HOME + ((0x08, "\x08", 0),)  # Home, Backspace
END = ((0x23, "\0", 0x0100),)
DELETE = (0x2E, "\0", 0x0100)
NEW_LINE = ((0x4A, "\n", 0x0008),)       # Ctrl+J
UNDO = ((0x76, "\0", 0),)                # F7: Codex's composer undo
REDO = ((0x76, "\0", 0x0010),)           # Shift+F7
# Stands for a line break. A raw line separator would split rollout records
# for line-based readers.
BREAK = "\u23ce"
DRAFT_IDLE = 20  # seconds a draft stays unchanged before it moves
UNREADABLE = 5   # seconds before giving up on a composer that cannot be read


def send(pid, text):
    # A key event carries one UTF-16 code unit; split characters outside the BMP.
    raw = text.encode("utf-16-le", "surrogatepass")
    units = (chr(int.from_bytes(raw[i:i + 2], "little")) for i in range(0, len(raw), 2))
    press(pid, ((13 if char == "\r" else 0xE7, char, 0) for char in units))


def press(pid, keys, restoring=False):
    # The attached console handles the input even when another tab has focus.
    handle = w.HANDLE(checked("input", kernel.CreateFileW, "CONIN$", CONSOLE_ACCESS, 3, None, 3, 0, None))
    try:
        events = [Key(1, down, 1, code, 0, char, mods) for code, char, mods in keys for down in (True, False)]
        records = (Key * len(events))(*events)
        written = w.DWORD()
        # A cancelled delivery still has to put a moved draft back.
        if not attached(pid) or (not restoring and delivery_cancelled()):
            raise RuntimeError("codex-closed")
        checked("write", kernel.WriteConsoleInputW, handle, records, len(events), ct.byref(written))
        if written.value != len(events):
            raise RuntimeError("short-input")
    finally:
        kernel.CloseHandle(handle)


def drain(pid, seconds=20):
    """Wait until Codex has read every key sent to it. Under load it lags by
    seconds, and until then the screen still shows the old state."""
    handle = w.HANDLE(checked("input", kernel.CreateFileW, "CONIN$", CONSOLE_ACCESS, 3, None, 3, 0, None))
    try:
        unread = w.DWORD()
        deadline = time.monotonic() + seconds
        while attached(pid):
            checked("input", kernel.GetNumberOfConsoleInputEvents, handle, ct.byref(unread))
            if not unread.value:
                return True
            if time.monotonic() >= deadline:
                break
            time.sleep(0.02)
        return False
    finally:
        kernel.CloseHandle(handle)


def draft_keys(pid, keys, restoring=False):
    press(pid, keys, restoring)
    if not drain(pid):
        raise RuntimeError("codex-busy")


def wait_for(check, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    return None


def same_directory(shown, cwd):
    """Compare the welcome header's directory, which a narrow pane shortens with "…"."""
    display = Path(shown).expanduser()
    actual = Path(cwd)
    if display == actual:
        return True
    # Never let a bare ellipsis or a clipped project name select a target.
    # Only a missing run of parent components may be abbreviated.
    if not display.is_absolute() or display.parts.count("…") != 1 or display.name == "…":
        return False
    gap = display.parts.index("…")
    tail = display.parts[gap + 1:]
    return (len(actual.parts) >= len(display.parts)
            and Path(*display.parts[:gap]) == Path(*actual.parts[:gap])
            and Path(*tail) == Path(*actual.parts[-len(tail):]))


def welcome_page(frame, cwd):
    """Recognize the blank Codex welcome page in the exact source directory."""
    if not cwd:
        return False
    _, rows, _ = conversation(frame)
    header = []
    for index, row in enumerate(rows):
        line = row.strip()
        # A bare glyph is a composer whose draft starts with an empty line.
        if line == "›" or line.startswith("› "):
            if any(other.strip() == "›" or other.lstrip().startswith("› ") for other in rows[index + 1:]):
                return False
            break
        if line and not re.fullmatch(r"[\s\u2800-\u28ff·.]+", line):
            header.append(line)
    else:
        return False
    if (len(header) < 2 or not re.fullmatch(r">_ OpenAI Codex \(v[\w.+-]+\)", header[0])
            or not same_directory(header[1], cwd)):
        return False
    # Tips and warnings below the header vary from run to run. A thread with
    # history always shows a user, agent or error marker.
    return not any(line.startswith(("›", "•", "■")) for line in header[2:])


def welcome_below_cursor(frame, cwd, model, expected):
    """A complete welcome pane split above its input permits waiting only."""
    x, rows, below = conversation(frame)
    start = next((i for i, line in enumerate(below) if line.lstrip().startswith("› ")), None)
    if start is None:
        return False
    end = start + 1
    while end < len(below) and below[end].strip():
        end += 1
    pane, status = rows + below[:end], below[end:]
    if not status_rows(status):
        return False
    intact = (end == start + 1 and below[start].strip() == "› Ask Codex to do anything"
              if expected is None else matches_echo(pane, expected))
    aligned = x, pane, status
    return (intact and welcome_page(aligned, cwd)
            and composer_status(aligned, model, expected) in (0, NOT_FOCUSED))


def input_status(pid, locks, lock, model, current, expected=None, replacement=None, *,
                 redraws=0, focus_wait=0, peers=None):
    deadline = time.monotonic() + focus_wait
    require_welcome = False
    rechecking = False
    while True:
        if not attached(pid) or codex_owner(lock) != pid:
            return NEW_THREAD_ACTIVE
        others = other_writers(pid, locks, lock.stem)
        # Resolving the other lock owners can take time. Recheck the target
        # before the final screen read, keeping that read close to the key.
        if not current() or (peers and (not attached(pid) or codex_owner(lock) != pid)):
            return NEW_THREAD_ACTIVE
        extra = others - {replacement["source"]} if replacement else others
        if extra and (peers is None or not extra.issubset(peers)):
            # Only the helper bound to this fresh /new may recheck a conflict.
            # Never adopt another writer while waiting for focus or after paste.
            if peers is None or peers or rechecking or expected is not None:
                return NEW_WRITER_TIMEOUT
            # UUIDv7 timestamps distinguish older writers from another /new
            # in this same directory. An equally recent writer is ambiguous.
            if any(sid[:13] >= lock.stem[:13] for sid in extra):
                return NEW_THREAD_ACTIVE
            frame = screen()
            if not welcome_page(frame, replacement["cwd"]):
                return NEW_WRITER_TIMEOUT
            if (composer_status(frame, model) != 0
                    or not status_rows(conversation(frame)[2])):
                return NEW_THREAD_ACTIVE
            peers.update(extra)
            rechecking = True
            time.sleep(0.15)
            continue
        # The outgoing lock can disappear between reads. Keep the directory
        # check for the rest of this wait, including an empty redraw.
        require_welcome = require_welcome or bool(others or peers)
        frame = screen(expected)
        if frame == (-1, [], []) and redraws:
            # Geometry changed during the read. Never accept a blank frame.
            redraws -= 1
        elif (replacement and time.monotonic() < deadline
              and welcome_below_cursor(frame, replacement.get("cwd"), model, expected)):
            # A redraw can park the cursor in the header. Re-read the actual
            # cursor and recheck the directory even if the old writer closes.
            require_welcome = True
        else:
            if require_welcome and not welcome_page(frame, replacement.get("cwd")):
                return NEW_WRITER_TIMEOUT
            status = composer_status(frame, model, expected)
            if status == 0:
                # A returned caret can be on the first line of a changed draft.
                if (rechecking or peers) and not status_rows(conversation(frame)[2]):
                    return NEW_COMPOSER_TIMEOUT
                return 0
            if status != NOT_FOCUSED or time.monotonic() >= deadline:
                return NEW_COMPOSER_TIMEOUT
            # Only the caret may have changed. A draft, menu or edited echo
            # cancels the wait even if the next frame would look idle again.
            _, rows, footer = conversation(frame)
            intact = (rows and rows[-1].strip() == "› Ask Codex to do anything"
                      if expected is None else matches_echo(rows, expected))
            if not intact or not status_rows(footer):
                return NEW_COMPOSER_TIMEOUT
            if not require_welcome and replacement and welcome_page(frame, replacement.get("cwd")):
                require_welcome = True
        rechecking = True
        time.sleep(0.1)


def submit(pid, locks, lock, model, text, current=lambda: True, *, replacement=None, focus_wait=0, peers=None):
    def failed(stage, code):
        # Numeric guard result only. Never log the terminal or the prompt.
        if os.environ.get("PIRTEN_GUARD_PROVIDER") and sys.stderr and not sys.stderr.isatty():
            print(f"pirten-check={stage}-{code}", file=sys.stderr, flush=True)
        return False

    def ready(expected=None):
        code = input_status(pid, locks, lock, model, current, expected, replacement,
                            redraws=2, focus_wait=focus_wait, peers=peers)
        return code == 0 or failed("paste" if expected is None else "enter", code)

    if not ready():
        return False
    send(pid, text)
    if not wait_for(lambda: composer(pid, model, text), 6):
        return failed("echo", HANDOFF_UNCONFIRMED)
    # Let Codex finish detecting a paste before sending Enter.
    time.sleep(0.25)
    if not ready(text):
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
                parts = [part.get("text", "").strip() for part in data.get("content", [])]
                text = "\n".join(part for part in parts if not re.match(
                    r"^(?:# AGENTS\.md instructions(?: for |\s*<INSTRUCTIONS>)|<environment_context>|<turn_aborted>|<subagent_notification>|<external_browser_tabs)", part
                )).strip()
                if not text and not any(part.get("type") == "input_image" for part in data.get("content", [])):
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

                return 0 if submit(pid, lock.parent, lock, model, prompt, current) else BUSY
        time.sleep(0.2)
    return BUSY


def unstarted(lock):
    """An empty composer also appears after a user has already sent a message."""
    for file in rollout_paths(lock.parent.parent, lock.stem):
        # 0.180 creates the file on the first turn. Allow clients that write
        # the session header earlier, but never a partial record or a turn.
        with file.open("rb") as stream:
            for line in stream:
                if not line.endswith(b"\n"):
                    return False
                try:
                    if json.loads(line).get("type") != "session_meta":
                        return False
                except (ValueError, AttributeError):
                    return False
    return True


def wait_for_replacement(pid, locks, lock, model, replacement=None, *, peers=None):
    # Codex 0.180 can keep the outgoing writer for 60 s after /new. If the
    # welcome page cannot be verified, wait for the old writer to close.
    deadline = time.monotonic() + 90
    reason = NEW_COMPOSER_TIMEOUT
    while time.monotonic() < deadline:
        status = input_status(pid, locks, lock, model, lambda: unstarted(lock), replacement=replacement, peers=peers)
        if peers or status in (NEW_THREAD_ACTIVE, 0):
            return status
        reason = status
        time.sleep(0.5)
    return reason


def finish_replacement(pid, locks, new_lock, model, prompt, question, marker=None, resume="", brief=None):
    # A host restart can kill the helper during the minute-long wait. Only
    # record the already identified writer. Never persist the prompt or keys.
    if marker:
        launch_lock = marker.parent / marker.name.split(".")[0] / "launch.lock"
        if resume:
            if marker.read_text(encoding="utf-8") != resume:
                return NEW_THREAD_ACTIVE
            owner = json.loads(resume)["owner"]
        else:
            owner = launch_lock.read_text(encoding="utf-8")
            if not owner.isdecimal():
                return NEW_THREAD_ACTIVE
            resume = json.dumps(dict(target=new_lock.stem, pid=pid, model=model, owner=owner,
                                     provider=os.environ["PIRTEN_GUARD_PROVIDER"],
                                     askBranch=bool(question), created=int(time.time() * 1000)))
            marker.write_text(resume, encoding="utf-8")
    # The optional branch query needs an exclusive writer for its second turn.
    replacement = None if question else brief
    # This set lives only for this target. A source PID alone never authorizes
    # shared input. Keep the original marker claim across paste and Enter.
    peers = set() if marker and replacement and replacement.get("cwd") else None
    reason = wait_for_replacement(pid, locks, new_lock, model, replacement, peers=peers)
    if marker:
        # Two workers may overlap during a hot reload. Only the one that
        # removes the original marker may proceed, even if the other dies.
        try:
            if marker.read_text(encoding="utf-8") != resume:
                return NEW_THREAD_ACTIVE
            marker.unlink()
        except FileNotFoundError:
            return NEW_THREAD_ACTIVE
    if reason:
        return reason

    def current():
        if not unstarted(new_lock):
            return False
        if marker and launch_lock.read_text(encoding="utf-8") != owner:
            return False
        if peers and "sourceBytes" in replacement:
            source = source_rollout(marker.parent.parent, replacement["source"])
            if not source or source.stat().st_size != replacement["sourceBytes"]:
                return False
        return True

    if not submit(pid, locks, new_lock, model, question or prompt, current,
                  replacement=replacement, focus_wait=5, peers=peers):
        return HANDOFF_UNCONFIRMED
    if not question:
        return 0
    return queued_handoff(pid, new_lock, model, question, prompt)


def resume_echoed(frame, command):
    """The composer holds exactly the command, with only status rows below it."""
    x, rows, footer = conversation(frame)
    if x < 0 or not rows:
        return False
    lines = rows + footer
    start = next((i for i in reversed(range(len(lines))) if lines[i].lstrip().startswith("› ")), None)
    if start is None:
        return False
    end = start + 1
    while end < len(lines) and lines[end].strip():
        end += 1
    typed = lines[start].lstrip()[2:] + "".join(lines[start + 1:end])
    return start < len(rows) <= end and "".join(typed.split()) == "".join(command.split()) and status_rows(lines[end:])


def picker_path(frame):
    """Read just the highlighted session directory, including narrow pane wraps."""
    x, rows, footer = conversation(frame)
    if x < 0:
        return None
    lines = [row.strip() for row in rows + footer if row.strip()]
    if sum(line.startswith("›") for line in lines) != 1:
        return None
    text = " ".join(lines)
    if "Working directory · resume" not in text or not re.search(
            r"enter continue · esc use session · ctrl\+c quit$", text):
        return None
    start = next(i for i, line in enumerate(lines) if line.startswith("›"))
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("2. ")), None)
    if end is None:
        return None
    # Join path fragments without inserting whitespace in a split component.
    option = "\n".join(lines[start:end])
    selected = re.fullmatch(r"›\s+1\.\s+Use\s+session\s+directory\s+\((.+)\)", option, re.S)
    return selected[1].replace("\n", "") if selected else None


def resume_picker(frame):
    return picker_path(frame) is not None


def picker_hint(line):
    """The key legend under a picker or an approval prompt."""
    text = line.strip().lower()
    return (re.search(r"\besc\b", text) is not None
            and ("·" in text or "|" in text or text.startswith("press ")))


def composer_block(frame, focused=True):
    """(lines above, composer lines) with () for an empty composer, or None when
    the frame does not show a composer. The block starts at the last prompt.
    focused=False also reads it while the cursor is away from the last line."""
    x, rows, footer = conversation(frame)
    if not rows or history_navigation(rows, footer) is not None:
        return None
    lines = rows + footer
    # A draft whose first line is empty leaves only the glyph on its prompt row.
    first = next((i for i in reversed(range(len(lines))) if lines[i] == "›" or lines[i].startswith("› ")), None)
    if first is None:
        return None
    # A draft may itself contain blank lines, so search for the status row.
    end = next((k for k in range(max(first + 1, len(rows)), len(lines)) if not lines[k].strip()
                and any(line.strip() for line in lines[k:]) and status_rows(lines[k:])), None)
    if end is not None and any(MODEL_STATUS.fullmatch(line.strip()) for line in lines[end:]):
        # Only a composer has the status row under it; pickers and popups do not.
        if focused and (x < 0 or first >= len(rows)):
            return None
    else:
        # A draft taller than the window pushes the model row off it and Codex
        # hides the cursor; only draft lines may then follow the prompt.
        if lines[first].strip() == "› Ask Codex to do anything":
            return lines[:first + 1], ()
        # A long picker has the same indented shape, but a key legend at its end.
        if any(picker_hint(line) for line in [line for line in lines[first + 1:] if line.strip()][-2:]):
            return None
        end = len(lines)
        while end > first + 1 and known_status_row(lines[end - 1]):
            end -= 1
        if len(lines) - first < max(3, min(8, len(lines) // 2)) or any(
                line.strip() and not line.startswith("  ") for line in lines[first + 1:end]):
            return None
    if lines[first].strip() == "› Ask Codex to do anything":
        return lines[:first + 1], ()
    if any(line.startswith(("›", "•", "■")) for line in lines[first + 1:end]):
        return None
    return lines[:first + 1], tuple(lines[first:end])


def draft_block(frame, stopped=True, verified=False):
    """The composer's visible lines while they hold unsent input, or None."""
    found = composer_block(frame)
    if not found or not draft_text(found[1]):
        return None
    # A long draft can push the error away from a pinned writer.
    if stopped and not verified and not error_visible(found[0]):
        return None
    return found[1]


def compact(block):
    """A composer's text without the prompt glyph, scroll marks, wrapping or spaces."""
    texts = (line.strip().lstrip("›").rstrip("↑↓") for line in block or ())
    return "".join("".join(texts).split())


def draft_text(block):
    """compact() without the joins."""
    return compact(block).replace(BREAK, "")


def scrolled(view):
    """A composer that hides part of its text marks its first or last visible row."""
    return any(line.rstrip().endswith(("↑", "↓")) for line in view or ())


def same_text(view, before):
    """The same draft. A tall composer shows only a window of it, which may come
    back scrolled differently."""
    first, second = draft_text(view), draft_text(before)
    if not first or not second:
        return False
    return first == second or ((scrolled(view) or scrolled(before))
                               and (first.endswith(second) or second.endswith(first)))


def overlap_join(first, second):
    """first and then second, which repeats the text where they meet, or None.
    Only a few shared characters could be chance."""
    for size in range(min(len(first), len(second)), min(12, len(second)) - 1, -1):
        if size and first.endswith(second[:size]):
            return first + second[size:]
    return None


def composer_view(focused=True):
    """The composer whether empty or not, for reading it between key presses."""
    found = composer_block(screen(), focused)
    return found[1] if found else None


def settled_view(focused=True):
    previous = object()
    for _ in range(20):
        time.sleep(0.06)
        view = composer_view(focused)
        if view is not None and view == previous:
            return view
        previous = view
    return None


def next_view(previous, focused=True):
    """The composer once a key has visibly changed it; Codex redraws late."""
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        view = settled_view(focused)
        if view is not None and view != previous:
            return view
    return None


def draft_start():
    """The composer once the cursor has reached the first character of the draft."""
    previous = None
    for _ in range(40):
        time.sleep(0.06)
        frame = screen()
        _, rows, _ = conversation(frame)
        found = composer_block(frame, focused=False)
        # The cursor row is the prompt row, with nothing scrolled off above it.
        there = found and rows and rows[-1] == found[0][-1] and not rows[-1].endswith("↑")
        view = found[1] if there else None
        if view and view == previous:
            return view
        previous = view
    return None


def draft_end():
    """The composer once the cursor has reached the last character of the draft."""
    previous = None
    for _ in range(40):
        time.sleep(0.06)
        frame = screen()
        _, _, below = conversation(frame)
        found = composer_block(frame, focused=False)
        # Only status rows follow the caret there. A status line unknown here
        # fails this, and would also hide the composer once it is empty.
        view = found[1] if found and status_rows(below) else None
        if view and view == previous:
            return view
        previous = view
    return None


def read_draft(pid, head, tail):
    """The whole draft, from the views of its start and its end, or also the
    views between them when those two do not meet. None if they do not add up.
    The caller puts the cursor back at the end."""
    joined = overlap_join(draft_text(head), draft_text(tail))
    if joined is not None:
        return joined
    draft_keys(pid, (LINE_START,) * 200)
    view = draft_start()
    text = draft_text(view)
    # A few logical lines at a time, so that neighbouring views share text.
    for _ in range(200):
        if not view or view == tail:
            break
        draft_keys(pid, (LINE_END,) * max(1, len(head) // 4))
        view = settled_view(False)
        text = view and overlap_join(text, draft_text(view))
        if not text:
            break
        joined = overlap_join(text, draft_text(tail))
        if joined is not None:
            return joined
    return None


def cut_draft(pid, seen):
    """Move the whole composer into Codex's own cut buffer, starting from the
    view with the cursor at the end. The buffer keeps pasted blocks and images
    and survives /resume, but holds one line, so extra lines are joined with
    BREAK. True once the composer is empty. False leaves the draft in the
    composer; None may have left part of it only in the buffer."""
    held = False  # the buffer may hold text that the composer does not show
    try:
        for _ in range(400):
            if not seen:
                return False
            press(pid, CUT_LINE)
            held = True
            if not drain(pid):
                raise RuntimeError("codex-busy")
            left = next_view(seen)
            if left is None:
                left = next_view(seen)  # a slow redraw, not yet "nothing was cut"
            if left == ():
                return True
            unreadable = left is None
            if unreadable:
                left = composer_view(False)
                if left == seen:
                    return False  # nothing was cut
            # More lines remain: put this one back. Home keeps anything typed
            # meanwhile behind it, where the comparison below finds it. An empty
            # last line only lost its break.
            empty_line = left is not None and draft_text(left) == draft_text(seen)
            press(pid, PASTE_CUT if empty_line else HOME + PASTE_CUT + END, restoring=True)
            held = False  # written: even a late Codex pastes it back, never twice
            if not drain(pid) or not wait_for(lambda: same_text(composer_view(), seen), 3):
                return False if draft_text(seen)[-20:] in draft_text(composer_view(False)) else None
            if unreadable:
                return False
            draft_keys(pid, JOIN_LINE + ((0xE7, BREAK, 0),) + END)
            joined = next_view(seen)
            if not same_text(joined, seen):
                return False
            seen = joined
        return False
    except Exception:
        if held:
            try:
                # If Codex is behind, the paste queues after the cut and undoes it.
                view = composer_view(False) if drain(pid, 3) else ()
                if view is not None and draft_text(seen)[-20:] not in draft_text(view):
                    press(pid, PASTE_CUT, restoring=True)
            except (RuntimeError, OSError):
                pass
        raise


def undo_to(pid, original):
    """Codex's composer undo brings back the draft as it was, line breaks and
    pasted blocks included, while this composer holds the history of the move."""
    start = view = composer_view(False)
    steps = 0
    while view != original and steps < 80:  # Codex keeps 64 steps
        draft_keys(pid, UNDO, restoring=True)
        changed = next_view(view, False)
        if changed is None:
            break
        view, steps = changed, steps + 1
    if view == original:
        return True
    if steps:
        draft_keys(pid, REDO * steps, restoring=True)  # back to where it started
        wait_for(lambda: composer_view(False) == start, 3)
    return False


def erase_command(pid, rest):
    """Delete the /resume command this helper typed, keeping what was typed
    after it. Codex may treat the command name as one character: read back."""
    draft_keys(pid, (LINE_START,) * 200, restoring=True)
    view = settled_view(False)
    for _ in range(40):
        extra = len(draft_text(view)) - len(rest)
        if view is None or extra <= 0:
            break
        draft_keys(pid, (DELETE,) * max(1, extra - 8), restoring=True)
        view = next_view(view, False)
    return view


def put_back(pid, tail, command="", *, undo=True):
    """After the cut, put the draft back into the composer on screen. Only keys
    that leave the cut buffer alone, even when delivery is cancelled, and never
    Enter. True once the draft shows again."""
    # Keys go wherever the focus is: wait for a composer that has the caret,
    # not a picker or the sidebar.
    drain(pid)
    found = wait_for(lambda: composer_block(screen(command or None)), 10)
    if not found:
        return False
    view = found[1]
    typed, echo = draft_text(view), "".join(command.split())
    # Undo also restores line breaks, but only while nobody else edited here, and
    # not for a draft so tall that the move outgrew Codex's undo history.
    if undo and len(tail) > 1 and not scrolled(tail) and typed in ("", echo) and undo_to(pid, tail):
        return True
    view = composer_view(False)
    erased = bool(echo) and draft_text(view).startswith(echo)
    if erased:
        view = erase_command(pid, draft_text(view)[len(echo):])
    if view is None:
        return False
    # Other text may be there by now: the draft goes in front of it.
    draft_keys(pid, ((LINE_START,) * 200 if view else ()) + PASTE_CUT, restoring=True)
    shown = next_view(view, False)
    if not shown or draft_text(tail)[-20:] not in draft_text(shown):
        return False
    if view:
        # Keys typed after the command continue the draft; other text stays apart.
        draft_keys(pid, (() if erased else NEW_LINE) + (LINE_END,) * 200, restoring=True)
    return True


def popup_open(frame):
    """A completion popup above the composer would take the Enter."""
    found = composer_block(frame)
    above = [line for line in found[0][:-1] if line.strip()][-2:] if found else []
    return any(re.search(r"\besc close\b", line) for line in above)


def deliver_draft(pid, tail, expected, command):
    """Paste the moved draft into the new thread, and press Enter only while the
    composer shows exactly that draft. Returns the failed check, if any."""
    if not wait_for(lambda: composer_view() == (), 15):
        # Someone is typing in the new thread. Its history is not ours to undo.
        return "02" if put_back(pid, tail, undo=False) else "04"
    draft_keys(pid, PASTE_CUT, restoring=True)
    pasted = next_view(())
    if not pasted or draft_text(tail)[-20:] not in draft_text(pasted):
        return "04"
    if expected is None or draft_text(pasted) != expected:
        return "03"
    if scrolled(pasted):
        # Sent only if the whole composer shows it: Home must not scroll it.
        draft_keys(pid, HOME)
        start = draft_start()
        draft_keys(pid, END)
        if start != pasted:
            return "03"
    # A slash or shell command is not a message: move it, but never run it.
    if command or delivery_cancelled():
        return None
    send(pid, " ")  # closes a file or skill popup that would take the Enter

    def rows(view):  # the added space can only wrap onto a blank row
        view = list(view)
        while view and not view[-1].strip():
            view.pop()
        return view

    for _ in range(2):
        # An unread key would change the draft under the Enter.
        if not drain(pid):
            break
        time.sleep(0.25)  # Codex must finish detecting a paste, as in submit()
        settled_view()
        frame = screen()  # read again right before each Enter
        found = composer_block(frame)
        if delivery_cancelled() or not found or rows(found[1]) != rows(pasted) or popup_open(frame):
            break
        send(pid, "\r")
        if drain(pid) and wait_for(lambda: composer_view() == (), 5):
            break
    return None


def carry_draft(pid, locks, model, successor, current, source, *, daemon=None, brief=None, cut_file=None):
    """Switch with unsent input in the composer and send it in the new thread."""
    def switch_view(claimed=False):
        return resume_successor(pid, locks, model, successor, current, source,
                                daemon=daemon, brief=brief, claimed=claimed)

    started = since = time.monotonic()
    seen = unreadable = None
    while True:
        if delivery_cancelled() or not current():
            return CHANGED
        frame = screen()
        # A /new page opened meanwhile holds a different request. Leave it.
        welcome = bool(brief) and welcome_page(frame, brief.get("cwd"))
        block = None if welcome else draft_block(frame, verified=True)
        empty = (not block and not welcome
                 and composer_status(frame, model, check_error=True, verified=True) == 0)
        # A picker or an unknown status line is left alone, and the background
        # path does not wait for it.
        if block or empty:
            unreadable = None
        elif unreadable is None:
            unreadable = time.monotonic()
        elif time.monotonic() - unreadable >= UNREADABLE:
            return NOT_EMPTY
        if block != seen:
            seen, since = block, time.monotonic()
        # Never take text away while it is being typed.
        elif block and time.monotonic() - since >= DRAFT_IDLE:
            break
        elif empty and time.monotonic() - since >= 2:
            return switch_view()
        if time.monotonic() - started > 600:
            return NOT_EMPTY
        time.sleep(0.2)
    needs_identity = daemon or shared_process(pid, locks, source)
    if needs_identity and not (brief and brief.get("cwd") and shared_frame(screen(), locks.parent, brief)):
        return BACKGROUND
    if draft_block(screen(), verified=True) != seen or not current():
        return NOT_EMPTY
    if not claim_typing():
        return CHANGED

    def report(check):
        # A fixed code, never the draft.
        print("pirten-check=draft-" + check, file=sys.stderr, flush=True)

    # Read both ends before changing anything: the real first line decides
    # whether this is a command, and a tall composer shows only part of it.
    draft_keys(pid, (LINE_START,) * 200)
    head = draft_start()
    draft_keys(pid, (LINE_END,) * 200)
    tail = draft_end()
    if not head or not tail:
        return NOT_EMPTY  # only the cursor moved
    expected = read_draft(pid, head, tail)
    draft_keys(pid, (LINE_END,) * 200)
    if not wait_for(lambda: draft_end() == tail, 3):
        return NOT_EMPTY
    # The marker tells the delivery side that the draft may only be in the cut
    # buffer. It goes once the draft shows in a composer again or was sent.
    if cut_file:
        cut_file.write_bytes(b"")

    def clear_marker():
        if cut_file:
            try:
                cut_file.unlink(missing_ok=True)
            except OSError:
                pass

    def shown():
        # Keys still unread could empty what the screen shows now.
        try:
            return drain(pid, 3) and draft_text(tail)[-20:] in draft_text(composer_view(False))
        except OSError:
            return False

    try:
        moved = cut_draft(pid, tail)
    except Exception:
        if shown():
            clear_marker()  # everything is still in the composer
        raise
    if not moved:
        if moved is False:
            clear_marker()
        report("01" if moved is False else "04")
        return HANDOFF_UNCONFIRMED

    def restore():
        # Only into the composer the draft came from.
        try:
            same = not needs_identity or wait_for(lambda: shared_frame(screen(), locks.parent, brief), 3)
            if same and put_back(pid, tail, "/resume " + successor):
                clear_marker()
                return True
        except (RuntimeError, OSError):
            pass
        return False

    try:
        status = switch_view(claimed=True)
    except Exception:
        restore()
        raise
    if status:
        if not restore():
            report("04")
        return status
    try:
        check = deliver_draft(pid, tail, expected, draft_text(head).startswith(("/", "!")))
    except (RuntimeError, OSError):
        check = None if shown() else "04"  # the switch itself worked
    if check != "04":
        clear_marker()
    if check:
        report(check)
    return 0


def codex_pids():
    """List local Codex processes, including TUIs that own no rollout files."""
    tasklist = Path(os.environ["SystemRoot"]) / "System32" / "tasklist.exe"
    try:
        rows = subprocess.run([str(tasklist), "/fi", "imagename eq codex.exe", "/fo", "csv", "/nh"],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              creationflags=subprocess.CREATE_NO_WINDOW, timeout=5, check=True)
    except (OSError, subprocess.SubprocessError):
        return []
    return [int(row[1]) for row in csv.reader(rows.stdout.decode("ascii", "ignore").splitlines())
            if len(row) >= 2 and row[0].lower() == "codex.exe" and row[1].isdigit()]


def status_path(value):
    # The state index uses extended paths. The TUI abbreviates the home directory.
    path = value.replace("/", "\\").removeprefix("\\\\?\\")
    if path == "~" or path.startswith("~\\"):
        path = str(Path.home()) + path[1:]
    return os.path.normcase(os.path.normpath(path))


def visible_name(name):
    # The handoff itself can be the title. The TUI clips its tail but keeps
    # the preceding thread's full ID. Never guess from a shortened ID.
    text = "".join(name.split())
    tag = re.match(r"^【Pirten自动接续(" + UUID.pattern + r")】", text)
    return tag[0] if tag else text


def shared_frame(frame, home, brief):
    """Match only the active pane's status line, never prose, a draft or a sidebar."""
    _, _, footer = conversation(frame)
    parts = []
    for row in footer:
        text = row.strip()
        if text.startswith(("← for agents", "? for shortcuts", "⚠")):
            break
        if text:
            parts.append(text)
    # A wrapped status field can lose a space or be split in the middle of a word.
    fields = [field.strip() for field in "".join(parts).split("·")]
    # After subagents ran, the main view ends with its agent label. Another
    # label means a subagent is on screen, which stays a mismatch.
    if len(fields) > 1 and re.fullmatch(r"Main ?\[[\w-]+\]", fields[-1]):
        fields.pop()
    sid = brief["source"]
    cwd = status_path(brief["cwd"])
    paths = [field for field in fields
             if PureWindowsPath(field).is_absolute() or field.startswith(("~\\", "~/")) or field == "~"]
    if any(status_path(field) != cwd for field in paths):
        return False
    ids = [field for field in fields if UUID.fullmatch(field)]
    if ids:
        return ids == [sid]
    if len(fields) < 3 or status_path(fields[-2]) != cwd:
        return False
    label = visible_name(fields[-1])
    if not label:
        return False
    # A daemon may own several threads in the same project. A name match
    # must be unique across them, even if only one console was readable.
    index = home / "state_5.sqlite"
    try:
        with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True, timeout=0.25)) as db:
            rows = db.execute("SELECT id, name, cwd FROM threads WHERE archived=0 AND name IS NOT NULL")
            matches = {tid for tid, name, path in rows if path and visible_name(name) == label
                       and status_path(path) == cwd}
            if sid not in matches:
                return False
            # Closed threads retain their title in the index. Only another open
            # writer can make this status line ambiguous. Unknown I/O fails closed.
            for peer in matches - {sid}:
                if not UUID.fullmatch(peer):
                    return False
                try:
                    (home / "thread-writer-locks" / (peer + ".lock")).stat()
                except FileNotFoundError:
                    continue
                return False
            return True
    except (OSError, ValueError, sqlite3.Error):
        return False


def shared_console(home, brief):
    # Reading a console is temporary. Only an unambiguous match can ever
    # advance to the normal draft, focus, cancellation and key checks.
    match = None
    for pid in codex_pids():
        if not kernel.AttachConsole(pid):
            continue
        try:
            if attached(pid) and shared_frame(screen(), home, brief):
                if match is not None:
                    return None
                match = pid
        except ConsoleError:
            continue
        finally:
            kernel.FreeConsole()
    return match


def picker_directory_matches(frame, cwd):
    shown = picker_path(frame)
    return bool(shown) and status_path(shown) == status_path(cwd)


def resume_successor(pid, locks, model, successor, current, source=None, *, daemon=None, brief=None,
                     claimed=False):
    """Show the prepared thread in this window. Codex then runs its queued handoff."""
    target = locks / (successor + ".lock")
    owner = codex_owner(target)
    if owner:
        return 0 if not daemon and owner == pid else NEW_THREAD_ACTIVE

    def source_frame(expected=None):
        # Resolve slow file ownership checks before the last read of the prompt.
        needs_identity = daemon or (source and shared_process(pid, locks, source))
        frame = screen(expected)
        if not needs_identity:
            return frame
        if not brief or not brief.get("cwd") or not shared_frame(frame, locks.parent, brief):
            return None
        # The local index can briefly be locked. A draft or tab switch during
        # the lookup invalidates the frame that was just verified.
        latest = screen(expected)
        return latest if conversation(latest) == conversation(frame) else None

    if delivery_cancelled() or not current():
        return CHANGED
    frame = source_frame()
    if frame is None:
        return BACKGROUND
    status = composer_status(frame, model, check_error=True, verified=bool(source))
    if status:
        return status
    if delivery_cancelled() or (not claimed and not claim_typing()):
        return CHANGED
    command = "/resume " + successor
    send(pid, command)
    def echoed():
        if delivery_cancelled() or not attached(pid):
            return CHANGED
        return resume_echoed(screen(command), command)

    if wait_for(echoed, 30) is not True:
        return HANDOFF_UNCONFIRMED
    time.sleep(0.25)
    if not current():
        return HANDOFF_UNCONFIRMED
    echo = source_frame(command)
    if echo is None or not resume_echoed(echo, command) or delivery_cancelled():
        return HANDOFF_UNCONFIRMED
    send(pid, "\r")
    confirmed = False

    def loaded():
        nonlocal confirmed
        if codex_owner(target) == (daemon or pid):
            return True
        if delivery_cancelled():
            return CHANGED
        if not confirmed and attached(pid) and resume_picker(screen()):
            time.sleep(0.15)
            needs_directory = source or daemon
            if not current():
                return CHANGED
            choice = screen()
            if needs_directory:
                if not brief or not brief.get("cwd") or not picker_directory_matches(choice, brief["cwd"]):
                    return HANDOFF_UNCONFIRMED
            if resume_picker(choice) and not delivery_cancelled():
                send(pid, "\r")
                confirmed = True
        return None

    result = wait_for(loaded, 30)
    return 0 if result is True else result or RESUME_UNCONFIRMED


def claim_typing():
    """Only one helper may type. A missing marker means another already did."""
    global typing_claimed
    typing_claimed = True
    marker = os.environ.get("PIRTEN_GUARD_UNSENT")
    if not marker:
        return True
    try:
        os.unlink(marker)
    except FileNotFoundError:
        return False
    return True


def switch(pid, locks, model, prompt, still_current=lambda: True, *, question=None, brief=None, marker=None):
    before = set(locks.glob("*.lock"))
    if not still_current():
        return CHANGED
    # Resolving the writer can take time. The user may have focused the
    # sidebar or started a draft since the last stable frame.
    shared = brief is not None and shared_process(pid, locks, brief["source"])
    if brief is not None and not still_current():
        return CHANGED
    status = target_status(screen(), model, shared, False, verified=bool(brief and brief.get("stoppedAt")))
    if status:
        return status
    if not claim_typing():
        return CHANGED
    send(pid, "/new")
    if not wait_for(lambda: composer(pid, model, "/new"), 5):
        return NEW_ECHO_TIMEOUT
    if brief is not None and shared_process(pid, locks, brief["source"]):
        return NEW_ECHO_CHANGED
    if not still_current() or not composer(pid, model, "/new"):
        return NEW_ECHO_CHANGED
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
            if brief is not None and shared_process(pid, locks, brief["source"]):
                return None
            if attached(pid) and current_worktree_selected(screen()):
                send(pid, "\r")
                confirmed = True
        return None

    new_lock = wait_for(new_thread, 20)
    if not new_lock:
        return NEW_THREAD_TIMEOUT
    return finish_replacement(pid, locks, new_lock, model, prompt, question, marker, brief=brief)


def rollout_paths(home, sid):
    created = datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
    folder = home / "sessions" / created.strftime("%Y/%m/%d")
    return folder.glob("rollout-*-" + sid + ".jsonl")


def source_rollout(home, sid):
    """Locate the writer locally without publishing the raw log path in brief.json."""
    if not UUID.fullmatch(sid):
        return None
    paths = list(rollout_paths(home, sid))
    return paths[0] if len(paths) == 1 else None


def default_route_matches(home, model):
    """A /new can reload the configured route even if the old CLI used -m."""
    try:
        import tomllib
        config = tomllib.loads((home / "config.toml").read_text(encoding="utf-8-sig"))
    except (ImportError, OSError, ValueError):
        # The independent tab passes both model and provider explicitly.
        return False
    profile = {}
    if "profile" in config:
        name = config["profile"]
        profiles = config.get("profiles")
        if not isinstance(name, str) or not isinstance(profiles, dict):
            return False
        profile = profiles.get(name)
        if not isinstance(profile, dict):
            return False
    return (profile.get("model", config.get("model")) == model
            and profile.get("model_provider", config.get("model_provider")) == "magpie")


def report_frame(pid, model, reason):
    """Report only shape and a fixed reason. A PID permits waiting, never typing."""
    try:
        frame = screen()
    except OSError:
        return
    x, above, below = frame
    _, rows, footer = conversation(frame)
    shape = "pirten-frame=%d,%d,%d" % (x, len(above), len(below))
    # This is a fresh read. Do not extend the wait for a changed view, draft,
    # ambiguous owner, or a generic background result (e.g. a route change).
    if (reason in (NOT_FOCUSED, BACKGROUND) and rows
            and rows[-1].strip() == "› Ask Codex to do anything" and error_visible(rows)
            and not any(line.lstrip().startswith("›") for line in footer)
            and composer_status(frame, model, check_error=True) == NOT_FOCUSED):
        if history_navigation(rows, footer) is not None:
            cause = "history"
        elif not status_rows(footer):
            cause = "footer"
        elif x < 0:
            cause = "hidden"
        else:
            cause = "caret"
        shape += " %s %d" % (cause, pid)
    print(shape, file=sys.stderr, flush=True)


def compact_console(job, confirm):
    """One guarded action in an exclusive Codex TUI. No global keyboard input."""
    sid = job["id"]
    home = Path(os.environ["CODEX_HOME"])
    rollout = Path(job["file"])
    if (not UUID.fullmatch(sid) or not rollout.is_relative_to(home / "sessions")
            or not rollout.name.endswith("-" + sid + ".jsonl")):
        return UNAVAILABLE
    locks = home / "thread-writer-locks"
    lock = locks / (sid + ".lock")
    pid = codex_owner(lock)
    if not pid or codex_owner(rollout) != pid or (job.get("owner") and job["owner"] != pid):
        return UNAVAILABLE
    text = job["text"]
    if text != "/compact" and (not text.startswith("【星驰 压缩后继续】") or any(c in text for c in "\r\n\0")):
        return BUSY
    kernel.FreeConsole()
    if not kernel.AttachConsole(pid):
        return UNAVAILABLE
    try:
        version = rollout_version(rollout)
        def current():
            return (attached(pid) and codex_owner(lock) == pid and codex_owner(rollout) == pid
                    and rollout_version(rollout) == version and version[0] == job["bytes"])

        def ready(expected=None):
            if not current() or other_writers(pid, locks, sid) or not current():
                return False
            frame = screen(expected)
            return composer_status(frame, job["model"], expected, check_error=not expected and text == "/compact") == 0

        if not ready() or not confirm("ready", pid) or not ready():
            return BUSY
        send(pid, text)
        if not wait_for(lambda: composer(pid, job["model"], text), 5):
            return HANDOFF_UNCONFIRMED
        time.sleep(0.25)
        if not ready(text) or not confirm("confirm", pid) or not ready(text):
            return HANDOFF_UNCONFIRMED
        send(pid, "\r")
        return 0
    finally:
        kernel.FreeConsole()


def confirm_action(stage, pid):
    # A stopped Magpie host closes the input pipe. Never press Enter on EOF.
    print(stage, pid, flush=True)
    return sys.stdin.buffer.readline().strip() == b"ok"


def main(saved, model, prompt, question=None):
    sid, separator, key = saved.parent.name.partition(".")
    if separator and not re.fullmatch(r"[0-9a-f]{24}", key):
        return BUSY
    if not UUID.fullmatch(sid) or saved.name != "brief.json" or saved.parents[1].name != "pirten-handoff":
        return BUSY
    if any(c in prompt for c in "\r\n\x00"):
        return BUSY
    if question is not None and question != "查询当前git分支":
        return BUSY
    brief = json.loads(saved.read_text(encoding="utf-8"))
    title = brief.get("handoffTitle")
    xingchi = bool(brief.get("xingchiProvider"))
    tag = "【星驰 自动接续 " if xingchi else "【Pirten 自动接续 "
    prefix = (title + " " if title else "") + tag + sid + "】"
    if brief["source"] != sid or not prompt.startswith(prefix):
        return BUSY
    # A Xingchi handoff can only open the exact thread already prepared by Codex.
    successor = os.environ.get("PIRTEN_GUARD_SUCCESSOR")
    if xingchi and (not successor or question or brief["xingchiProvider"] != os.environ.get("PIRTEN_GUARD_PROVIDER")):
        return BUSY
    locks = saved.parents[2] / "thread-writer-locks"
    rollout = source_rollout(saved.parents[2], sid)
    if not rollout:
        return UNAVAILABLE
    version = rollout_version(rollout)
    if brief.get("sourceBytes", version[0]) != version[0]:
        return CHANGED
    marker = saved.parents[1] / (sid + ".waiting.json")
    resume = os.environ.get("PIRTEN_GUARD_RESUME")
    if successor and (not UUID.fullmatch(successor) or successor == sid or resume):
        return BUSY
    daemon = None
    if resume:
        pending = json.loads(resume)
        target = pending["target"]
        if (not UUID.fullmatch(target) or target == sid or pending["model"] != model
                or pending["provider"] != os.environ.get("PIRTEN_GUARD_PROVIDER")
                or not 0 <= time.time() * 1000 - pending["created"] <= 180000
                or saved.with_name("launch.lock").read_text(encoding="utf-8") != pending["owner"]):
            return NEW_THREAD_ACTIVE
        pid = pending["pid"]
        new_lock = locks / (target + ".lock")
        if codex_owner(new_lock) != pid or not unstarted(new_lock):
            return NEW_THREAD_ACTIVE
    else:
        pid = codex_owner(rollout)
        if not pid or codex_owner(locks / (sid + ".lock")) != pid:
            return UNAVAILABLE
        if not os.environ.get("PIRTEN_GUARD_PROVIDER"):
            marker = None
    kernel.FreeConsole()
    if not resume and os.environ.get("PIRTEN_GUARD_SHARED") == "1":
        if not successor:
            return BUSY
        daemon = pid
    elif not kernel.AttachConsole(pid):
        error = ct.get_last_error()
        # Session metadata records the original client. A CLI thread later
        # reopened via the daemon has a writer with no console (invalid handle).
        if error != 6 or not successor:
            return UNAVAILABLE if error in (5, 87) else ATTACH_RETRY
        daemon = pid
    if daemon:
        if not brief.get("cwd"):
            return BUSY
        pid = shared_console(locks.parent, brief)
        if not pid:
            return BACKGROUND
        if not kernel.AttachConsole(pid):
            return ATTACH_RETRY
    try:
        pinned = os.environ.get("PIRTEN_GUARD_PID")
        if not resume and pinned and str(pid) != pinned:
            return CHANGED
        if resume:
            return finish_replacement(pid, locks, new_lock, model, prompt, question, marker, resume, brief)

        def still_current():
            return (
                attached(pid)
                and codex_owner(locks / (sid + ".lock")) == (daemon or pid)
                and codex_owner(rollout) == (daemon or pid)
                and rollout_version(rollout) == version
            )

        if successor:
            # A shared terminal owns the console while the daemon owns the files.
            try:
                reason = wait_for_composer(pid, model, rollout, version, verified=True)
            except ConsoleError as exc:
                return io_failure(exc.stage, exc.code, before_input=True)
            # A draft taller than the window reads as unfocused or unknown.
            if not xingchi and (reason == NOT_EMPTY or (reason in (NOT_FOCUSED, LAYOUT) and draft_block(screen(), verified=True))):
                status = carry_draft(pid, locks, model, successor, still_current, sid, daemon=daemon, brief=brief,
                                     cut_file=saved.with_name("draft.cut"))
                if status == NOT_EMPTY:
                    report_frame(pid, model, status)
                return status
            if reason:
                report_frame(pid, model, reason)
                return reason
            return resume_successor(pid, locks, model, successor, still_current, sid, daemon=daemon, brief=brief)

        same_route = default_route_matches(saved.parents[2], model)
        try:
            reason = prepare_handoff(pid, locks, model, rollout, version, brief, still_current)
        except ConsoleError as exc:
            return io_failure(exc.stage, exc.code, before_input=True)
        if reason:
            report_frame(pid, model, reason)
            return reason
        # Check the source and any draft first. Do not consume launch.unsent:
        # launchHandoff must revalidate the source and claim it for the tab.
        if not same_route:
            return BACKGROUND
        return switch(pid, locks, model, prompt, still_current, question=question, brief=brief, marker=marker)
    finally:
        kernel.FreeConsole()


if __name__ == "__main__":
    question = sys.argv[4] if len(sys.argv) > 4 else None
    try:
        if len(sys.argv) == 1 and os.environ.get("PIRTEN_GUARD_COMPACT") == "1":
            status = compact_console(json.loads(sys.stdin.buffer.readline()), confirm_action)
        else:
            status = main(Path(sys.argv[1]), sys.argv[2], sys.argv[3], question)
    except ConsoleError as exc:
        status = io_failure(exc.stage, exc.code, before_input=not typing_claimed)
    except RuntimeError:
        # Codex closed or took only part of the input, after the first key.
        status = HANDOFF_UNCONFIRMED
    except OSError as exc:
        status = io_failure("file", getattr(exc, "winerror", None) or 0)
    sys.exit(status)
