#!/usr/bin/env python3
"""macOS terminal handoff controller and optional stdlib PTY guard for Codex CLI."""

import codecs
import errno
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import termios
import threading
import time
import tty
import unicodedata
from datetime import datetime
from pathlib import Path

UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}")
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
SESSION_LIMIT = re.compile(
    r"(?:(?:累计调用(?:次数)?(?:已达到?|达到)?|当前会话已达到?)(?:95|100|140)次(?:调用)?"
    r"|(?:本|单|当前)会话(?:助手轮数)?(?:已达到?|达到)?(?:80|100|130)轮"
    r"|上下文(?:已接近|已达到或接近|已达到?|达到)(?:250K|400K|1M))上限[,。.]"
    r"(?:请|建议|可(?:以)?)(?:直接)?(?:(?:整理|生成|保存|完成|使用)?交接(?:摘要|文档|模板)?(?:后|并)?[,、]?)?"
    r"(?:新开|新建|在新|到新|开启新)(?:一个)?(?:会话|对话)(?:中|里)?(?:继续|接续|续接)"
)
CHANGED = 24
NOT_FOCUSED = 25
BACKGROUND = 28  # source still open, no keystrokes sent, use an independent tab
ATTACH_RETRY = 29
DIVIDERS = "│┃║▏▕"
SIDEBAR_HINT = "ctrl+x a focus Command Center"
IO_STAGES = {"output": 1, "geometry": 2, "read": 3, "input": 4, "write": 5, "file": 6, "cursor": 7}
CLI_ORIGINATORS = ("codex-tui", "codex_cli_rs")
EXTRA_BIN_DIRS = ("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/usr/sbin")

_ACTIVE_BACKEND = None


class ConsoleError(OSError):
    def __init__(self, stage, code):
        super().__init__(code, stage)
        self.stage = stage
        self.code = code


def io_failure(stage, code, before_input=False):
    if sys.stderr and not sys.stderr.isatty():
        try:
            print("pirten-errno=" + str(abs(int(code)) & 0xffffffff), file=sys.stderr, flush=True)
        except OSError:
            pass
    return (40 if before_input else 30) + IO_STAGES[stage]


def report_terminal_hint(name):
    if name and sys.stderr and not sys.stderr.isatty():
        try:
            print("pirten-term=" + name, file=sys.stderr, flush=True)
        except OSError:
            pass


def find_executable(name):
    found = shutil.which(name)
    if found:
        return found
    for directory in EXTRA_BIN_DIRS:
        candidate = os.path.join(directory, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def codex_home_dir():
    return Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))


def socket_dir(home=None):
    return (home or codex_home_dir()) / "pirten-handoff" / ".tty"


def socket_path_for(pid, home=None):
    return socket_dir(home) / f"{pid}.sock"


# ---------------------------------------------------------------------------
# Pure-Python VT100 / ANSI Virtual Screen (for PtyGuard and --wrap / new_tab)
# ---------------------------------------------------------------------------


def _char_width(ch):
    if unicodedata.combining(ch):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


def _new_grid(rows, cols):
    return [[" "] * cols for _ in range(rows)]


class VirtualScreen:
    """Passive VT100/ANSI screen state tracker matching Codex TUI output."""

    def __init__(self, cols=120, rows=40):
        self.cols = max(20, int(cols))
        self.rows = max(5, int(rows))
        self.grid = _new_grid(self.rows, self.cols)
        self.alt_grid = None
        self.saved_primary = None
        self.cx = 0
        self.cy = 0
        self.visible = True
        self.pending_wrap = False
        self.scroll_top = 0
        self.scroll_bottom = self.rows - 1
        self.saved_cursor = (0, 0)
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._state = "normal"
        self._buf = []

    def resize(self, cols, rows):
        cols = max(20, int(cols))
        rows = max(5, int(rows))
        if cols == self.cols and rows == self.rows:
            return

        def _resize_grid(old):
            new = _new_grid(rows, cols)
            for r in range(min(rows, len(old))):
                line = old[r]
                limit = min(cols, len(line))
                new[r][:limit] = line[:limit]
                if limit > 0 and new[r][limit - 1] == "" and limit == cols:
                    new[r][limit - 1] = " "
            return new

        self.grid = _resize_grid(self.grid)
        if self.alt_grid is not None:
            self.alt_grid = _resize_grid(self.alt_grid)
        self.cols = cols
        self.rows = rows
        self.cx = min(self.cx, cols - 1)
        self.cy = min(self.cy, rows - 1)
        self.scroll_top = 0
        self.scroll_bottom = rows - 1
        self.pending_wrap = False

    def feed(self, data):
        text = self._decoder.decode(data) if isinstance(data, (bytes, bytearray)) else str(data)
        for ch in text:
            self._process(ch)

    def _process(self, ch):
        state = self._state
        if state == "normal":
            if ch == "\x1b":
                self._state = "esc"
            elif ch == "\r":
                self.cx = 0
                self.pending_wrap = False
            elif ch in ("\n", "\x0b", "\x0c"):
                self._linefeed()
            elif ch == "\b":
                self.cx = max(0, self.cx - 1)
                self.pending_wrap = False
            elif ch == "\t":
                self.cx = min(self.cols - 1, ((self.cx // 8) + 1) * 8)
                self.pending_wrap = False
            elif ord(ch) < 32 or ord(ch) == 127:
                return
            else:
                self._put_char(ch)
        elif state == "esc":
            if ch == "[":
                self._state = "csi"
                self._buf = []
            elif ch == "]":
                self._state = "osc"
            elif ch in ("P", "^", "_"):
                self._state = "str"
            elif ch in ("(", ")", "*", "+", "-", ".", "/"):
                self._state = "esc_skip"
            elif ch == "7":
                self.saved_cursor = (self.cx, self.cy)
                self._state = "normal"
            elif ch == "8":
                self.cx, self.cy = self.saved_cursor
                self.pending_wrap = False
                self._state = "normal"
            elif ch == "D":
                self._linefeed()
                self._state = "normal"
            elif ch == "E":
                self.cx = 0
                self._linefeed()
                self._state = "normal"
            elif ch == "M":
                self._reverse_index()
                self._state = "normal"
            elif ch == "c":
                self.grid = _new_grid(self.rows, self.cols)
                self.cx = self.cy = 0
                self.visible = True
                self.pending_wrap = False
                self._state = "normal"
            else:
                self._state = "normal"
        elif state == "esc_skip":
            self._state = "normal"
        elif state == "csi":
            if "@" <= ch <= "~":
                self._handle_csi("".join(self._buf), ch)
                self._buf = []
                self._state = "normal"
            elif len(self._buf) < 128:
                self._buf.append(ch)
            else:
                self._buf = []
                self._state = "normal"
        elif state == "osc":
            if ch == "\x07":
                self._state = "normal"
            elif ch == "\x1b":
                self._state = "osc_esc"
        elif state == "osc_esc":
            self._state = "normal" if ch == "\\" else "osc"
        elif state == "str":
            if ch == "\x1b":
                self._state = "str_esc"
        elif state == "str_esc":
            self._state = "normal" if ch == "\\" else "str"

    def _clear_cell(self, r, c):
        if not (0 <= r < self.rows and 0 <= c < self.cols):
            return
        cur = self.grid[r][c]
        if cur == "" and c > 0:
            self.grid[r][c - 1] = " "
        elif cur and _char_width(cur) == 2 and c + 1 < self.cols and self.grid[r][c + 1] == "":
            self.grid[r][c + 1] = " "
        self.grid[r][c] = " "

    def _put_char(self, ch):
        width = _char_width(ch)
        if width == 0:
            return
        if self.pending_wrap or (width == 2 and self.cx >= self.cols - 1):
            self.cx = 0
            self._linefeed()
            self.pending_wrap = False
        self._clear_cell(self.cy, self.cx)
        if width == 2 and self.cx + 1 < self.cols:
            self._clear_cell(self.cy, self.cx + 1)
            self.grid[self.cy][self.cx] = ch
            self.grid[self.cy][self.cx + 1] = ""
            if self.cx + 2 >= self.cols:
                self.cx = self.cols - 1
                self.pending_wrap = True
            else:
                self.cx += 2
        else:
            self.grid[self.cy][self.cx] = ch
            if self.cx + 1 >= self.cols:
                self.pending_wrap = True
            else:
                self.cx += 1

    def _scroll_up(self, n=1):
        top, bot = self.scroll_top, self.scroll_bottom
        n = min(max(1, n), bot - top + 1)
        del self.grid[top:top + n]
        for _ in range(n):
            self.grid.insert(bot, [" "] * self.cols)

    def _scroll_down(self, n=1):
        top, bot = self.scroll_top, self.scroll_bottom
        n = min(max(1, n), bot - top + 1)
        del self.grid[bot - n + 1:bot + 1]
        for _ in range(n):
            self.grid.insert(top, [" "] * self.cols)

    def _linefeed(self):
        self.pending_wrap = False
        if self.cy == self.scroll_bottom:
            self._scroll_up(1)
        elif self.cy < self.rows - 1:
            self.cy += 1

    def _reverse_index(self):
        self.pending_wrap = False
        if self.cy == self.scroll_top:
            self._scroll_down(1)
        elif self.cy > 0:
            self.cy -= 1

    def _handle_csi(self, params, final):
        if params.startswith("?"):
            modes = [int(p) for p in params[1:].split(";") if p.isdigit()]
            if final in ("h", "l"):
                enable = final == "h"
                for mode in modes:
                    if mode == 25:
                        self.visible = enable
                    elif mode in (47, 1047, 1049):
                        if enable and self.alt_grid is None:
                            self.saved_primary = (self.grid, self.cx, self.cy, self.scroll_top, self.scroll_bottom)
                            self.alt_grid = _new_grid(self.rows, self.cols)
                            self.grid = self.alt_grid
                            self.cx = self.cy = 0
                            self.scroll_top, self.scroll_bottom = 0, self.rows - 1
                            self.pending_wrap = False
                        elif not enable and self.saved_primary is not None:
                            self.grid, self.cx, self.cy, self.scroll_top, self.scroll_bottom = self.saved_primary
                            self.alt_grid = None
                            self.saved_primary = None
                            self.pending_wrap = False
            return
        if any(c in params for c in (">", "=", "<", "!")):
            return
        nums = [int(p) if p.isdigit() else 0 for p in params.split(";")] if params else []
        p1 = nums[0] if nums else 0
        p2 = nums[1] if len(nums) > 1 else 0

        if final in ("m", "n", "t", "q"):
            return
        if final == "A":
            self.cy = max(self.scroll_top, self.cy - max(1, p1))
            self.pending_wrap = False
        elif final == "B":
            self.cy = min(self.scroll_bottom, self.cy + max(1, p1))
            self.pending_wrap = False
        elif final == "C":
            self.cx = min(self.cols - 1, self.cx + max(1, p1))
            self.pending_wrap = False
        elif final == "D":
            self.cx = max(0, self.cx - max(1, p1))
            self.pending_wrap = False
        elif final == "E":
            self.cy = min(self.scroll_bottom, self.cy + max(1, p1))
            self.cx = 0
            self.pending_wrap = False
        elif final == "F":
            self.cy = max(self.scroll_top, self.cy - max(1, p1))
            self.cx = 0
            self.pending_wrap = False
        elif final == "G":
            self.cx = min(self.cols - 1, max(0, (p1 or 1) - 1))
            self.pending_wrap = False
        elif final == "d":
            self.cy = min(self.rows - 1, max(0, (p1 or 1) - 1))
            self.pending_wrap = False
        elif final in ("H", "f"):
            self.cy = min(self.rows - 1, max(0, (p1 or 1) - 1))
            self.cx = min(self.cols - 1, max(0, (p2 or 1) - 1))
            self.pending_wrap = False
        elif final == "J":
            if p1 in (2, 3):
                self.grid = _new_grid(self.rows, self.cols)
            elif p1 == 0:
                for c in range(self.cx, self.cols):
                    self._clear_cell(self.cy, c)
                for r in range(self.cy + 1, self.rows):
                    self.grid[r] = [" "] * self.cols
            elif p1 == 1:
                for r in range(0, self.cy):
                    self.grid[r] = [" "] * self.cols
                for c in range(0, self.cx + 1):
                    self._clear_cell(self.cy, c)
        elif final == "K":
            if p1 == 2:
                self.grid[self.cy] = [" "] * self.cols
            elif p1 == 0:
                for c in range(self.cx, self.cols):
                    self._clear_cell(self.cy, c)
            elif p1 == 1:
                for c in range(0, self.cx + 1):
                    self._clear_cell(self.cy, c)
        elif final == "X":
            n = max(1, p1)
            for c in range(self.cx, min(self.cols, self.cx + n)):
                self._clear_cell(self.cy, c)
        elif final == "L":
            n = max(1, p1)
            if self.scroll_top <= self.cy <= self.scroll_bottom:
                for _ in range(min(n, self.scroll_bottom - self.cy + 1)):
                    del self.grid[self.scroll_bottom]
                    self.grid.insert(self.cy, [" "] * self.cols)
        elif final == "M":
            n = max(1, p1)
            if self.scroll_top <= self.cy <= self.scroll_bottom:
                for _ in range(min(n, self.scroll_bottom - self.cy + 1)):
                    del self.grid[self.cy]
                    self.grid.insert(self.scroll_bottom, [" "] * self.cols)
        elif final == "S":
            self._scroll_up(max(1, p1))
        elif final == "T":
            self._scroll_down(max(1, p1))
        elif final == "@":
            n = max(1, p1)
            row = self.grid[self.cy]
            self.grid[self.cy] = (row[:self.cx] + [" "] * n + row[self.cx:])[:self.cols]
        elif final == "P":
            n = max(1, p1)
            row = self.grid[self.cy]
            self.grid[self.cy] = (row[:self.cx] + row[self.cx + n:] + [" "] * n)[:self.cols]
        elif final == "r":
            top = (p1 or 1) - 1
            bot = (p2 or self.rows) - 1
            if 0 <= top < bot < self.rows:
                self.scroll_top, self.scroll_bottom = top, bot
                self.cx = self.cy = 0
                self.pending_wrap = False
        elif final == "s":
            self.saved_cursor = (self.cx, self.cy)
        elif final == "u":
            self.cx, self.cy = self.saved_cursor
            self.pending_wrap = False

    def _cell_row_text(self, r, start_col=0):
        return "".join(ch for ch in self.grid[r][start_col:] if ch).rstrip()

    def _char_index_at_cell(self, r, target_col):
        row = self.grid[r]
        idx = 0
        for c in range(min(target_col, len(row))):
            if row[c]:
                idx += 1
        return idx

    def snapshot(self):
        """Return (x, above, below, visible) aligned like same_tab.py's screen()."""
        top = max(0, self.rows - 120)
        raw_rows = [self._cell_row_text(r) for r in range(top, self.rows)]
        cursor_row = self.cy - top
        cursor_x = self._char_index_at_cell(self.cy, self.cx)

        # Normalize Command Center sidebar divider across physical cells so CJK
        # sidebar titles never shift divider string offsets.
        sample_idx = [i for i, line in enumerate(raw_rows) if line.strip()][-8:]
        if len(sample_idx) >= 3:
            sample_grid = [self.grid[top + i] for i in sample_idx]
            div_cols = [
                c for c in range(8, self.cols)
                if all(row[c] in DIVIDERS for row in sample_grid)
            ]
            if len(div_cols) == 1:
                col = div_cols[0]
                aligned = []
                for i in range(len(raw_rows) - 1, -1, -1):
                    if not raw_rows[i] and not aligned:
                        continue
                    cell_row = self.grid[top + i]
                    if cell_row[col] not in DIVIDERS:
                        break
                    prefix = "".join(ch for ch in cell_row[:col] if ch).strip()
                    hint = SIDEBAR_HINT if prefix == SIDEBAR_HINT else ""
                    suffix = self._cell_row_text(top + i, col)
                    aligned.append((i, hint.ljust(col) + suffix))
                if len(aligned) >= len(sample_idx):
                    aligned_rows = {i for i, _ in aligned}
                    for i, text in aligned:
                        raw_rows[i] = text
                    if cursor_row in aligned_rows:
                        if self.cx >= col:
                            cursor_x = col + (self._char_index_at_cell(self.cy, self.cx)
                                              - self._char_index_at_cell(self.cy, col))
                        else:
                            cursor_x = self.cx

        split = cursor_row + 1 if 0 <= cursor_row < len(raw_rows) else 0
        return cursor_x, raw_rows[:split], raw_rows[split:], self.visible


# ---------------------------------------------------------------------------
# Stdlib PTY Guard (--wrap and new_tab with askBranch)
# ---------------------------------------------------------------------------


def _get_winsize(fd):
    try:
        packed = fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\x00" * 8)
        rows, cols, xpix, ypix = struct.unpack("HHHH", packed)
        if rows > 0 and cols > 0:
            return rows, cols, xpix, ypix
    except OSError:
        pass
    return 40, 120, 0, 0


def _set_winsize(fd, rows, cols, xpix=0, ypix=0):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, xpix, ypix))
    except OSError:
        pass


def _write_all(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except BlockingIOError:
            select.select([], [fd], [], 0.05)


class PtyGuard:
    """Transparent PTY wrapper that exposes screen/send over a private 0600 Unix socket."""

    def __init__(self, command, home=None):
        self.command = list(command)
        self.home = home or codex_home_dir()
        self.master_fd = None
        self.child_pid = None
        self.screen = None
        self.sock_path = None
        self.server_sock = None
        self._lock = threading.Lock()
        self._closed = False

    def screen_snapshot(self):
        with self._lock:
            if not self.screen:
                return -1, [], [], False
            return self.screen.snapshot()

    def send_text(self, text):
        if self._closed or self.master_fd is None:
            raise ConsoleError("write", errno.EPIPE)
        payload = text.encode("utf-8")
        with self._lock:
            _write_all(self.master_fd, payload)

    def _bind_socket(self, pid):
        folder = socket_dir(self.home)
        folder.mkdir(parents=True, exist_ok=True)
        os.chmod(folder, 0o700)
        sock_path = folder / f"{pid}.sock"
        try:
            sock_path.unlink()
        except FileNotFoundError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(sock_path))
        os.chmod(sock_path, 0o600)
        srv.listen(4)
        srv.setblocking(False)
        self.sock_path = sock_path
        self.server_sock = srv

    def _handle_client(self, conn):
        try:
            conn.settimeout(1.0)
            chunks = []
            while True:
                data = conn.recv(65536)
                if not data:
                    break
                chunks.append(data)
                if b"\n" in data:
                    break
            req = json.loads(b"".join(chunks).decode("utf-8"))
            op = req.get("op")
            if op == "ping":
                resp = {"ok": True, "pid": self.child_pid}
            elif op == "screen":
                x, above, below, visible = self.screen_snapshot()
                resp = {"ok": True, "x": x, "above": above, "below": below, "visible": visible}
            elif op == "send":
                self.send_text(str(req.get("text", "")))
                resp = {"ok": True}
            else:
                resp = {"ok": False, "error": "unknown-op"}
            conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
        except (OSError, ValueError):
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def run(self, on_started=None):
        stdin_fd = sys.stdin.fileno() if sys.stdin else -1
        stdout_fd = sys.stdout.fileno() if sys.stdout else -1
        is_tty = stdin_fd >= 0 and os.isatty(stdin_fd)
        rows, cols, xpix, ypix = _get_winsize(stdin_fd if is_tty else stdout_fd)
        self.screen = VirtualScreen(cols=cols, rows=rows)

        master_fd, slave_fd = pty.openpty()
        _set_winsize(slave_fd, rows, cols, xpix, ypix)
        self.master_fd = master_fd

        def _preexec():
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass

        proc = subprocess.Popen(
            self.command,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            close_fds=True,
            preexec_fn=_preexec,
        )
        os.close(slave_fd)
        self.child_pid = proc.pid
        self._bind_socket(proc.pid)

        old_term = None
        if is_tty:
            old_term = termios.tcgetattr(stdin_fd)
            tty.setraw(stdin_fd)

        def _on_winch(_sig, _frame):
            r, c, xp, yp = _get_winsize(stdin_fd if is_tty else stdout_fd)
            _set_winsize(master_fd, r, c, xp, yp)
            with self._lock:
                self.screen.resize(c, r)

        prev_winch = None
        if threading.current_thread() is threading.main_thread():
            prev_winch = signal.signal(signal.SIGWINCH, _on_winch)

        if on_started:
            threading.Thread(target=on_started, args=(self, proc), daemon=True).start()

        try:
            while True:
                read_fds = [master_fd]
                if self.server_sock is not None:
                    read_fds.append(self.server_sock)
                if is_tty:
                    read_fds.append(stdin_fd)
                try:
                    ready, _, _ = select.select(read_fds, [], [], 0.1)
                except InterruptedError:
                    continue
                if self.server_sock in ready:
                    try:
                        conn, _ = self.server_sock.accept()
                        self._handle_client(conn)
                    except OSError:
                        pass
                if is_tty and stdin_fd in ready:
                    try:
                        user_bytes = os.read(stdin_fd, 4096)
                    except OSError:
                        user_bytes = b""
                    if user_bytes:
                        with self._lock:
                            _write_all(master_fd, user_bytes)
                if master_fd in ready:
                    try:
                        out = os.read(master_fd, 16384)
                    except OSError:
                        break
                    if not out:
                        break
                    if stdout_fd >= 0:
                        _write_all(stdout_fd, out)
                    with self._lock:
                        self.screen.feed(out)
                if proc.poll() is not None:
                    # Drain any remaining buffered output after exit.
                    while True:
                        r, _, _ = select.select([master_fd], [], [], 0.02)
                        if master_fd not in r:
                            break
                        try:
                            out = os.read(master_fd, 16384)
                        except OSError:
                            break
                        if not out:
                            break
                        if stdout_fd >= 0:
                            _write_all(stdout_fd, out)
                        with self._lock:
                            self.screen.feed(out)
                    break
        finally:
            self._closed = True
            if prev_winch is not None:
                signal.signal(signal.SIGWINCH, prev_winch)
            if old_term is not None:
                try:
                    termios.tcsetattr(stdin_fd, termios.TCSADRAIN, old_term)
                except OSError:
                    pass
            try:
                os.close(master_fd)
            except OSError:
                pass
            if self.server_sock is not None:
                try:
                    self.server_sock.close()
                except OSError:
                    pass
            if self.sock_path is not None:
                try:
                    self.sock_path.unlink()
                except OSError:
                    pass
        return proc.wait()


# ---------------------------------------------------------------------------
# Process & Lock Ownership Discovery (lsof + ps)
# ---------------------------------------------------------------------------


def process_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _run_cmd(args, timeout=5.0):
    return subprocess.run(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
    )


def _is_codex_process(pid, comm=""):
    lower = (comm or "").lower()
    if "codex" in lower:
        return True
    if lower in ("node", "bun"):
        try:
            res = _run_cmd(["/bin/ps", "-o", "args=", "-p", str(pid)], timeout=2.0)
            return res.returncode == 0 and "codex" in res.stdout.lower()
        except (OSError, subprocess.SubprocessError):
            return False
    return False


def codex_owner(file):
    """Ask lsof which Codex CLI process holds this file open."""
    path = Path(file)
    if not path.is_file():
        return None
    lsof = find_executable("lsof") or "/usr/sbin/lsof"
    try:
        res = _run_cmd([lsof, "-n", "-P", "-F", "pc", "--", str(path)], timeout=4.0)
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode not in (0, 1):
        return None
    owners = []
    cur_pid = None
    cur_comm = ""
    for line in res.stdout.splitlines():
        if not line:
            continue
        tag, value = line[0], line[1:]
        if tag == "p" and value.isdigit():
            if cur_pid is not None and _is_codex_process(cur_pid, cur_comm):
                owners.append(cur_pid)
            cur_pid = int(value)
            cur_comm = ""
        elif tag == "c":
            cur_comm = value
    if cur_pid is not None and _is_codex_process(cur_pid, cur_comm):
        owners.append(cur_pid)
    unique = list(dict.fromkeys(owners))
    return unique[0] if len(unique) == 1 else None


def process_tty(pid):
    try:
        res = _run_cmd(["/bin/ps", "-o", "tty=", "-p", str(pid)], timeout=2.0)
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    tty_name = res.stdout.strip()
    if not tty_name or tty_name in ("?", "??"):
        return None
    return tty_name if tty_name.startswith("/dev/") else "/dev/" + tty_name


def parent_pids(pid, max_depth=3):
    result = [pid]
    cur = pid
    for _ in range(max_depth):
        try:
            res = _run_cmd(["/bin/ps", "-o", "ppid=", "-p", str(cur)], timeout=2.0)
            ppid = int(res.stdout.strip())
        except (OSError, ValueError, subprocess.SubprocessError):
            break
        if ppid <= 1 or ppid in result:
            break
        result.append(ppid)
        cur = ppid
    return result


# ---------------------------------------------------------------------------
# macOS Terminal Backends
# ---------------------------------------------------------------------------


def _socket_rpc(sock_path, payload, stage="read"):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(2.0)
    try:
        sock.connect(str(sock_path))
        sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        chunks = []
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
            if b"\n" in data:
                break
        resp = json.loads(b"".join(chunks).decode("utf-8"))
        if not resp.get("ok"):
            raise ConsoleError(stage, errno.EIO)
        return resp
    except ConsoleError:
        raise
    except OSError as exc:
        raise ConsoleError(stage, getattr(exc, "errno", None) or errno.EIO) from exc
    except ValueError as exc:
        raise ConsoleError(stage, errno.EIO) from exc
    finally:
        sock.close()


class PtyProxyBackend:
    """Connects to a running PtyGuard Unix socket (works inside Terminal.app or any terminal)."""

    name = "terminal"
    read_only = False

    def __init__(self, pid, sock_path, terminal_hint="terminal"):
        self.pid = pid
        self.sock_path = Path(sock_path)
        self.name = terminal_hint

    def alive(self):
        if not process_alive(self.pid) or not self.sock_path.exists():
            return False
        try:
            return bool(_socket_rpc(self.sock_path, {"op": "ping"}, stage="output").get("ok"))
        except ConsoleError:
            return False

    def read_screen(self, expected=None):
        resp = _socket_rpc(self.sock_path, {"op": "screen"}, stage="read")
        return composer_frame(resp["x"], resp["above"], resp["below"], resp["visible"], expected)

    def send(self, text):
        _socket_rpc(self.sock_path, {"op": "send", "text": text}, stage="write")


class TmuxBackend:
    """Full same-tab read + background keystroke injection via tmux."""

    name = "tmux"
    read_only = False

    def __init__(self, pid, tmux_bin, pane_id):
        self.pid = pid
        self.tmux = tmux_bin
        self.pane_id = pane_id

    def alive(self):
        if not process_alive(self.pid):
            return False
        try:
            res = _run_cmd([self.tmux, "display-message", "-p", "-t", self.pane_id, "#{pane_id}"], timeout=2.0)
            return res.returncode == 0 and res.stdout.strip() == self.pane_id
        except (OSError, subprocess.SubprocessError):
            return False

    def read_screen(self, expected=None):
        try:
            meta = _run_cmd([
                self.tmux, "display-message", "-p", "-t", self.pane_id,
                "#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{pane_height}",
            ], timeout=2.0)
            if meta.returncode != 0:
                raise ConsoleError("geometry", meta.returncode)
            parts = meta.stdout.strip().split("\t")
            cx, cy, visible, height = int(parts[0]), int(parts[1]), parts[2] != "0", int(parts[3])
            cap = _run_cmd([self.tmux, "capture-pane", "-p", "-t", self.pane_id], timeout=2.0)
            if cap.returncode != 0:
                raise ConsoleError("read", cap.returncode)
            after = _run_cmd([
                self.tmux, "display-message", "-p", "-t", self.pane_id,
                "#{cursor_x}\t#{cursor_y}",
            ], timeout=2.0)
            if after.returncode != 0:
                raise ConsoleError("geometry", after.returncode)
            ax, ay = (int(v) for v in after.stdout.strip().split("\t"))
            if ax != cx or ay != cy:
                return -1, [], []
        except ConsoleError:
            raise
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            raise ConsoleError("read", getattr(exc, "errno", None) or errno.EIO) from exc

        rows = [line.rstrip() for line in cap.stdout.splitlines()]
        while len(rows) < height:
            rows.append("")
        top = max(0, len(rows) - 120)
        rows = rows[top:]
        cy -= top
        split = cy + 1 if 0 <= cy < len(rows) else 0
        # Map cell column cx to string character index on cursor row.
        char_x = cx
        if 0 <= cy < len(rows):
            col = 0
            idx = 0
            for ch in rows[cy]:
                if col >= cx:
                    break
                col += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
                idx += 1
            char_x = idx + max(0, cx - col)
        return composer_frame(char_x, rows[:split], rows[split:], visible, expected)

    def send(self, text):
        try:
            if text == "\r":
                res = _run_cmd([self.tmux, "send-keys", "-t", self.pane_id, "Enter"], timeout=2.0)
            else:
                res = _run_cmd([self.tmux, "send-keys", "-t", self.pane_id, "-l", "--", text], timeout=2.0)
            if res.returncode != 0:
                raise ConsoleError("write", res.returncode)
        except ConsoleError:
            raise
        except (OSError, subprocess.SubprocessError) as exc:
            raise ConsoleError("write", getattr(exc, "errno", None) or errno.EIO) from exc


def _osascript(script, args=(), stage="read"):
    try:
        res = _run_cmd(["/usr/bin/osascript", "-e", script, *args], timeout=4.0)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ConsoleError(stage, getattr(exc, "errno", None) or errno.EIO) from exc
    if res.returncode != 0:
        match = re.search(r"\((-?\d+)\)", res.stderr or "")
        code = abs(int(match.group(1))) if match else res.returncode
        raise ConsoleError(stage, code)
    return res.stdout


def _text_only_frame(text, expected=None):
    """Build a conservative frame when a backend supplies viewport rows without cursor coordinates."""
    rows = [line.rstrip() for line in text.splitlines()][-120:]
    while rows and not rows[-1].strip():
        rows.pop()
    if not rows:
        return -1, [], []
    # Locate the last composer line in the viewport.
    pane_x, pane_rows, _ = conversation((0, rows, []))
    left = -pane_x if pane_x < 0 else 0
    start = next((i for i in reversed(range(len(rows))) if rows[i][left:].lstrip().startswith("› ")), None)
    if start is None:
        return -1, rows, []
    end = start + 1
    while end < len(rows) and rows[end][left:].strip() and not known_status_row(rows[end][left:]):
        end += 1
    caret_offset = 6 if expected == "/new" else 2
    line_after_div = rows[start][left:]
    caret = left + line_after_div.index("›") + caret_offset
    return composer_frame(caret, rows[:end], rows[end:], False, expected)


class ITerm2Backend:
    """Same-tab read + background keystroke injection via iTerm2 AppleScript."""

    name = "iterm2"
    read_only = False

    def __init__(self, pid, tty_path):
        self.pid = pid
        self.tty = tty_path

    def alive(self):
        if not process_alive(self.pid):
            return False
        script = (
            'on run argv\n'
            '  set targetTTY to item 1 of argv\n'
            '  tell application "iTerm2"\n'
            '    repeat with w in windows\n'
            '      repeat with t in tabs of w\n'
            '        repeat with s in sessions of t\n'
            '          if (tty of s) is targetTTY then return "1"\n'
            '        end repeat\n'
            '      end repeat\n'
            '    end repeat\n'
            '  end tell\n'
            '  return "0"\n'
            'end run'
        )
        try:
            return _osascript(script, (self.tty,), stage="output").strip() == "1"
        except ConsoleError:
            return False

    def read_screen(self, expected=None):
        script = (
            'on run argv\n'
            '  set targetTTY to item 1 of argv\n'
            '  tell application "iTerm2"\n'
            '    repeat with w in windows\n'
            '      repeat with t in tabs of w\n'
            '        repeat with s in sessions of t\n'
            '          if (tty of s) is targetTTY then return contents of s\n'
            '        end repeat\n'
            '      end repeat\n'
            '    end repeat\n'
            '  end tell\n'
            '  error "not-found" number 2\n'
            'end run'
        )
        text = _osascript(script, (self.tty,), stage="read")
        return _text_only_frame(text, expected)

    def send(self, text):
        if text == "\r":
            script = (
                'on run argv\n'
                '  set targetTTY to item 1 of argv\n'
                '  tell application "iTerm2"\n'
                '    repeat with w in windows\n'
                '      repeat with t in tabs of w\n'
                '        repeat with s in sessions of t\n'
                '          if (tty of s) is targetTTY then\n'
                '            tell s to write text ""\n'
                '            return\n'
                '          end if\n'
                '        end repeat\n'
                '      end repeat\n'
                '    end repeat\n'
                '  end tell\n'
                '  error "not-found" number 2\n'
                'end run'
            )
            _osascript(script, (self.tty,), stage="write")
            return
        script = (
            'on run argv\n'
            '  set targetTTY to item 1 of argv\n'
            '  set payload to item 2 of argv\n'
            '  tell application "iTerm2"\n'
            '    repeat with w in windows\n'
            '      repeat with t in tabs of w\n'
            '        repeat with s in sessions of t\n'
            '          if (tty of s) is targetTTY then\n'
            '            tell s to write text payload newline NO\n'
            '            return\n'
            '          end if\n'
            '        end repeat\n'
            '      end repeat\n'
            '    end repeat\n'
            '  end tell\n'
            '  error "not-found" number 2\n'
            'end run'
        )
        _osascript(script, (self.tty, text), stage="write")


class WezTermBackend:
    """Same-tab read + background keystroke injection via wezterm cli."""

    name = "wezterm"
    read_only = False

    def __init__(self, pid, wezterm_bin, pane_id):
        self.pid = pid
        self.wezterm = wezterm_bin
        self.pane_id = str(pane_id)

    def alive(self):
        return process_alive(self.pid)

    def read_screen(self, expected=None):
        try:
            res = _run_cmd([self.wezterm, "cli", "get-text", "--pane-id", self.pane_id], timeout=3.0)
            if res.returncode != 0:
                raise ConsoleError("read", res.returncode)
        except ConsoleError:
            raise
        except (OSError, subprocess.SubprocessError) as exc:
            raise ConsoleError("read", getattr(exc, "errno", None) or errno.EIO) from exc
        return _text_only_frame(res.stdout, expected)

    def send(self, text):
        try:
            proc = subprocess.run(
                [self.wezterm, "cli", "send-text", "--pane-id", self.pane_id, "--no-paste"],
                input=text, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3.0,
            )
            if proc.returncode != 0:
                raise ConsoleError("write", proc.returncode)
        except ConsoleError:
            raise
        except (OSError, subprocess.SubprocessError) as exc:
            raise ConsoleError("write", getattr(exc, "errno", None) or errno.EIO) from exc


class KittyBackend:
    """Same-tab read + background keystroke injection via kitty remote control."""

    name = "kitty"
    read_only = False

    def __init__(self, pid, kitty_bin, window_id):
        self.pid = pid
        self.kitty = kitty_bin
        self.window_id = str(window_id)

    def alive(self):
        return process_alive(self.pid)

    def read_screen(self, expected=None):
        try:
            res = _run_cmd([self.kitty, "@", "get-text", "--match", f"id:{self.window_id}", "--extent", "screen"], timeout=3.0)
            if res.returncode != 0:
                raise ConsoleError("read", res.returncode)
        except ConsoleError:
            raise
        except (OSError, subprocess.SubprocessError) as exc:
            raise ConsoleError("read", getattr(exc, "errno", None) or errno.EIO) from exc
        return _text_only_frame(res.stdout, expected)

    def send(self, text):
        try:
            proc = subprocess.run(
                [self.kitty, "@", "send-text", "--match", f"id:{self.window_id}", "--stdin"],
                input=text, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3.0,
            )
            if proc.returncode != 0:
                raise ConsoleError("write", proc.returncode)
        except ConsoleError:
            raise
        except (OSError, subprocess.SubprocessError) as exc:
            raise ConsoleError("write", getattr(exc, "errno", None) or errno.EIO) from exc


class TerminalAppReadOnlyBackend:
    """Reads native macOS Terminal.app viewport by TTY to respect drafts, then safely uses a new tab."""

    name = "terminal"
    read_only = True

    def __init__(self, pid, tty_path):
        self.pid = pid
        self.tty = tty_path

    def alive(self):
        return process_alive(self.pid)

    def read_screen(self, expected=None):
        script = (
            'on run argv\n'
            '  set targetTTY to item 1 of argv\n'
            '  tell application "Terminal"\n'
            '    repeat with w in windows\n'
            '      repeat with t in tabs of w\n'
            '        if (tty of t) is targetTTY then return contents of t\n'
            '      end repeat\n'
            '    end repeat\n'
            '  end tell\n'
            '  error "not-found" number 2\n'
            'end run'
        )
        text = _osascript(script, (self.tty,), stage="read")
        return _text_only_frame(text, expected)

    def send(self, text):
        raise ConsoleError("write", errno.EOPNOTSUPP)


class HeadlessFallbackBackend:
    """Process is alive and owns the lock, but no same-tab terminal controller is available."""

    name = "terminal"
    read_only = True

    def __init__(self, pid):
        self.pid = pid

    def alive(self):
        return process_alive(self.pid)

    def read_screen(self, expected=None):
        return -1, [], []

    def send(self, text):
        raise ConsoleError("write", errno.EOPNOTSUPP)


def _app_running(app_name):
    try:
        res = _run_cmd(["/usr/bin/pgrep", "-xq", app_name], timeout=1.5)
        return res.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def detect_backend(pid, home=None):
    """Auto-detect the strongest available macOS terminal backend for this Codex PID."""
    tty_path = process_tty(pid)

    # 1. Built-in PtyGuard Unix socket.
    for candidate_pid in parent_pids(pid, max_depth=3):
        sock = socket_path_for(candidate_pid, home)
        if sock.exists():
            hint = "terminal"
            if tty_path:
                tmux_bin = find_executable("tmux")
                if tmux_bin:
                    try:
                        res = _run_cmd([tmux_bin, "list-panes", "-a", "-F", "#{pane_tty}"], timeout=1.5)
                        if res.returncode == 0 and tty_path in res.stdout.splitlines():
                            hint = "tmux"
                    except (OSError, subprocess.SubprocessError):
                        pass
            backend = PtyProxyBackend(pid, sock, terminal_hint=hint)
            if backend.alive():
                return backend

    # 2. tmux (full cursor + capture-pane + background send-keys).
    tmux_bin = find_executable("tmux")
    if tmux_bin and tty_path:
        try:
            res = _run_cmd([tmux_bin, "list-panes", "-a", "-F", "#{pane_tty}\t#{pane_id}"], timeout=2.0)
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    parts = line.split("\t", 1)
                    if len(parts) == 2 and parts[0] == tty_path:
                        return TmuxBackend(pid, tmux_bin, parts[1])
        except (OSError, subprocess.SubprocessError):
            pass

    # 3. iTerm2 (AppleScript by TTY).
    if tty_path and _app_running("iTerm2"):
        backend = ITerm2Backend(pid, tty_path)
        if backend.alive():
            return backend

    # 4. WezTerm (wezterm cli).
    wezterm_bin = find_executable("wezterm")
    if wezterm_bin and tty_path:
        try:
            res = _run_cmd([wezterm_bin, "cli", "list", "--format", "json"], timeout=2.0)
            if res.returncode == 0:
                for pane in json.loads(res.stdout):
                    if pane.get("tty_name") == tty_path:
                        return WezTermBackend(pid, wezterm_bin, pane["pane_id"])
        except (OSError, ValueError, subprocess.SubprocessError):
            pass

    # 5. Kitty remote control.
    kitty_bin = find_executable("kitty")
    if kitty_bin:
        try:
            res = _run_cmd([kitty_bin, "@", "ls"], timeout=2.0)
            if res.returncode == 0:
                lineage = set(parent_pids(pid, max_depth=3))
                for os_win in json.loads(res.stdout):
                    for tab in os_win.get("tabs", []):
                        for win in tab.get("windows", []):
                            fg_pids = {p.get("pid") for p in win.get("foreground_processes", [])}
                            if win.get("pid") in lineage or fg_pids & lineage:
                                return KittyBackend(pid, kitty_bin, win["id"])
        except (OSError, ValueError, subprocess.SubprocessError):
            pass

    # 6. Native Terminal.app (read viewport for draft safety, then cleanly launch a wrapped new tab).
    if tty_path and _app_running("Terminal"):
        return TerminalAppReadOnlyBackend(pid, tty_path)

    return HeadlessFallbackBackend(pid)


def attached(pid):
    if _ACTIVE_BACKEND is not None:
        return _ACTIVE_BACKEND.pid == pid and _ACTIVE_BACKEND.alive()
    return process_alive(pid)


def screen(expected=None):
    if _ACTIVE_BACKEND is None:
        return -1, [], []
    return _ACTIVE_BACKEND.read_screen(expected)


def send(pid, text):
    if not attached(pid):
        raise RuntimeError("codex-closed")
    if _ACTIVE_BACKEND is None:
        raise ConsoleError("input", errno.ENODEV)
    _ACTIVE_BACKEND.send(text)


# ---------------------------------------------------------------------------
# Screen Parsing & Safety State Machine (Full parity with upstream same_tab.py)
# ---------------------------------------------------------------------------


def conversation(frame):
    """Remove only a consistent vertical divider, never an arbitrary prompt prefix."""
    x, rows, footer = frame
    lines = rows + footer
    while len(lines) > len(rows) and not lines[-1].strip():
        lines.pop()
    if len(lines) < 3:
        return frame
    sample = lines[-8:]
    columns = [i for i, c in enumerate(sample[-1]) if c in DIVIDERS and i >= 8
               and all(len(line) > i and line[i] in DIVIDERS for line in sample)]
    if not columns:
        return frame
    if len(columns) != 1:
        return -1, [], []
    col = columns[0]
    pane = []
    for line in reversed(lines):
        if len(line) <= col or line[col] not in DIVIDERS:
            break
        pane.append(line[col + 1:])
    pane.reverse()
    split = max(0, len(pane) - (len(lines) - len(rows)))
    return x - col - 1, pane[:split], pane[split:]


def new_command_status(x, rows, require_menu=False):
    if not rows or rows[-1].strip() != "› /new":
        return NOT_EMPTY
    if x != rows[-1].index("›") + 6:
        return NOT_FOCUSED
    previous = next((line.strip() for line in reversed(rows[-4:-1]) if line.strip()), "")
    if re.match(r"^›\s*/", previous):
        return 0 if re.match(r"^›\s*/new(?=\s|$)", previous) else NOT_EMPTY
    return NOT_FOCUSED if require_menu else 0


def classic_footer(line):
    if "? for shortcuts" in line or re.match(r"^\s*(?:→\s*)?[\w.-]+/[\w.-]+", line):
        return True
    return re.match(r"^\s*(?:→\s*)?workbuddy(?:-ai)?\s+(?:.*?\s+)?credits\s+"
                    r"\d+(?:\.\d+)?(?:%|/\d+)(?:\s|$)", line, re.I) is not None


def known_status_row(line):
    """When inferring the input position, account for every row below it."""
    text = line.strip()
    shortcut = r"(?:← for agents\s*·\s*)?\? for shortcuts"
    badge = r"∞\s+Persistent"
    warning = r"[⚠△]\ufe0f?\s*\d+ warnings?\s*·\s*f2 to view"
    tail = r"(?:" + badge + r"(?:\s*·\s*" + warning + r")?|" + warning + r")"
    return (not text or re.fullmatch(shortcut + r"(?:\s+" + tail + r")?", text)
            or re.fullmatch(tail, text)
            or re.fullmatch(r"GPT-[\w. -]+ · [\w. -]+ · .+", text)
            or re.fullmatch(r"(?:→\s*)?[\w.-]+(?:/[\w.-]+)+", text)
            or (re.match(r"(?:→\s*)?workbuddy(?:-ai)?(?:/\S+)?\s+", text, re.I)
                and re.search(r"\bcredits\s+\d+(?:\.\d+)?(?:%|/\d+)", text, re.I)))


def parked_composer(x, rows, footer, expected=None):
    """Locate the composer by its own lines when a repaint left the hidden cursor elsewhere."""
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
    if not all(known_status_row(line) for line in pane[end:]):
        return None
    caret = pane[start].index("›") + (6 if expected == "/new" else 2)
    if expected == "/new":
        proven = new_command_status(caret, pane[:end], require_menu=True) == 0
    elif expected:
        proven = matches_echo(pane[:end], expected)
    elif left:
        bottom = next((line for line in reversed(lines[end:]) if line.strip()), "")
        proven = bottom[:left - 1].strip() == SIDEBAR_HINT
    else:
        proven = any(classic_footer(line) for line in pane[end:])
    return (left + caret, lines[:end], lines[end:]) if proven else None


def composer_frame(x, rows, footer, visible, expected=None):
    """Codex may draw a caret while the terminal reports its hardware cursor hidden."""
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
    if not all(known_status_row(line) for line in status):
        return unfocused
    if expected == "/new" and new_command_status(pane_x, pane, require_menu=True) == 0:
        return frame
    if expected and expected != "/new" and matches_echo(pane, expected):
        return frame
    divider = x - pane_x - 1
    if divider >= 0:
        bottom = next((line for line in reversed(footer) if line.strip()), "")
        prompt = pane[-1]
        idle = (prompt.strip() == "› Ask Codex to do anything"
                and pane_x == prompt.index("›") + 2)
        if not idle and bottom[:divider].strip() != SIDEBAR_HINT:
            return unfocused
    else:
        if not any(classic_footer(line) for line in status):
            if pane[-1].strip() != "› /new" or pane_x != pane[-1].index("›") + 6:
                return unfocused
    return frame


def matches_echo(rows, expected):
    start = next((i for i in reversed(range(len(rows))) if rows[i].lstrip().startswith("› ")), None)
    if start is None:
        return False
    rendered = rows[start].lstrip()[2:] + "".join(rows[start + 1:])
    return "".join(rendered.split()) == "".join(expected.split())


def composer_status(frame, model, expected=None, check_error=False):
    x, rows, footer = conversation(frame)
    if not rows or any(line.strip() for line in footer[4:]):
        return LAYOUT
    if x < 0:
        return NOT_FOCUSED
    for line in footer:
        label = re.match(r"^\s*(?:→\s*)?([\w.-]+(?:/[\w.-]+)+)(?=\s|$)", line)
        if label and label[1] != model and not re.fullmatch(r"\d+/\d+", label[1]):
            meter = line[label.end():].strip()
            if (meter.startswith(label[1].split("/", 1)[0] + " ")
                    and re.search(r"\bCredits\s+\d+(?:\.\d+)?%\s+Extra credits\s+\d+(?:\.\d+)?%", meter, re.I)):
                continue
            return WRONG_MODEL
    if expected is None:
        prompt = rows[-1]
        if prompt.strip() != "› Ask Codex to do anything":
            return NOT_EMPTY
        if x != prompt.index("›") + 2:
            return NOT_FOCUSED
        if check_error:
            end = len(rows) - 1
            while end and not rows[end - 1].strip():
                end -= 1
            history = "".join("".join(rows[max(0, end - 18):end]).split()).replace("，", ",").upper()
            history = history.replace("跨日不清零,重发也可能计次。", "").replace("跨日不清零,重发也可能计次.", "")
            if not SESSION_LIMIT.search(history):
                return NO_LIMIT
        return 0
    if expected == "/new":
        return new_command_status(x, rows)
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
    info = rollout.stat()
    return info.st_size, info.st_mtime_ns


def wait_for_composer(pid, model, rollout, version):
    deadline = time.monotonic() + 30
    previous = None
    reason = LAYOUT
    while time.monotonic() < deadline:
        if not attached(pid):
            return UNAVAILABLE
        if rollout_version(rollout) != version:
            return CHANGED
        frame = screen()
        status = composer_status(frame, model, check_error=True)
        if status == 0 and previous == frame[0]:
            return 0
        previous = frame[0] if status == 0 else None
        reason = status or LAYOUT
        time.sleep(0.2)
    return reason


def other_writers(pid, locks, sid):
    return {p.stem for p in locks.glob("*.lock")
            if p.stem != sid and UUID.fullmatch(p.stem) and codex_owner(p) == pid}


def shared_process(pid, locks, sid):
    return bool(other_writers(pid, locks, sid))


def extended_idle_footer(frame, model):
    x, rows, footer = conversation(frame)
    if not rows or not any(line.strip() for line in footer[4:]):
        return False
    status = [line.strip() for line in footer if line.strip()]
    if not 1 <= len(status) <= 4:
        return False
    if not all(known_status_row(line) for line in status):
        return False
    return any(classic_footer(line) for line in status) and composer_status(
        (x, rows, status), model, check_error=True) == 0


def target_status(frame, model, shared, timed_out):
    status = composer_status(frame, model, check_error=True)
    if status == 0:
        return BACKGROUND if shared else 0
    if not timed_out or status not in (NO_LIMIT, WRONG_MODEL):
        return status
    x, rows, _ = conversation(frame)
    if not rows or rows[-1].strip() != "› Ask Codex to do anything":
        return NOT_EMPTY
    if x != rows[-1].index("›") + 2:
        return NOT_FOCUSED
    if status == WRONG_MODEL and not shared:
        return WRONG_MODEL
    return BACKGROUND


def prepare_handoff(pid, locks, model, rollout, version, brief, current):
    # Read-only backends (e.g. unwrapped native Terminal.app) can verify draft
    # safety from viewport text, then cleanly delegate to a wrapped new tab.
    if _ACTIVE_BACKEND is not None and _ACTIVE_BACKEND.read_only:
        if isinstance(_ACTIVE_BACKEND, HeadlessFallbackBackend):
            return BACKGROUND if current() else CHANGED
        frame = screen()
        status = composer_status(frame, model, check_error=True)
        if status not in (0, NO_LIMIT):
            return status
        if not current():
            return CHANGED
        time.sleep(0.2)
        if not current():
            return CHANGED
        frame2 = screen()
        status = composer_status(frame2, model, check_error=True)
        if status not in (0, NO_LIMIT):
            return status
        return BACKGROUND

    reason = wait_for_composer(pid, model, rollout, version)
    if reason == LAYOUT:
        for delay in (0, 0.2):
            if delay:
                time.sleep(delay)
            if not current():
                return CHANGED
            if not extended_idle_footer(screen(), model):
                return LAYOUT
        return BACKGROUND
    if reason not in (0, NO_LIMIT, WRONG_MODEL):
        return reason
    shared = shared_process(pid, locks, brief["source"])
    if not current():
        return CHANGED
    status = target_status(screen(), model, shared, reason != 0)
    if status == BACKGROUND:
        time.sleep(0.2)
        if not current():
            return CHANGED
        if target_status(screen(), model, shared, reason != 0) != BACKGROUND:
            return LAYOUT
    return status


def wait_for(check, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    return None


def same_directory(shown, cwd):
    """Compare the welcome header's directory, which a narrow pane shortens with '…'."""
    normalized = shown.replace("\\", "/")
    display = Path(normalized).expanduser()
    actual = Path(str(cwd).replace("\\", "/"))
    if display == actual:
        return True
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
        if line.startswith("› "):
            if any(other.lstrip().startswith("› ") for other in rows[index + 1:]):
                return False
            break
        if line and not re.fullmatch(r"[\s\u2800-\u28ff·.]+", line):
            header.append(line)
    else:
        return False
    if (len(header) < 2 or not re.fullmatch(r">_ OpenAI Codex \(v[\d.]+\)", header[0])
            or not same_directory(header[1], cwd)):
        return False
    return not any(line.startswith(("›", "•", "■")) for line in header[2:])


def input_status(pid, locks, lock, model, current, expected=None, replacement=None):
    if not attached(pid) or codex_owner(lock) != pid:
        return NEW_THREAD_ACTIVE
    others = other_writers(pid, locks, lock.stem)
    if not current():
        return NEW_THREAD_ACTIVE
    frame = screen(expected)
    if others and not (replacement and others == {replacement["source"]}
                       and welcome_page(frame, replacement.get("cwd"))):
        return NEW_WRITER_TIMEOUT
    return 0 if composer_matches(frame, model, expected) else NEW_COMPOSER_TIMEOUT


def submit(pid, locks, lock, model, text, current=lambda: True, *, replacement=None):
    def ready(expected=None):
        return input_status(pid, locks, lock, model, current, expected, replacement) == 0

    if not ready():
        return False
    send(pid, text)
    if not wait_for(lambda: composer(pid, model, text), 6):
        return False
    time.sleep(0.25)
    if not ready(text):
        return False
    send(pid, "\r")
    return True


def branch_state(file, sid, model, question):
    """Read only the fresh thread. Never treat a tool return as a finished turn."""
    verified = asked = False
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
                if (data.get("id") != sid or data.get("source") != "cli" or data.get("originator") not in CLI_ORIGINATORS
                        or data.get("model_provider") != "magpie" or data.get("thread_source") not in (None, "user")):
                    return "stop"
                verified = True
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
                    r"^(?:# AGENTS\.md instructions(?: for |\s*<INSTRUCTIONS>)|<environment_context>)", part
                )).strip()
                if not text and not any(part.get("type") == "input_image" for part in data.get("content", [])):
                    continue
                if asked or text != question:
                    return "stop"
                asked = True
    return "ready" if verified and complete else "waiting"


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


def unstarted(lock):
    for file in rollout_paths(lock.parent.parent, lock.stem):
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


def wait_for_replacement(pid, locks, lock, model, replacement=None):
    deadline = time.monotonic() + 90
    reason = NEW_COMPOSER_TIMEOUT
    while time.monotonic() < deadline:
        status = input_status(pid, locks, lock, model, lambda: unstarted(lock), replacement=replacement)
        if status in (NEW_THREAD_ACTIVE, 0):
            return status
        reason = status
        time.sleep(0.5)
    return reason


def finish_replacement(pid, locks, new_lock, model, prompt, question, marker=None, resume="", brief=None):
    if marker:
        if resume:
            if marker.read_text(encoding="utf-8") != resume:
                return NEW_THREAD_ACTIVE
        else:
            owner = (marker.parent / marker.name.split(".")[0] / "launch.lock").read_text(encoding="utf-8")
            resume = json.dumps(dict(target=new_lock.stem, pid=pid, model=model, owner=owner,
                                     provider=os.environ["PIRTEN_GUARD_PROVIDER"],
                                     askBranch=bool(question), created=int(time.time() * 1000)))
            marker.write_text(resume, encoding="utf-8")
    replacement = None if question else brief
    reason = wait_for_replacement(pid, locks, new_lock, model, replacement)
    if marker:
        try:
            if marker.read_text(encoding="utf-8") != resume:
                return NEW_THREAD_ACTIVE
            marker.unlink()
        except FileNotFoundError:
            return NEW_THREAD_ACTIVE
    if reason:
        return reason
    if not submit(pid, locks, new_lock, model, question or prompt, lambda: unstarted(new_lock),
                  replacement=replacement):
        return HANDOFF_UNCONFIRMED
    if not question:
        return 0
    return queued_handoff(pid, new_lock, model, question, prompt)


def claim_typing():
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
    shared = brief is not None and shared_process(pid, locks, brief["source"])
    if brief is not None and not still_current():
        return CHANGED
    status = target_status(screen(), model, shared, False)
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


class _InProcessGuardBackend:
    """Backend bound directly to an in-process PtyGuard for new-tab branch queueing."""

    name = "terminal"
    read_only = False

    def __init__(self, pid, guard):
        self.pid = pid
        self.guard = guard

    def alive(self):
        return process_alive(self.pid) and not self.guard._closed

    def read_screen(self, expected=None):
        x, above, below, visible = self.guard.screen_snapshot()
        return composer_frame(x, above, below, visible, expected)

    def send(self, text):
        self.guard.send_text(text)


def new_tab(command, locks, model, question, prompt):
    """Run Codex inside PtyGuard in the newly opened macOS terminal tab, queueing the handoff after branch query."""
    global _ACTIVE_BACKEND
    before = set(locks.glob("*.lock"))
    guard = PtyGuard([*command, question], home=locks.parent)

    def watch(active_guard, child):
        global _ACTIVE_BACKEND
        try:
            deadline = time.monotonic() + 30
            while child.poll() is None and time.monotonic() < deadline:
                created = set(locks.glob("*.lock")) - before
                targets = []
                for lock in created:
                    if UUID.fullmatch(lock.stem):
                        owner = codex_owner(lock)
                        if owner and (owner == child.pid or child.pid in parent_pids(owner, max_depth=3)):
                            targets.append((owner, lock))
                if targets:
                    if len(targets) == 1:
                        owner, lock = targets[0]
                        _ACTIVE_BACKEND = _InProcessGuardBackend(owner, active_guard)
                        queued_handoff(owner, lock, model, question, prompt)
                    break
                time.sleep(0.2)
        except (OSError, ValueError):
            pass

    return guard.run(on_started=watch)


def report_frame():
    """Log the frame's shape after a failed check. Numbers only, never text."""
    try:
        x, above, below = screen()
    except OSError:
        return
    print("pirten-frame=%d,%d,%d" % (x, len(above), len(below)), file=sys.stderr, flush=True)


def _resolve_owner(rollout, lock_file):
    lock_pid = codex_owner(lock_file)
    if not lock_pid:
        return None
    rollout_pid = codex_owner(rollout)
    if rollout_pid is not None and rollout_pid != lock_pid:
        return None
    return lock_pid


def main(saved, model, prompt, question=None, command=()):
    global _ACTIVE_BACKEND
    sid = saved.parent.name
    if not UUID.fullmatch(sid) or saved.name != "brief.json" or saved.parents[1].name != "pirten-handoff":
        return BUSY
    if any(c in prompt for c in "\r\n\x00"):
        return BUSY
    if question is not None and question != "查询当前git分支":
        return BUSY
    brief = json.loads(saved.read_text(encoding="utf-8"))
    title = brief.get("handoffTitle")
    prefix = (title + " " if title else "") + "【Pirten 自动接续 " + sid + "】"
    if brief["source"] != sid or not prompt.startswith(prefix):
        return BUSY
    home = saved.parents[2]
    locks = home / "thread-writer-locks"
    if command:
        return new_tab(command, locks, model, question, prompt)
    rollout = source_rollout(home, sid)
    if not rollout:
        return UNAVAILABLE
    version = rollout_version(rollout)
    if brief.get("sourceBytes", version[0]) != version[0]:
        return CHANGED
    marker = saved.parents[1] / (sid + ".waiting.json")
    resume = os.environ.get("PIRTEN_GUARD_RESUME")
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
        pid = _resolve_owner(rollout, locks / (sid + ".lock"))
        if not pid:
            return UNAVAILABLE
        if not os.environ.get("PIRTEN_GUARD_PROVIDER"):
            marker = None

    backend = detect_backend(pid, home=home)
    _ACTIVE_BACKEND = backend
    report_terminal_hint(backend.name)
    try:
        if resume:
            if backend.read_only:
                return NEW_THREAD_ACTIVE
            return finish_replacement(pid, locks, new_lock, model, prompt, question, marker, resume, brief)

        def still_current():
            return (
                attached(pid)
                and _resolve_owner(rollout, locks / (sid + ".lock")) == pid
                and rollout_version(rollout) == version
            )

        try:
            reason = prepare_handoff(pid, locks, model, rollout, version, brief, still_current)
        except ConsoleError as exc:
            return io_failure(exc.stage, exc.code, before_input=True)
        if reason:
            if reason != BACKGROUND:
                report_frame()
            return reason
        return switch(pid, locks, model, prompt, still_current, question=question, brief=brief, marker=marker)
    finally:
        _ACTIVE_BACKEND = None


def run_wrap(argv):
    if argv and argv[0] == "--":
        argv = argv[1:]
    if not argv:
        print("usage: same_tab_macos.py --wrap -- <codex> [args...]", file=sys.stderr)
        return 2
    return PtyGuard(argv).run()


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "--wrap":
        sys.exit(run_wrap(sys.argv[2:]))
    question = sys.argv[4] if len(sys.argv) > 4 else None
    cmd = tuple(sys.argv[5:])
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    try:
        status = main(Path(sys.argv[1]), sys.argv[2], sys.argv[3], question, cmd)
    except ConsoleError as exc:
        status = io_failure(exc.stage, exc.code)
    except OSError as exc:
        status = io_failure("file", getattr(exc, "errno", None) or 0)
    sys.exit(status)
