"""Offline console replay. No Codex process or network connection is used."""

import io
import json
import sqlite3
import sys
import unittest
from contextlib import closing
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
if sys.platform == "win32":
    import same_tab as tab
else:
    # No console calls are made in these replays. Stub DLL loading at import.
    import ctypes
    with patch.object(ctypes, "WinDLL", create=True):
        import same_tab as tab


def display_path(path):
    return path if sys.platform == "win32" else path.replace("\\", "/")


# Exercise the real reader only with a fake kernel and fake rows; setUp
# replaces tab.screen itself for the higher level keyboard replays.
read_screen = tab.screen
send_keys = tab.send
claim_first_key = tab.claim_typing
MODEL = "pirten/example"
QUESTION = "查询当前git分支"
ERROR = "■ pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）"
EMPTY = "› Ask Codex to do anything"
IDLE = (2, [ERROR, "", EMPTY], ["", "  workbuddy Credits 100/200", "  ? for shortcuts"])
PICKER = [
    "Where should the new conversation run?",
    "",
    "› 1. Use current Git worktree   Keep using the current working directory",
    "  2. Create new Git worktree    Create a separate checkout of this repository in another directory",
    "",
    "  enter select · esc back",
]


def with_sidebar(frame, width=36, title="Group: Project"):
    """Model physical console cells, with a one-cell margin after the divider."""
    x, rows, footer = frame
    lines = [(title if i % 2 else "  Inactive · master").ljust(width) + "│ " + line
             for i, line in enumerate(rows + footer)]
    return x + width + 2 if x >= 0 else -1, lines[:len(rows)], lines[len(rows):]


class TerminalReplay(unittest.TestCase):
    def setUp(self):
        # Fail closed if any test tries to access a real console or owner.
        for name in ("kernel", "rm"):
            guard = patch.object(tab, name, object())
            guard.start()
            self.addCleanup(guard.stop)
        self.time = 0
        self.rollout = Mock()
        self.rollout.stat.return_value.st_size = 1024
        self.rollout.stat.return_value.st_mtime_ns = 7
        self.version = (1024, 7)
        self.locks = Mock()
        self.new = Path("01234567-89ab-7000-8000-000000000002.lock")
        self.sent = []
        self.frame = IDLE
        self.locks.glob.return_value = []
        patches = patch.multiple(
            tab, time=SimpleNamespace(monotonic=lambda: self.time, sleep=self.advance),
            attached=lambda pid: pid == 42, codex_owner=lambda file: 42,
            screen=lambda expected=None: self.frame, send=self.send,
        )
        patches.start()
        self.addCleanup(patches.stop)

    def test_compact_requires_the_native_suggestion_and_an_exact_echo(self):
        command = "/compact"
        echo = "› /compact"
        suggestion = "› /compact  summarize conversation to prevent hitting the context limit"
        frame = (len(echo), [suggestion, echo], [MODEL])
        self.assertEqual(tab.composer_status(frame, MODEL, command), 0)
        for rows in [[echo], [suggestion], ["› /new  Start new", echo], [suggestion, echo + " 我的草稿"]]:
            self.assertNotEqual(tab.composer_status((len(echo), rows, [MODEL]), MODEL, command), 0)

    def test_private_compact_does_not_type_over_a_draft_or_confirm_after_cancellation(self):
        with TemporaryDirectory() as directory, patch.dict(tab.os.environ, {"CODEX_HOME": directory}), \
                patch.object(tab, "kernel", Mock()), patch.object(tab, "other_writers", return_value=set()):
            sid = self.new.stem
            file = Path(directory) / "sessions" / ("rollout-test-" + sid + ".jsonl")
            file.parent.mkdir()
            file.write_bytes(b"checked")
            job = dict(file=str(file), bytes=file.stat().st_size, model=MODEL, id=sid, text="/compact")
            self.frame = (3, [ERROR, "› a"], [MODEL])
            self.assertEqual(tab.compact_console(job, lambda *_: True), tab.BUSY)
            self.assertEqual(self.sent, [])
            self.frame = IDLE
            def show_menu(pid, text):
                self.sent.append(text)
                self.frame = (10, ["› /compact  summarize", "› /compact"], [MODEL])
            with patch.object(tab, "send", show_menu):
                result = tab.compact_console(job, lambda stage, _: stage == "ready")
            self.assertEqual(result, tab.HANDOFF_UNCONFIRMED)
            self.assertEqual(self.sent, ["/compact"])

    def advance(self, seconds):
        self.time += seconds

    def send(self, pid, text):
        self.assertEqual(pid, 42)
        self.sent.append(text)
        if text != "\r":
            self.frame = (2 + len(text), ["› " + text], ["", MODEL])
        elif self.sent == ["/new", "\r"] and self.picker is not None:
            self.frame = (0, self.picker[:1], self.picker[1:])
        else:
            self.locks.glob.return_value = [self.new]
            self.frame = (2, [EMPTY], ["", MODEL])

    def test_delayed_redraw_then_current_worktree(self):
        self.picker = PICKER
        with patch.object(tab, "screen", side_effect=lambda: IDLE if self.time > 0.4 else (0, [], [])):
            self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "\r", "交接内容", "\r"])

    def test_direct_new_has_no_extra_enter(self):
        self.picker = None
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "交接内容", "\r"])

    def test_tall_window_skips_only_padding_after_a_short_turn(self):
        rows = ["› local-test", ERROR] + [""] * 24 + [EMPTY]
        self.assertTrue(tab.composer_matches((2, rows, [MODEL]), MODEL, check_error=True))
        rows[2:2] = ["other content"] * 18
        self.assertFalse(tab.composer_matches((2, rows, [MODEL]), MODEL, check_error=True))

    def welcome(self, path=r"~\Desktop\游戏题材候选库-100个", prompt=EMPTY):
        return (2, ["  >_ OpenAI Codex (v0.180.0)", "     " + display_path(path), "  permissions: YOLO mode",
                    "", "    ⠀⠉⢀⣀⠈⠉", "", prompt], ["", MODEL, "← for agents · ? for shortcuts"])

    def outgoing(self):
        old = Path("01234567-89ab-7000-8000-000000000001.lock")
        self.locks.glob.return_value = [old, self.new]
        self.frame = self.welcome()
        return {"source": old.stem, "cwd": str(Path.home() / "Desktop" / "游戏题材候选库-100个")}

    def test_same_directory_welcome_sends_once_while_old_writer_is_open(self):
        brief = self.outgoing()
        self.picker = None
        self.frame = IDLE
        self.locks.glob.return_value = self.locks.glob.return_value[:1]

        def redraw(pid, text):
            self.send(pid, text)
            if self.sent == ["/new", "\r"]:
                self.outgoing()
            if text == "交接内容":
                self.frame = self.welcome(prompt="› " + text)

        with patch.object(tab, "send", side_effect=redraw):
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", brief=brief), 0)
        self.assertLess(self.time, 5)
        self.assertEqual(self.sent, ["/new", "\r", "交接内容", "\r"])

    def test_real_welcome_after_new_carries_a_tip_and_may_be_narrow(self):
        # Codex 0.180.0 always adds a tip after /new (is_first_run is false), shows
        # permissions only in YOLO mode and shortens the directory in a narrow pane.
        tip = ["", "  Tip: Use /fork to branch the current chat without losing", "  the original."]
        brief = self.outgoing()
        for path, permissions, sidebar in product(
                (r"~\Desktop\游戏题材候选库-100个", r"~\…\游戏题材候选库-100个"),
                (["  permissions: YOLO mode"], []), (False, True)):
            frame = (2, ["  >_ OpenAI Codex (v0.180.0)", "     " + display_path(path), *permissions, *tip, "", EMPTY],
                     ["", MODEL, "← for agents · ? for shortcuts"])
            frame = with_sidebar(frame) if sidebar else frame
            self.assertTrue(tab.welcome_page(frame, brief["cwd"]), (path, permissions, sidebar))
        for extra in ("• 上一轮回复", "■ 上一轮报错"):
            frame = self.welcome()
            frame[1].insert(-1, extra)
            self.assertFalse(tab.welcome_page(frame, brief["cwd"]), extra)
        self.assertFalse(tab.welcome_page(self.welcome(r"~\…\其他项目"), brief["cwd"]))

    def test_shortened_welcome_requires_a_recognizable_project_and_parent(self):
        brief = self.outgoing()
        for shown in ("…", r"~\…", r"~\Desktop\游戏…个", r"…\游戏题材候选库-100个",
                      r"~\另一个目录\…\游戏题材候选库-100个"):
            self.frame = self.welcome(shown)
            self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "交接内容", replacement=brief))
        self.assertEqual(self.sent, [])

    def test_tip_and_shortened_path_have_one_submission_with_old_writer_open(self):
        brief = self.outgoing()
        def redraw(text):
            self.frame = self.welcome(r"~\…\游戏题材候选库-100个", text)
            self.frame[1].insert(-1, "  Tip: Use /fork to branch the current chat")
        def send(pid, text):
            self.sent.append(text)
            redraw("› " + text)
        redraw(EMPTY)
        with patch.object(tab, "send", side_effect=send):
            self.assertEqual(tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                    brief=brief), 0)
        self.assertEqual(self.sent, ["交接内容", "\r"])
        self.assertLess(self.time, 5)

    def test_welcome_requires_source_directory_no_history_and_no_third_writer(self):
        brief = self.outgoing()
        history = self.welcome()
        history[1].insert(-1, "› 上一条消息")
        for frame in (self.welcome(r"~\Desktop\其他项目"), history, self.welcome(prompt="› 用户草稿")):
            self.frame = frame
            self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "交接内容", replacement=brief))
        self.frame = self.welcome()
        self.locks.glob.return_value.append(Path("01234567-89ab-7000-8000-000000000003.lock"))
        self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "交接内容", replacement=brief))
        self.assertEqual(self.sent, [])

    def replay_shared_replacement(self, change=None, stage="paste"):
        self.sent.clear()
        self.time = 0
        brief = self.outgoing()
        peer = Path("01234567-89aa-7000-8000-000000000003.lock")
        if change == "another_new":
            peer = Path("01234567-89ac-7000-8000-000000000003.lock")
        if stage == "wait":
            self.locks.glob.return_value.append(peer)
        with TemporaryDirectory() as root:
            marker = Path(root) / (brief["source"] + ".waiting.json")
            owner = Path(root) / brief["source"] / "launch.lock"
            owner.parent.mkdir()
            owner.write_text("123")
            source = Path(root) / "source"
            source.write_bytes(b"limit")
            brief["sourceBytes"] = source.stat().st_size

            def read(expected=None):
                if stage != "wait" and not self.time and peer not in self.locks.glob.return_value:
                    # A background writer appears between readiness and paste.
                    self.locks.glob.return_value.append(peer)
                text = "› 交接内容" if self.sent else EMPTY
                if changed("directory"):
                    return self.welcome(r"C:\elsewhere", text)
                if changed("draft"):
                    return self.welcome(prompt=text + " 用户追加")
                frame = self.welcome(prompt=text)
                if changed("model"):
                    frame[2][1] = "other/model"
                if changed("wrapped"):
                    frame[2].insert(0, "用户输入的下一行")
                if changed("menu"):
                    frame[2].append("enter select · esc back")
                return frame

            def changed(kind):
                return change == kind and (bool(self.sent) if stage == "enter" else self.time > 0)

            def tick(seconds):
                self.advance(seconds)
                if changed("receipt"):
                    owner.write_text('{"reader":"another"}')
                if changed("source"):
                    source.write_bytes(b"another turn")
                if changed("writer"):
                    self.locks.glob.return_value.append(peer.with_name(peer.name.replace("89aa", "89a9")))
                if changed("closed"):
                    self.locks.glob.return_value = [self.new]

            def write(pid, text):
                self.assertFalse(marker.exists())
                self.send(pid, text)

            with patch.dict(tab.os.environ, {"PIRTEN_GUARD_PROVIDER": "pirten"}), \
                    patch.object(tab.time, "time", create=True, return_value=1000), \
                    patch.object(tab.time, "sleep", tick), patch.object(tab, "screen", read), \
                    patch.object(tab, "send", write), patch.object(tab.sys, "stderr", io.StringIO()), \
                    patch.object(tab, "source_rollout", return_value=source), \
                    patch.object(tab, "unstarted", side_effect=lambda lock: not changed("turn")), \
                    patch.object(tab, "codex_owner", side_effect=lambda p: 99 if changed("pid") else 42):
                result = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                marker, brief=brief)
            self.assertFalse(marker.exists())
            return result

    def test_background_writers_rechecked_on_the_identified_replacement_only(self):
        for stage in ("wait", "paste"):
            for change in (None, "closed"):
                with self.subTest(stage=stage, change=change):
                    self.assertEqual(self.replay_shared_replacement(change, stage), 0)
                    self.assertEqual(self.sent, ["交接内容", "\r"])
                    self.assertLess(self.time, 1)

    def test_shared_replacement_cancels_on_draft_or_takeover_before_each_key(self):
        for stage, change in product(("paste", "enter"), ("draft", "directory", "wrapped", "model",
                                                          "menu", "turn", "receipt", "source", "pid", "writer")):
            with self.subTest(stage=stage, change=change):
                self.assertNotEqual(self.replay_shared_replacement(change, stage), 0)
                self.assertEqual(self.sent, ["交接内容"] if stage == "enter" else [])

    def test_a_second_new_conversation_in_the_same_directory_cancels_the_handoff(self):
        for stage in ("wait", "paste"):
            self.assertNotEqual(self.replay_shared_replacement("another_new", stage), 0)
            self.assertEqual(self.sent, [])

    def test_pinned_source_does_not_authorize_other_writers_or_branch_input(self):
        brief = self.outgoing()
        self.locks.glob.return_value.append(Path("01234567-89aa-7000-8000-000000000003.lock"))
        with patch.dict(tab.os.environ, {"PIRTEN_GUARD_PID":"42", "PIRTEN_GUARD_ALLOW_SHARED":"1"}):
            self.assertTrue(tab.shared_process(42, self.locks, brief["source"]))
            self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "交接内容", replacement=brief))
            self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, QUESTION))
        self.assertEqual(self.sent, [])

    def test_writer_conflict_after_new_never_requests_a_pre_key_focus_retry(self):
        brief = self.outgoing()
        self.locks.glob.return_value = [self.new, Path("01234567-89ab-7000-8000-000000000003.lock")]
        stream = io.StringIO()
        with patch.dict(tab.os.environ, {"PIRTEN_GUARD_PROVIDER": "pirten"}, clear=False), \
                patch.object(tab.sys, "stderr", stream):
            self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "交接内容", replacement=brief))
        self.assertEqual(self.sent, [])
        self.assertEqual(stream.getvalue(), "pirten-check=paste-19\n")

    def test_welcome_user_turn_or_branch_query_never_uses_shared_writer(self):
        brief = self.outgoing()
        with patch.object(tab, "unstarted", return_value=False):
            self.assertEqual(tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                    brief=brief), tab.NEW_THREAD_ACTIVE)
        self.assertEqual(tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", QUESTION,
                                                brief=brief), tab.NEW_WRITER_TIMEOUT)
        self.assertEqual(self.sent, [])

    def test_welcome_rechecks_directory_and_activity_after_paste(self):
        for switched in (False, True):
            brief = self.outgoing()
            self.sent.clear()

            def redraw(pid, text):
                self.sent.append(text)
                self.frame = self.welcome("C:\\other" if switched else brief["cwd"], "› " + text)

            with patch.object(tab, "send", side_effect=redraw), \
                    patch.object(tab, "unstarted", side_effect=lambda lock: switched or not self.sent):
                self.assertEqual(tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                        brief=brief), tab.HANDOFF_UNCONFIRMED)
            self.assertEqual(self.sent, ["交接内容"])

    def test_codex_0180_keeps_old_writer_for_a_minute(self):
        self.picker = None
        old = Path("01234567-89ab-7000-8000-000000000001.lock")
        def writers(pattern):
            if len(self.sent) < 2:
                return [old]
            return [old, self.new] if self.time < 61 else [self.new]

        def checked_send(pid, text):
            if len(self.sent) >= 2:
                self.assertGreaterEqual(self.time, 61)
            self.send(pid, text)

        self.locks.glob.side_effect = writers
        with patch.object(tab, "send", side_effect=checked_send):
            result = tab.switch(42, self.locks, MODEL, "交接内容", brief={"source": old.stem})
        self.assertEqual(result, 0)
        self.assertLess(self.time, 63)
        self.assertEqual(self.sent, ["/new", "\r", "交接内容", "\r"])

    def test_user_took_over_while_waiting_even_if_composer_is_empty_again(self):
        self.picker = None
        old = Path("01234567-89ab-7000-8000-000000000001.lock")
        self.locks.glob.side_effect = lambda pattern: (
            [old] if len(self.sent) < 2 else [old, self.new] if self.time < 61 else [self.new])
        with TemporaryDirectory() as root:
            home = Path(root)
            self.new = home / "thread-writer-locks" / self.new.name
            stamp = tab.datetime.fromtimestamp(int(self.new.stem.replace("-", "")[:12], 16) / 1000)
            folder = home / "sessions" / stamp.strftime("%Y/%m/%d")
            folder.mkdir(parents=True)
            file = folder / ("rollout-test-" + self.new.stem + ".jsonl")
            def user_turn(seconds):
                self.advance(seconds)
                if self.time >= 20 and not file.exists():
                    file.write_text('{"type":"event_msg","payload":{"type":"task_started"}}\n')
            with patch.object(tab.time, "sleep", side_effect=user_turn):
                result = tab.switch(42, self.locks, MODEL, "交接内容", brief={"source": old.stem})
            self.assertEqual(result, tab.NEW_THREAD_ACTIVE)
            self.assertLess(self.time, 21)
        self.assertEqual(self.sent, ["/new", "\r"])

    def test_manual_turn_after_paste_cancels_enter(self):
        self.picker = None
        with patch.object(tab, "unstarted", side_effect=lambda lock: "交接内容" not in self.sent):
            result = tab.switch(42, self.locks, MODEL, "交接内容")
        self.assertEqual(result, tab.HANDOFF_UNCONFIRMED)
        self.assertEqual(self.sent, ["/new", "\r", "交接内容"])

    def test_transient_redraw_at_paste_and_enter_rereads_without_resending(self):
        # 10:31:07 thread/start -> 10:31:10 handoff-text-unconfirmed.
        # A six-second echo timeout cannot explain this interval. Replay
        # both one-shot checks. The original frame was not recorded.
        for shared, failed_read, blanks in product((False, True), (2, 4), (1, 2)):
            with self.subTest(shared=shared, failed_read=failed_read, blanks=blanks):
                self.sent.clear()
                brief = self.outgoing()
                if not shared:
                    self.locks.glob.return_value = [self.new]
                count = 0
                def redraw(expected=None):
                    nonlocal count
                    count += 1
                    if failed_read <= count < failed_read + blanks:
                        return -1, [], []
                    return self.welcome(prompt="› 交接内容" if self.sent else EMPTY)
                with patch.object(tab, "screen", side_effect=redraw):
                    before = self.time
                    outcome = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                     brief=brief)
                self.assertEqual(outcome, 0)
                self.assertEqual(self.sent, ["交接内容", "\r"])
                self.assertLess(self.time - before, 1)

    def test_paste_16_after_welcome_recovers_without_another_new(self):
        # 10:40:30 thread/start, 10:40:33 paste-16. The first readiness
        # check passed. Simulate focus loss since the screen was not logged.
        hint = "← for agents · ? for shortcuts     ⚠ 1 warning · f2 to view"
        for hidden, shared in product((True, False), repeat=2):
            with self.subTest(hidden=hidden, shared=shared):
                brief = self.outgoing()
                if not shared:
                    self.locks.glob.return_value = [self.new]
                self.sent.clear()
                self.time = 0
                read = 0
                def screen(expected=None):
                    nonlocal read
                    read += 1
                    _, rows, _ = self.welcome(prompt="› 交接内容" if self.sent else EMPTY)
                    status = ["", "GPT-6.3 Astra · 凡人 xhigh fast · D:/demo", hint]
                    if read > 1 and self.time < 1.2:
                        return (-1 if hidden else 0), rows, status
                    return 2, rows, status
                with patch.object(tab, "screen", side_effect=screen):
                    code = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                  brief=brief)
                self.assertEqual(code, 0)
                self.assertEqual(self.sent, ["交接内容", "\r"])
                self.assertGreaterEqual(self.time, 1.2)
                self.assertLess(self.time, 2)

    def test_draft_owner_or_turn_change_while_paste_waits_sends_nothing(self):
        for reason in ("draft", "owner", "turn", "wrong_model", "closed"):
            with self.subTest(reason=reason):
                self.time = 0
                self.sent.clear()
                brief = self.outgoing()
                reads = 0
                def screen(expected=None):
                    nonlocal reads
                    reads += 1
                    if reads == 1:
                        return self.welcome()
                    if reads == 2:
                        return (0, *self.welcome()[1:])
                    if reason == "draft" and reads == 3:
                        return self.welcome(prompt="› 用户正在输入")
                    if reason == "wrong_model":
                        return 2, self.welcome()[1], ["other/model"]
                    return self.welcome()
                with patch.object(tab, "screen", side_effect=screen), \
                        patch.object(tab, "attached", side_effect=lambda _: reason != "closed" or reads < 2), \
                        patch.object(tab, "codex_owner", side_effect=lambda _: 99 if reason == "owner" and reads >= 2 else 42), \
                        patch.object(tab, "unstarted", side_effect=lambda _: reason != "turn" or reads < 2):
                    self.assertNotEqual(tab.finish_replacement(42, self.locks, self.new, MODEL,
                                                               "交接内容", None, brief=brief), 0)
                self.assertEqual(self.sent, [])
                self.assertLess(self.time, 10)

    def test_before_enter_focus_recovers_without_repeating_the_paste(self):
        brief = self.outgoing()
        def screen(expected=None):
            if not self.sent:
                return self.welcome()
            x, rows, footer = self.welcome(prompt="› 交接内容")
            return (-1 if 0.2 <= self.time < 0.9 else x), rows, footer
        with patch.object(tab, "screen", side_effect=screen):
            self.assertEqual(tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                    brief=brief), 0)
        self.assertEqual(self.sent, ["交接内容", "\r"])

    def test_focus_wait_is_bounded_and_never_submits_after_a_takeover(self):
        for stage, change in product(("paste", "enter"), ("timeout", "draft", "menu", "route", "writer", "cwd")):
            with self.subTest(stage=stage, change=change):
                brief = self.outgoing()
                self.sent.clear()
                self.time = 0
                checks = 0

                def screen(expected=None):
                    nonlocal checks
                    checks += 1
                    prompt = "› 交接内容" if self.sent else EMPTY
                    normal = self.welcome(prompt=prompt)
                    # First read, and (for Enter) paste and echo checks succeed.
                    n = checks - (1 if stage == "paste" else 3)
                    if n <= 0 or (n > 3 and change != "timeout"):
                        return normal
                    _, rows, footer = normal
                    if n == 3:
                        if change == "draft":
                            rows[-1] = "› 用户输入" if not self.sent else prompt + " 用户追加"
                        if change == "route":
                            footer[1] = "other/example"
                        if change == "menu":
                            footer.append("↑ previous · ↓ next · enter expand · esc back")
                        if change == "cwd":
                            return -1, *self.welcome(r"C:\elsewhere", prompt)[1:]
                    if n == 2 and change == "writer":
                        self.locks.glob.return_value.append(Path("01234567-89ab-7000-8000-000000000003.lock"))
                    return -1, rows, footer

                with patch.object(tab, "screen", side_effect=screen):
                    result = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None, brief=brief)
                self.assertEqual(result, tab.HANDOFF_UNCONFIRMED)
                self.assertEqual(self.sent, ["交接内容"] if stage == "enter" else [])
                self.assertLess(self.time, 5.5 if change == "timeout" else 1)
                if change == "timeout":
                    self.assertGreaterEqual(self.time, 5)

    def test_losing_the_old_writer_does_not_drop_the_welcome_directory_check(self):
        for stage, other, blank in product(("paste", "enter"), (False, True), (False, True)):
            with self.subTest(stage=stage, other=other, blank=blank):
                brief = self.outgoing()
                self.sent.clear()
                reads = 0

                def screen(expected=None):
                    nonlocal reads
                    reads += 1
                    prompt = "› 交接内容" if self.sent else EMPTY
                    if reads == (2 if stage == "paste" else 4):
                        # The outgoing thread releases its writer during a redraw.
                        self.locks.glob.return_value = [self.new]
                        if blank:
                            return -1, [], []
                        return -1, *self.welcome(prompt=prompt)[1:]
                    if other and len(self.locks.glob.return_value) == 1:
                        return self.welcome(r"C:\elsewhere", prompt)
                    return self.welcome(prompt=prompt)

                with patch.object(tab, "screen", side_effect=screen):
                    result = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None, brief=brief)
                self.assertEqual(result, tab.HANDOFF_UNCONFIRMED if other else 0)
                prior = ["交接内容"] if stage == "enter" else []
                self.assertEqual(self.sent, prior if other else ["交接内容", "\r"])

    def test_welcome_cursor_above_input_waits_for_real_focus_before_each_key(self):
        # A frame split above the prompt produces paste-16 with one writer
        # and paste-19 while the source is still open. Neither log stores rows.
        for shared, sidebar in product((False, True), repeat=2):
            with self.subTest(shared=shared, sidebar=sidebar):
                brief = self.outgoing()
                if not shared:
                    self.locks.glob.return_value = [self.new]
                self.sent.clear()
                self.time = 0
                first = True
                sent_at = []
                def screen(expected=None):
                    nonlocal first
                    x, rows, footer = self.welcome(prompt="› 交接内容" if self.sent else EMPTY)
                    if not first and (self.time < 0.6 or 0.8 <= self.time < 1.4):
                        # A visible cursor parked in the title is never proof of focus.
                        x, rows, footer = 0, rows[:2], rows[2:] + footer
                    first = False
                    frame = with_sidebar((x, rows, footer)) if sidebar else (x, rows, footer)
                    return tab.composer_frame(*frame, True, expected)
                def send(pid, text):
                    sent_at.append(self.time)
                    self.send(pid, text)
                with patch.object(tab, "screen", side_effect=screen), patch.object(tab, "send", side_effect=send):
                    result = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None, brief=brief)
                self.assertEqual(result, 0)
                self.assertEqual(self.sent, ["交接内容", "\r"])
                self.assertGreaterEqual(sent_at[0], 0.6)
                self.assertGreaterEqual(sent_at[1], 1.4)
                self.assertLess(self.time, 2)

    def test_welcome_cursor_above_input_never_ignores_a_takeover(self):
        for change in ("draft", "directory", "model", "menu", "history", "writer", "timeout",
                       "source_closed", "continued_draft"):
            with self.subTest(change=change):
                brief = self.outgoing()
                self.sent.clear()
                self.time = 0
                reads = 0
                def screen(expected=None):
                    nonlocal reads
                    reads += 1
                    if reads == 1 or (reads > 3 and change != "timeout"):
                        return self.welcome()
                    _, rows, footer = self.welcome()
                    if reads == 2 and change == "source_closed":
                        self.locks.glob.return_value = [self.new]
                    if reads == 3:
                        if change == "source_closed":
                            return self.welcome(r"C:\other")
                        if change == "continued_draft":
                            return 2, rows, ["用户输入的下一行", *footer]
                        if change == "draft":
                            rows[-1] = "› 已有草稿"
                        if change == "directory":
                            rows[1] = r"C:\other"
                        if change == "model":
                            footer[1] = "other/model"
                        if change == "menu":
                            footer.append("enter select · esc back")
                        if change == "history":
                            rows.insert(-1, "• 上一轮回复")
                        if change == "writer":
                            self.locks.glob.return_value.append(Path("01234567-89ab-7000-8000-000000000003.lock"))
                    return 0, rows[:2], rows[2:] + footer
                with patch.object(tab, "screen", side_effect=screen):
                    result = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None, brief=brief)
                self.assertEqual(result, tab.HANDOFF_UNCONFIRMED)
                self.assertEqual(self.sent, [])
                self.assertLess(self.time, 5.5 if change == "timeout" else 1)
                if change == "timeout":
                    self.assertGreaterEqual(self.time, 5)

    def test_confirmation_failures_only_report_the_stage_and_code(self):
        for stage, code in [("paste", 16), ("echo", 17), ("enter", 16)]:
            with self.subTest(stage=stage):
                self.sent.clear()
                stream = io.StringIO()
                def redraw(expected=None):
                    if stage == "paste" or (stage == "enter" and self.time >= 0.25):
                        return 7, ["› private draft"], [MODEL]
                    if stage == "echo" or not self.sent:
                        return 2, [EMPTY], [MODEL]
                    return 8, ["› private prompt"], [MODEL]
                self.time = 0
                with patch.dict(tab.os.environ, {"PIRTEN_GUARD_PROVIDER": "pirten"}), \
                        patch.object(tab.sys, "stderr", stream), patch.object(tab, "screen", side_effect=redraw):
                    self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "private prompt"))
                self.assertEqual(stream.getvalue(), f"pirten-check={stage}-{code}\n")
                self.assertEqual(self.sent, [] if stage == "paste" else ["private prompt"])

    def test_late_redraw_does_not_submit_into_a_changed_thread_or_draft(self):
        for takeover in ("active", "directory", "draft", "writer", "blank"):
            with self.subTest(takeover=takeover):
                brief = self.outgoing()
                self.sent.clear()
                count = 0
                def redraw(expected=None):
                    nonlocal count
                    count += 1
                    if count == 4 or (count > 4 and takeover == "blank"):
                        return -1, [], []
                    path = "C:\\other" if count > 4 and takeover == "directory" else brief["cwd"]
                    text = "› 交接内容" if self.sent else EMPTY
                    if count > 4 and takeover == "draft":
                        text += " 用户追加"
                    return self.welcome(path, text)
                def owners(lock):
                    return 99 if count >= 4 and takeover == "writer" else 42
                with patch.object(tab, "screen", side_effect=redraw), \
                        patch.object(tab, "codex_owner", side_effect=owners), \
                        patch.object(tab, "unstarted", side_effect=lambda _: count < 4 or takeover != "active"):
                    outcome = tab.finish_replacement(42, self.locks, self.new, MODEL, "交接内容", None,
                                                     brief=brief)
                self.assertEqual(outcome, tab.HANDOFF_UNCONFIRMED)
                self.assertEqual(self.sent, ["交接内容"])
                self.assertLessEqual(count, 6)

    def test_host_restart_resumes_exact_new_writer_once_without_new_command(self):
        sid = "01234567-89ab-7000-8000-000000000001"
        prompt = "【Pirten 自动接续 " + sid + "】读取交接摘要"
        with TemporaryDirectory() as root, patch.dict(tab.os.environ, {"PIRTEN_GUARD_PROVIDER": "pirten"}):
            home = Path(root)
            saved = home / "pirten-handoff" / sid / "brief.json"
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({"source": sid, "sourceBytes": 5}), encoding="utf-8")
            saved.with_name("launch.lock").write_text("123")
            stamp = tab.datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
            folder = home / "sessions" / stamp.strftime("%Y/%m/%d")
            folder.mkdir(parents=True)
            (folder / ("rollout-test-" + sid + ".jsonl")).write_text("hello")
            self.new = home / "thread-writer-locks" / self.new.name
            marker = saved.parents[1] / (sid + ".waiting.json")
            self.picker = None
            self.frame = (2, [EMPTY], ["", MODEL])
            with patch.object(tab.time, "time", create=True, return_value=1000), patch.object(tab, "kernel", Mock()):
                with patch.object(tab, "wait_for_replacement", side_effect=SystemExit), self.assertRaises(SystemExit):
                    tab.finish_replacement(42, self.locks, self.new, MODEL, prompt, None, marker)
                raw = marker.read_text()
                self.assertEqual(json.loads(raw)["target"], self.new.stem)
                tab.os.environ["PIRTEN_GUARD_RESUME"] = raw
                with patch.object(tab, "codex_owner", return_value=99):
                    self.assertEqual(tab.main(saved, MODEL, prompt), tab.NEW_THREAD_ACTIVE)
                self.assertEqual(self.sent, [])
                self.assertEqual(tab.main(saved, MODEL, prompt), 0)
                self.assertFalse(marker.exists())
                self.assertEqual(self.sent, [prompt, "\r"])

    def test_classic_layout_full_handoff(self):
        limits = ([ERROR], ["■ 当前会话已达 100 轮上限，", "请新开会话继续"],
                  ["■ 当前会话已达 130 轮上限，", "请新开会话继续"],
                  ["■ 本会话累计调用已达 140 次上限，", "请新开会话继续"],
                  ["■ 当前会话输入上下文已接近 400K 上限，", "请直接新开一个会话继续"],
                  ["■ 当前会话上下文已接近 250K 上限，", "请直接新开一个会话继续"])
        menus = ([], ["› /new  start a new chat during a conversation", ""],
                 ["› /new  start a new chat", ""])
        footers = (["", MODEL], ["", "? for shortcuts"],
                   ["", "  workbuddy Credits 100/200"], ["", "  workbuddy Credits 100% Extra credits 25%"])
        prompt = "【Pirten 自动接续】请用 UTF-8 读取交接文件，保留修改，继续任务"

        def redraw(expected=None):
            x, rows, footer = self.frame
            if self.frame == IDLE:
                rows = [*limit, "", EMPTY]
            if rows[-1] == EMPTY:
                footer = idle_footer
            elif self.sent == ["/new"]:
                rows = [*limit, *menu, "› /new"]
                footer = []
            elif self.sent and self.sent[-1] == prompt:
                rows = ["› " + prompt[:12], "  " + prompt[12:]]
                footer = []
            return tab.composer_frame(x, rows, footer, visible, expected)

        for limit, menu, idle_footer, visible, picker in product(
                limits, menus, footers, (False, True), (None, PICKER)):
            with self.subTest(limit=limit, menu=menu, footer=idle_footer, visible=visible, picker=bool(picker)):
                self.sent.clear()
                self.frame = IDLE
                self.picker = picker
                self.locks.glob.return_value = []
                with patch.object(tab, "screen", side_effect=redraw):
                    self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
                    self.assertEqual(tab.switch(42, self.locks, MODEL, prompt), 0)
                self.assertEqual(self.sent, ["/new", "\r"] + (["\r"] if picker else []) + [prompt, "\r"])

    def test_classic_layout_protects_user_input_and_other_commands(self):
        for text, menu, x in [("/new draft", "/new", 6), ("/new", "/newer", 6),
                              ("/new", "/resume", 6), ("/new", "/new", 3)]:
            rows = ["› " + menu + "  start a new chat", "", "› " + text]
            frame = tab.composer_frame(x, rows, [], False, "/new")
            self.assertFalse(tab.composer_matches(frame, MODEL, "/new"))
        for prompt in ("› draft", "› /new", "› Ask Codex to do anything!"):
            frame = tab.composer_frame(2, [ERROR, prompt], ["workbuddy Credits 100/200"], False)
            self.assertFalse(tab.composer_matches(frame, MODEL, check_error=True))
        for footer in (["workbuddy Credits"], ["workbuddy Credits 100/200", "→ other/model"]):
            frame = tab.composer_frame(2, [ERROR, EMPTY], footer, False)
            self.assertFalse(tab.composer_matches(frame, MODEL, check_error=True))
        self.assertEqual(self.sent, [])

    def test_sidebar_through_new_picker_and_handoff(self):
        self.picker = PICKER
        self.frame = (2, ['■ {"message":"pirten: 当前会话已达 100 轮上限，',
                          '请新开会话继续（前面已完成对话不受影响）"}', "", EMPTY],
                      ["", "  → " + MODEL + "  Plan", "  ? for shortcuts"])

        def redraw(expected=None):
            x, rows, footer = self.frame
            if rows == PICKER[:1]:
                x = -1  # picker has no text cursor
            return with_sidebar((x, rows, footer), 36 if not self.sent else 42)

        with patch.object(tab, "screen", side_effect=redraw):
            self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "\r", "交接内容", "\r"])

    def test_sidebar_wrapped_prompt_and_context_limit(self):
        rows = ["■ 当前会话上下文已接近 250K 上限，", "请直接新开一个会话继续", EMPTY]
        frame = with_sidebar((2, rows, [MODEL]), width=24)
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))
        frame = with_sidebar((6, ["› 请读取交接", "文件继续"], ["", MODEL]))
        self.assertTrue(tab.composer_matches(frame, MODEL, "请读取交接文件继续"))
        self.assertFalse(tab.composer_matches(frame, MODEL, "请读取交接文件"))

    def test_hidden_cursor_full_handoff_when_slash_menu_replaces_shortcut(self):
        limit = "■ pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续"
        menu = "› /new  start a new chat during a conversation"
        meter = "→ workbuddy-ai/kimi-k3.2-flash workbuddy-ai Credits 0% Extra credits 39% Total credits 34%"
        prompt = "【Pirten 自动接续】请用 UTF-8 读取交接文件，并继续原任务"

        def redraw(expected=None):
            x, rows, footer = self.frame
            idle = rows[-1] == EMPTY
            if self.frame == IDLE:
                rows = [limit, "", EMPTY]
            if self.sent == ["/new"]:
                rows = [limit, menu, "", "› /new"]
                footer = ["", meter, ""]
            if self.sent and self.sent[-1] == prompt:
                rows = ["› " + prompt[:15], "  " + prompt[15:]]
                footer = ["", MODEL, ""]
            x, rows, footer = with_sidebar((x, rows, footer))
            if idle:
                footer[-1] = tab.SIDEBAR_HINT.ljust(36) + "│ ? for shortcuts"
            return tab.composer_frame(x, rows, footer, False, expected)

        for self.picker in (None, PICKER):
            self.sent.clear()
            self.frame = IDLE
            self.locks.glob.return_value = []
            with patch.object(tab, "screen", side_effect=redraw):
                self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
                self.assertEqual(tab.switch(42, self.locks, MODEL, prompt), 0)
            self.assertEqual(self.sent, ["/new", "\r"] + (["\r"] if self.picker else []) + [prompt, "\r"])

    def test_new_confirmation_rejects_draft_menu_change_and_cursor_movement(self):
        menu = "› /new  start a new chat during a conversation"
        for selection, text, x in [(menu, "/new draft", 6), (menu, "/new", 3),
                                    ("› /resume  resume", "/new", 6), (menu, "/newer", 8)]:
            def redraw(expected=None):
                if not self.sent:
                    return IDLE
                frame = with_sidebar((x, [selection, "", "› " + text], ["", MODEL, ""]))
                return tab.composer_frame(*frame, False, expected)
            self.sent.clear()
            with patch.object(tab, "screen", side_effect=redraw):
                self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_ECHO_TIMEOUT)
            self.assertEqual(self.sent, ["/new"])

    def test_sidebar_titles_cannot_supply_the_error_or_picker(self):
        frame = with_sidebar((2, ["", "", EMPTY], ["", MODEL]), 72, ERROR)
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), tab.NO_LIMIT)
        wrong = PICKER.copy()
        wrong[2] = "  1. Use current Git worktree"
        wrong[3] = "› 2. Create new Git worktree"
        self.assertFalse(tab.current_worktree_selected(with_sidebar((-1, wrong, []))))

    def test_focus_or_input_changes_before_new_do_not_send_keys(self):
        x, rows, footer = with_sidebar(IDLE)
        for self.frame, reason in [
            ((3, rows, footer), tab.NOT_FOCUSED),
            ((-1, rows, footer), tab.NOT_FOCUSED),
            ((x + 1, rows, footer), tab.NOT_FOCUSED),
            (with_sidebar((2, [ERROR, "› 我的草稿"], [MODEL])), tab.NOT_EMPTY),
            (with_sidebar((2, [ERROR, EMPTY], ["→ other/model"])), tab.WRONG_MODEL),
        ]:
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), reason)
        self.assertEqual(self.sent, [])

    def test_hidden_cursor_at_actual_sidebar_column(self):
        # 209-column terminal, divider at 36, prompt at 38, caret at 40.
        error = "■ pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续"
        rows = [" " * 36 + "│ " + line for line in (error, "", EMPTY)]
        footer = [" " * 36 + "│", " " * 36 + "│ → " + MODEL,
                  tab.SIDEBAR_HINT.ljust(36) + "│ ? for shortcuts"]
        def status(x, history, bottom, expected=None):
            return tab.composer_status(tab.composer_frame(x, history, bottom, False),
                                       MODEL, expected, check_error=expected is None)

        self.assertEqual(status(40, rows, footer), 0)
        # Grouped sidebars have no shortcut row; the caret column is the proof.
        self.assertEqual(status(40, rows, footer[:2] + [" " * 36 + "│ ? for shortcuts"]), 0)
        self.assertEqual(status(4, rows, footer), tab.NOT_FOCUSED)
        self.assertEqual(status(41, rows, footer), tab.NOT_FOCUSED)
        self.assertEqual(status(40, rows[:-1] + [" " * 36 + "│ › 草稿"], footer), tab.NOT_EMPTY)
        self.assertEqual(status(40, rows[1:], footer), tab.NO_LIMIT)
        self.assertEqual(status(44, rows[:-1] + [" " * 36 + "│ › /new"], footer, "/new"), 0)
        self.assertEqual(status(44, rows[:-1] + [" " * 36 + "│ › /newX"], footer, "/new"), tab.NOT_EMPTY)
        self.assertEqual(self.sent, [])

    def test_sidebar_without_its_shortcut_line_still_recognises_the_composer(self):
        # A grouped Command Center has no "focus Command Center" row, and a
        # narrow one truncates it. The caret column still proves where input goes.
        status = "  GPT-6.3 Astra · pirten xhigh fast · ~\\Desktop\\示例 · 继续上一个会话"
        base = (2, [ERROR, "", EMPTY], ["", status])
        for bottom in ("", "  Show more", "ctrl+x a focus Comm …"):
            x, rows, footer = with_sidebar(base)
            footer[-1] = bottom.ljust(36) + "│ " + status
            def seen(column, lines=rows):
                return tab.composer_status(tab.composer_frame(column, lines, footer, False),
                                           MODEL, check_error=True)
            self.assertEqual(seen(x), 0, bottom)
            self.assertEqual(seen(4), tab.NOT_FOCUSED, "caret inside the sidebar")
            self.assertEqual(seen(x + 1), tab.NOT_FOCUSED, "caret away from the prompt")
            self.assertEqual(seen(x, rows[:-1] + [" " * 36 + "│ › 草稿"]), tab.NOT_FOCUSED)

    def test_only_the_helper_that_claims_the_marker_types(self):
        self.picker = None
        with TemporaryDirectory() as folder:
            marker = Path(folder) / "launch.unsent"
            marker.write_text("", encoding="utf-8")
            with patch.dict("os.environ", {"PIRTEN_GUARD_UNSENT": str(marker)}):
                self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
                self.assertFalse(marker.exists())
                self.sent.clear()
                self.frame = IDLE
                self.locks.glob.return_value = []
                self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.CHANGED)
        self.assertEqual(self.sent, [])

    def test_hidden_caret_with_native_status_when_shortcuts_are_missing(self):
        rows = [""] * 33 + ["■ pirten: 当前会话已达 100 轮上限，请新开会话继续", "", EMPTY]
        title = r"  GPT-6.3 Astra · pirten xhigh fast · ~\Desktop\工作 · 拆分三项并分别放置"
        warning = "  ⚠ 1 warning · f2 to view"
        for hint in ("", warning, "  ← for agents · ? for shortcuts" + warning, "  ← for agents"):
            with self.subTest(hint=hint):
                footer = ["", title, hint]
                self.frame = tab.composer_frame(2, rows, footer, False)
                self.assertEqual(self.prepare(), 0)
                self.assertEqual(self.sent, [])
                for x, lines, tail in [(3, rows, footer), (2, rows[:-1] + ["› 草稿"], footer),
                                       (2, rows, ["", title, "enter select · esc back"]),
                                       (2, rows, ["", title, "› draft"]),
                                       (2, rows, ["", title, "→ other/model"]),
                                       (2, rows, ["", title, "draft ? for shortcuts"]),
                                       (2, rows, ["", title, "↑ previous · ↓ next · enter expand · esc back"]),
                                       (2, rows, ["", title, "esc to interrupt"]),
                                       (2, [EMPTY], footer)]:
                    self.frame = tab.composer_frame(x, lines, tail, False)
                    self.assertNotEqual(self.prepare(), 0)
                    self.assertEqual(self.sent, [])

    def test_unknown_footer_only_allows_waiting_and_never_logs_text(self):
        rows = [""] * 33 + [ERROR, "", EMPTY]
        footer = ["", "  GPT-6.3 Astra · pirten xhigh fast · D:/private", "unrecognized private status"]
        self.frame = tab.composer_frame(2, rows, footer, False)
        self.assertEqual(self.prepare(), tab.NOT_FOCUSED)
        self.assertEqual(self.sent, [])
        with patch.object(tab.sys, "stderr", io.StringIO()) as err:
            tab.report_frame(42, MODEL, tab.NOT_FOCUSED)
            self.assertEqual(err.getvalue(), "pirten-frame=-1,36,3 footer 42\n")
        for frame in [(-1, [EMPTY], footer), (-1, rows, ["", "→ other/model"]),
                      (-1, rows[:-1] + ["› draft"], footer), (-1, rows, ["", "› draft"]),
                      (-1, [], [])]:
            self.frame = frame
            with patch.object(tab.sys, "stderr", io.StringIO()) as err:
                tab.report_frame(42, MODEL, tab.NOT_FOCUSED)
                self.assertNotIn(" 42", err.getvalue())
                self.assertNotIn("private", err.getvalue())
        self.assertEqual(self.sent, [])

    def test_hidden_cursor_without_sidebar_requires_status_and_exact_prompt(self):
        rows = [ERROR, EMPTY]
        frame = tab.composer_frame(2, rows, ["", "→ " + MODEL, "? for shortcuts"], False)
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))
        self.assertFalse(tab.composer_matches(tab.composer_frame(2, rows, [], False), MODEL, check_error=True))
        self.assertFalse(tab.composer_matches(tab.composer_frame(2, rows, ["→ wrong/model"], False), MODEL))
        self.assertEqual(self.sent, [])

    def test_hidden_cursor_left_in_the_transcript_does_not_hide_the_composer(self):
        # A hidden cursor stays where Codex last repainted, which may be far
        # above the composer. The composer is then found by its own lines.
        history = ["• 正在做前后对照", "  ▾ Ran 3 commands", "    ▸ Ran one", "    ▸ Ran two",
                   "    ▸ Ran three", "", ERROR, "", ""]
        status = ["", "  GPT-6.3 Astra · pirten xhigh fast · D:\\demo · Clarify request",
                  "  ← for agents · ? for shortcuts            ⚠ 1 warning · f2 to view"]
        menu = "› /new  start a new chat during a conversation"
        prompt = "【Pirten 自动接续】请用 UTF-8 读取交接文件，并继续原任务"

        def seen(composer, expected=None, visible=False, footer=status):
            lines = history + composer + footer
            frame = tab.composer_frame(4, lines[:3], lines[3:], visible, expected)
            return tab.composer_status(frame, MODEL, expected, check_error=expected is None)

        self.assertEqual(seen([EMPTY]), 0)
        self.assertEqual(seen([menu, "", "› /new"], "/new"), 0)
        self.assertEqual(seen(["› " + prompt[:15], "  " + prompt[15:]], prompt), 0)
        self.assertNotEqual(seen(["› 用户草稿"]), 0)
        self.assertNotEqual(seen([EMPTY], visible=True), 0, "a visible cursor is where input goes")
        self.assertNotEqual(seen([EMPTY], footer=["", "  enter select · esc back"]), 0)
        self.assertNotEqual(seen([EMPTY, "• 后续回复", "", ""]), 0)

    def test_hidden_cursor_rejects_stale_prompts_and_menus_under_the_input(self):
        shortcut = '  ← for agents · ? for shortcuts     ⚠ 1 warning · f2 to view'
        for extra in ['partial draft', '›', '› 草稿', 'enter select · esc back',
                      '• 后续回复', 'draft ? for shortcuts', '→ other/model']:
            for expected, entry in [(None, EMPTY), ('/new', '› /new'), ('交接内容', '› 交接内容')]:
                with self.subTest(extra=extra, expected=expected):
                    below = [ERROR, '› /new  start a new chat', '', entry, '', extra, shortcut]
                    frame = tab.composer_frame(2, ['history'], below, False, expected)
                    self.assertNotEqual(tab.composer_status(frame, MODEL, expected, expected is None), 0)
        for x, rows, footer in [(2, [], [ERROR, EMPTY, '', shortcut]),
                                (2, [ERROR, EMPTY], ['', '› draft', shortcut]),
                                (2, [ERROR, EMPTY, '', shortcut], [])]:
            frame = tab.composer_frame(x, rows, footer, False)
            self.assertNotEqual(tab.composer_status(frame, MODEL, check_error=True), 0)
        self.assertEqual(self.sent, [])

    def test_branch_question_is_opt_in_and_handoff_waits_for_completion(self):
        self.picker = None
        with patch.object(tab, "queued_handoff", return_value=0) as queue:
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", question=QUESTION), 0)
        self.assertEqual(self.sent, ["/new", "\r", QUESTION, "\r"])
        queue.assert_called_once_with(42, self.new, MODEL, QUESTION, "交接内容")

    def test_waiting_for_the_branch_stops_on_interruption_or_another_turn(self):
        records = [
            {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "a"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user",
             "content": [{"text": QUESTION}]}},
        ]

        def state():
            file = Mock()
            file.open.return_value = io.BytesIO(b"".join(
                json.dumps(record).encode() + b"\n" for record in records))
            return tab.branch_state(file, self.new.stem, MODEL, QUESTION)

        self.assertEqual(state(), "waiting")
        records.append({"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "a"}})
        self.assertEqual(state(), "ready")
        records.append({"type": "event_msg", "payload": {"type": "task_started", "turn_id": "b"}})
        self.assertEqual(state(), "stop")
        records[-1] = {"type": "event_msg", "payload": {"type": "turn_aborted"}}
        self.assertEqual(state(), "stop")

    def test_helper_resolves_source_without_publishing_log_path(self):
        sid = "01a2b62b-b431-7390-88f3-badf9ba61188"
        prompt = "【Pirten 自动接续 " + sid + "】读取交接摘要"
        with TemporaryDirectory() as root:
            home = Path(root)
            saved = home / "pirten-handoff" / sid / "brief.json"
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({"source": sid, "sourceBytes": 5}), encoding="utf-8")
            stamp = tab.datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
            folder = home / "sessions" / stamp.strftime("%Y/%m/%d")
            folder.mkdir(parents=True)
            original = folder / ("rollout-first-" + sid + ".jsonl")
            self.assertEqual(tab.main(saved, MODEL, prompt), tab.UNAVAILABLE)
            original.write_bytes(b"hello")
            (home / "config.toml").write_text('model="pirten/example"\nmodel_provider="magpie"', encoding="utf-8")
            with patch.object(tab, "kernel", Mock()), patch.object(tab, "prepare_handoff", return_value=0), \
                    patch.object(tab, "switch", return_value=0) as switch:
                self.assertEqual(tab.main(saved, MODEL, prompt), 0)
                switch.assert_called_once()
                original.write_bytes(b"changed")
                self.assertEqual(tab.main(saved, MODEL, prompt), tab.CHANGED)
                (folder / ("rollout-other-" + sid + ".jsonl")).touch()
                self.assertEqual(tab.main(saved, MODEL, prompt), tab.UNAVAILABLE)
                switch.assert_called_once()
            self.assertEqual(self.sent, [])

    def run_limit_replay(self, home, sid, model, saved):
        # Never attach to a console. Intercept /new even on a regressed build.
        prompt = "【Pirten 自动接续 " + sid + "】读取交接摘要"
        with patch.object(tab, "kernel", Mock()), patch.object(tab, "switch", return_value=0) as switch, \
                patch.object(tab, "report_frame"), patch.dict(tab.os.environ, {"PIRTEN_GUARD_RESUME": ""}):
            result = tab.main(saved, model, prompt)
        return result, switch.call_count

    def test_model_route_and_profile_before_new(self):
        sid = "01a2c4ae-4d93-7950-9280-b161ab1c4785"
        with TemporaryDirectory() as root:
            home = Path(root)
            saved = home / "pirten-handoff" / sid / "brief.json"
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({"source": sid, "sourceBytes": 5}), encoding="utf-8")
            stamp = tab.datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
            folder = home / "sessions" / stamp.strftime("%Y/%m/%d")
            folder.mkdir(parents=True)
            (folder / ("rollout-first-" + sid + ".jsonl")).write_bytes(b"hello")
            self.assertEqual(self.run_limit_replay(home, sid, MODEL, saved), (tab.BACKGROUND, 0))
            with patch.dict(tab.os.environ, {"PIRTEN_GUARD_PID": "99"}):
                self.assertEqual(self.run_limit_replay(home, sid, MODEL, saved), (tab.CHANGED, 0))
            for config, expected in [
                ('model="pirten/example"\nmodel_provider="magpie"', (0, 1)),
                ('\ufeffmodel_provider="magpie"\nprofile="a"\n[profiles.a]\nmodel="pirten/example"', (0, 1)),
                ('model="pirten/example"\nmodel_provider="magpie"\n[profiles.b]\nmodel="other/example"', (0, 1)),
                ('model="pirten/example"\nmodel_provider="magpie"\nprofile="missing"', (tab.BACKGROUND, 0)),
                ('model="pirten/example"\nmodel_provider="magpie"\nprofile="a"\n[profiles.a]\nmodel_provider="other"', (tab.BACKGROUND, 0)),
                ('model="pirten/example"', (tab.BACKGROUND, 0)),
                ('model="other/example"\nmodel_provider="magpie"', (tab.BACKGROUND, 0)),
                ('model="pirten/example"\nmodel_provider="other"', (tab.BACKGROUND, 0)),
                ('model="pirten/example"\nprofile="a"\n[profiles.a]\nmodel="other/example"', (tab.BACKGROUND, 0)),
                ('model="other/example"\n[profiles.unused]\nmodel="pirten/example"', (tab.BACKGROUND, 0)),
                ('model="incomplete', (tab.BACKGROUND, 0)),
            ]:
                with self.subTest(config=config):
                    (home / "config.toml").write_text(config, encoding="utf-8")
                    self.assertEqual(self.run_limit_replay(home, sid, MODEL, saved), expected)
            self.frame = (5, [ERROR, "› draft"], [MODEL])
            self.assertEqual(self.run_limit_replay(home, sid, MODEL, saved), (tab.NOT_EMPTY, 0))
            self.frame = (2, [ERROR, EMPTY], [MODEL])
            with patch.object(tab, "codex_owner", side_effect=[42, 42, 99]):
                self.assertEqual(self.run_limit_replay(home, sid, MODEL, saved), (tab.CHANGED, 0))
            self.assertEqual(self.sent, [])

    def test_branch_queue_skips_only_injected_parts_of_current_codex_header(self):
        records = [
            {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "a"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [
                {"text": "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nlocal rules\n</INSTRUCTIONS>"},
                {"text": "<environment_context>local</environment_context>"},
                {"text": QUESTION}
            ]}},
            {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "a"}}
        ]
        file = Mock()
        for text, expected in ((QUESTION, "ready"), ("继续别的任务", "stop")):
            records[1]["payload"]["content"][-1]["text"] = text
            file.open.return_value = io.BytesIO(b"".join(json.dumps(r).encode() + b"\n" for r in records))
            self.assertEqual(tab.branch_state(file, self.new.stem, MODEL, QUESTION), expected)

    def test_user_input_takes_priority_during_handoff(self):
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", lambda: False), tab.CHANGED)
        self.assertEqual(self.sent, [])
        current = Mock(side_effect=[True, False])
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", current), tab.NEW_ECHO_CHANGED)
        self.assertEqual(self.sent, ["/new"])

    def test_alternate_limit_message(self):
        frame = (2, ["■ 当前会话已达 100 轮上限，请新开会话继续", EMPTY], ["", MODEL])
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))

    def test_wrapped_context_error_does_not_need_an_instruction(self):
        model = "p2/gpt-6.2-sol"
        rows = ["■ p2: 当前会话上下文已接近 250K 上限，", "请直接新开一个会话继续", EMPTY]
        self.assertTrue(tab.composer_matches((2, rows, [model]), model, check_error=True))
        self.assertTrue(tab.composer_matches((2, [rows[0], EMPTY], [model]), model, check_error=True))

    def test_rotating_footer_and_cursor_below_picker(self):
        frame = (2, [ERROR, "", EMPTY], ["", "  workbuddy 森果莲 Credits 100% Extra credits 25%"])
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))
        self.assertTrue(tab.current_worktree_selected((0, PICKER, [])))
        self.assertFalse(tab.current_worktree_selected((0, PICKER + [EMPTY], [])))

    def test_background_quota_does_not_replace_the_main_turn_model(self):
        meter = "→ workbuddy-ai/aux workbuddy-ai Credits 0% Extra credits 27% Total credits 23%"
        rows = ["■ 当前会话上下文已接近 250K 上限，请直接新开一个会话继续", "", EMPTY]
        idle = (2, rows, ["", meter, "? for shortcuts"])
        for frame in (idle, with_sidebar(idle)):
            self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)
        for footer in ([meter, "→ other/model"], ["→ workbuddy-ai/aux"], ["→ other/model Credits 0%"]):
            self.assertEqual(tab.composer_status((2, rows, footer), MODEL, check_error=True), tab.WRONG_MODEL)

    def test_row_reader_uses_cell_offsets_even_with_chinese_titles(self):
        titles = ["项目", "已结束", "当前对话", "会话"]
        right = [ERROR, "", EMPTY, MODEL]
        width = 22
        display = [s + " " * (width - 2 * len(s)) + "│ " + text for s, text in zip(titles, right)]

        def read(handle, buf, size, pos, n):
            row = display[pos.y]
            start = pos.x - len(titles[pos.y]) if pos.x else 0
            buf.value = row[start:start + size]
            n._obj.value = len(buf.value)
            return 1

        with patch.object(tab, "kernel", SimpleNamespace(ReadConsoleOutputCharacterW=read)):
            rows = tab.read_rows(None, 0, 0, 140, 3)
        frame = (width + 4, rows[:3], rows[3:])
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)

    def test_cursor_visibility_query_must_have_read_write_access(self):
        fake = Mock()
        fake.CreateFileW.return_value = 42
        fake.GetConsoleScreenBufferInfo.return_value = 1

        def cursor(handle, info):
            if fake.CreateFileW.call_args.args[1] != 0xC0000000:
                raise PermissionError(5, "GetConsoleCursorInfo")
            info._obj.visible = False
            return 1

        fake.GetConsoleCursorInfo.side_effect = cursor
        with patch.object(tab, "kernel", fake), patch.object(tab, "read_rows", return_value=[EMPTY]):
            frame = read_screen()
        self.assertEqual(tab.composer_status(frame, MODEL), tab.NOT_FOCUSED)
        fake.GetConsoleCursorInfo.assert_called_once()
        fake.CloseHandle.assert_called_once()
        fake.WriteConsoleInputW.assert_not_called()

    def test_selected_provider_limit_with_wrapped_notice(self):
        rows = ["■ alternate: 本会话累计调用已达 100 次上限,", "请新开会话继续", EMPTY]
        self.assertTrue(tab.composer_matches((2, rows, ["group/coding"]), "group/coding", check_error=True))
        self.assertFalse(tab.composer_matches((2, rows, ["12zx/example"]), "group/coding", check_error=True))
        self.assertTrue(tab.composer_matches((2, [rows[0], EMPTY], []), MODEL, check_error=True))

    def test_selection_changes_before_confirmation(self):
        changed = PICKER.copy()
        changed[2] = "  1. Use current Git worktree"
        changed[3] = "› 2. Create new Git worktree"
        self.picker = PICKER
        def redraw(expected=None):
            if len(self.sent) == 2 and self.time > 0:
                return (0, changed, [])
            return self.frame
        with patch.object(tab, "screen", side_effect=redraw):
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_THREAD_TIMEOUT)
        self.assertEqual(self.sent, ["/new", "\r"])

    def test_unknown_picker_and_different_selection_are_left_alone(self):
        for index, replacement in [(0, "Choose a project"), (2, "  1. Use current Git worktree"),
                                   (3, "› 2. Create new Git worktree"), (5, "confirm deletion")]:
            self.frame = IDLE
            self.picker = PICKER.copy()
            self.picker[index] = replacement
            self.sent.clear()
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_THREAD_TIMEOUT)
            self.assertEqual(self.sent, ["/new", "\r"])

    def test_draft_new_activity_or_other_model_cancels(self):
        for self.frame in [(5, [ERROR, "› 草稿"], []), (2, [EMPTY], []),
                           (2, [ERROR, EMPTY], ["→ other/model"]), IDLE]:
            version = (1024, 6) if self.frame == IDLE else self.version
            self.assertNotEqual(tab.wait_for_composer(42, MODEL, self.rollout, version), 0)
        self.assertEqual(self.sent, [])

    def prepare(self, current=lambda: True, brief=None):
        return tab.prepare_handoff(42, self.locks, MODEL, self.rollout, self.version,
                                   brief or {"source": "old"}, current)

    def browsing(self, prompt=EMPTY, visible=False, error=None):
        # 2026-12-30: the rejected console reported pirten-frame=-1,20,19.
        # Reconstruct only the relevant rows from the screenshot.
        above = [""] * 20
        below = [""] * 12 + [
            error or "■ pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续",
            "", "", prompt, "", "GPT-6.3 Astra · pirten xhigh fast · D:/demo · 审查昨天的对接方案与实现",
            "↑ previous · ↓ next · enter expand · esc back"]
        if visible:
            return tab.composer_frame(2, above + below[:-3], below[-3:], True)
        return tab.composer_frame(0, above, below, False)

    def test_history_navigation_fast_fallback_without_typing(self):
        self.frame = self.browsing()
        x, above, below = self.frame
        self.assertEqual((x, len(above), len(below)), (-1, 20, 19))
        for self.frame in (self.frame, self.browsing(visible=True), with_sidebar(self.browsing(error=ERROR))):
            before = self.time
            self.assertEqual(self.prepare(), tab.BACKGROUND)
            self.assertLessEqual(self.time - before, 1.6)
            self.assertNotEqual(tab.target_status(self.frame, MODEL, False, False), 0)
        self.assertEqual(self.sent, [])

    def test_history_navigation_yields_to_composer_and_checks_activity(self):
        browser = self.browsing()
        with patch.object(tab, "screen", side_effect=lambda: browser if self.time < 0.3 else IDLE):
            self.assertEqual(self.prepare(), 0)
        self.assertLess(self.time, 1)
        self.frame = browser
        self.assertEqual(self.prepare(Mock(side_effect=[True, False])), tab.CHANGED)
        for self.frame in (self.browsing("› 草稿"), self.browsing("› 草稿", visible=True),
                           self.browsing("› 草稿\n第二行"), with_sidebar(self.browsing("› draft"))):
            self.assertEqual(self.prepare(), tab.NOT_EMPTY)
        self.assertEqual(self.sent, [])

    def test_history_navigation_rechecks_draft_before_fallback(self):
        self.frame = self.browsing()
        def current():
            self.frame = self.browsing("› 刚输入的草稿")
            return True
        self.assertEqual(self.prepare(current), tab.NOT_EMPTY)
        self.assertEqual(self.sent, [])

    def test_last_frame_before_new_preserves_a_late_draft(self):
        # The terminal can repaint while writer ownership is being resolved.
        for self.frame in (self.browsing("› 正在输入"), self.browsing("› 正在输入", visible=True),
                           with_sidebar(self.browsing("› draft")),
                           (-1, [ERROR, ""], ["› draft", "", MODEL]),
                           (4, [ERROR, "› draft", "  next line"], [MODEL])):
            with self.subTest(frame=self.frame):
                with patch.object(tab, "wait_for_composer", return_value=0):
                    self.assertEqual(self.prepare(), tab.NOT_EMPTY)
                self.assertEqual(tab.switch(42, self.locks, MODEL, "交接"), tab.NOT_EMPTY)
                self.assertEqual(self.sent, [])

    def test_navigation_with_warning_does_not_receive_new_or_enter(self):
        self.picker = None
        x, rows, footer = self.browsing(visible=True)
        warning = "⚠ 1 warning · f2 to view"
        for status in (footer + [warning], footer[:-1] + [footer[-1] + "  " + warning],
                       footer[:-1] + ["↑ previous · ↓ next ·", "enter expand · esc back"]):
            for self.frame in ((x, rows, status), with_sidebar((x, rows, status))):
                with self.subTest(status=status):
                    self.sent.clear()
                    self.locks.glob.return_value = []
                    self.assertNotEqual(tab.switch(42, self.locks, MODEL, "交接"), 0)
                    self.assertEqual(self.sent, [])
                    self.assertEqual(self.prepare(), tab.BACKGROUND)

    def test_navigation_flips_during_wait_never_submit_twice(self):
        self.picker = None
        browser = self.browsing()
        # Replay redraws at successive 100 ms polling boundaries.
        for transition in range(16):
            self.time = 0
            self.sent.clear()
            self.frame = IDLE
            self.locks.glob.return_value = []
            def redraw(expected=None):
                return browser if self.time < transition / 10 else self.frame
            with self.subTest(transition=transition), patch.object(tab, "screen", side_effect=redraw):
                outcome = self.prepare()
                if outcome == 0:
                    self.assertEqual(tab.switch(42, self.locks, MODEL, "交接"), 0)
                    self.assertEqual(self.sent, ["/new", "\r", "交接", "\r"])
                else:
                    self.assertIn(outcome, (tab.BACKGROUND, tab.NOT_FOCUSED, tab.LAYOUT))
                    self.assertEqual(self.sent, [])
                self.assertLessEqual(self.time, 2)

    def test_unrecognized_screen_returns_to_scheduler_quickly(self):
        for pending in ((0, [], []), (0, [ERROR, ""], [MODEL]), (0, [ERROR, "rendering"], [])):
            start = self.time
            with patch.object(tab, "screen", side_effect=lambda: IDLE if self.time - start > 4 else pending):
                self.assertEqual(self.prepare(), tab.LAYOUT)
            self.assertLessEqual(self.time - start, 1.5)
        self.assertEqual(self.sent, [])

    def test_hidden_draft_survives_redraw_and_ambiguous_frames(self):
        lines = [ERROR, "", "› 等一下", "  第二行", "", MODEL, "? for shortcuts"]
        draft = tab.composer_frame(0, lines[:1], lines[1:], False)
        for self.frame in (draft, with_sidebar(draft), (2, [ERROR, "› draft"], ["", MODEL])):
            self.assertEqual(self.prepare(), tab.NOT_EMPTY)
            start = self.time
            with patch.object(tab, "screen", side_effect=lambda: self.frame if self.time - start < 0.3 else (0, [], [])):
                self.assertEqual(self.prepare(), tab.NOT_EMPTY)
        self.assertEqual(self.sent, [])

    def test_draft_appearing_during_last_background_check_takes_priority(self):
        with patch.object(tab, "wait_for_composer", return_value=tab.NO_LIMIT), \
                patch.object(tab, "screen", side_effect=[(2, [EMPTY], [MODEL]), (5, ["› abc"], [MODEL])]):
            self.assertEqual(self.prepare(), tab.NOT_EMPTY)
        self.assertEqual(self.sent, [])

    def test_background_limit_never_types_in_the_foreground_session(self):
        self.locks.glob.return_value = [self.new]
        for label in (MODEL, "other/model"):
            self.frame = with_sidebar((2, ["another conversation", EMPTY], ["", label]))
            self.assertEqual(self.prepare(), tab.BACKGROUND)
        self.assertEqual(self.sent, [])

    def test_background_fallback_rechecks_owner_and_rollout_size(self):
        self.frame = (2, [EMPTY], ["", MODEL])
        self.assertEqual(self.prepare(Mock(side_effect=[True, False])), tab.CHANGED)
        self.rollout.stat.return_value.st_size += 1
        self.assertEqual(self.prepare(), tab.CHANGED)
        self.assertEqual(self.sent, [])

    def test_tall_footer_only_allows_a_verified_separate_tab(self):
        lines = ['■ pirten: 当前会话已达 100 轮上限，请新开会话继续',
                 '(HTTP 400, invalid_request_error)', '', '', EMPTY]
        status = ['', '  GPT-6.3 Astra · pirten xhigh fast · D:/demo · Clarify request',
                  '  ← for agents · ? for shortcuts', '', '  ⚠ 1 warning · f2 to view']
        idle = (2, lines, status)
        for self.frame in (idle, with_sidebar(idle)):
            before = self.time
            self.assertEqual(tab.target_status(self.frame, MODEL, False, False), tab.LAYOUT)
            self.assertEqual(self.prepare(), tab.BACKGROUND)
            self.assertLessEqual(self.time - before, 1.6)
        self.frame = idle
        self.assertEqual(self.prepare(Mock(side_effect=[True, False])), tab.CHANGED)
        with patch.object(tab, 'wait_for_composer', return_value=tab.LAYOUT):
            for changed in (IDLE, (2, [EMPTY], status)):
                with patch.object(tab, 'screen', side_effect=[idle, changed]):
                    self.assertEqual(self.prepare(), tab.LAYOUT)
            with patch.object(tab, 'screen', side_effect=[idle, (2, lines[:-1] + ['› draft'], status)]):
                self.assertEqual(self.prepare(), tab.NOT_EMPTY)
            with patch.object(tab, 'screen', return_value=IDLE):
                self.assertEqual(self.prepare(), tab.LAYOUT)
        self.assertEqual(self.sent, [])

    def test_tall_footer_never_approves_an_unknown_or_busy_screen(self):
        rows = [ERROR, '', EMPTY]
        status = ['', MODEL, '', '', '  ← for agents · ? for shortcuts']
        for self.frame in [(2, rows, status + ['› draft']), (2, rows, status + ['  user text']),
                           (2, rows, status + ['enter select · esc back']),
                           (-1, rows, status), (4, rows, status), (2, [], rows + status),
                           (2, [EMPTY], status), (2, rows, status + ['→ other/model']),
                           (2, rows, ['', '', '', '', 'UNKNOWN']),
                           (2, rows[:-1] + ['› 用户草稿'], status)]:
            with self.subTest(frame=self.frame):
                self.assertNotIn(self.prepare(), (0, tab.BACKGROUND))
        self.assertEqual(self.sent, [])

    def test_background_draft_or_sidebar_focus_does_not_open_a_tab(self):
        self.locks.glob.return_value = [self.new]
        for self.frame in [(4, ["› draft"], ["other/model"]), (4, ["› draft"], [MODEL]),
                           (-1, [EMPTY], [MODEL]), (0, [], [])]:
            self.assertIn(self.prepare(), (tab.NOT_EMPTY, tab.NOT_FOCUSED, tab.LAYOUT))
        self.assertEqual(self.sent, [])

    def test_shared_process_uses_isolated_tab_even_when_progress_matches(self):
        self.locks.glob.return_value = [self.new]
        progress = "Last update for the current handoff about the completed work."
        brief = {"source": "old", "progress": [{"text": progress, "source": "old"}]}
        self.assertEqual(self.prepare(brief=brief), tab.BACKGROUND)
        self.frame = (2, [progress[:32], progress[32:], ERROR, EMPTY], [MODEL])
        self.assertEqual(self.prepare(brief=brief), tab.BACKGROUND)
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", brief=brief), tab.BACKGROUND)
        self.assertEqual(self.sent, [])

    def test_another_thread_in_same_process_after_new_never_receives_text(self):
        self.picker = None
        other = Path("01234567-89ab-7000-8000-000000000004.lock")
        self.locks.glob.return_value = [other]

        def change_thread(pid, text):
            self.send(pid, text)
            if self.sent == ["/new", "\r"]:
                self.locks.glob.return_value = [other, self.new]
                self.frame = with_sidebar((2, ["other project", EMPTY], [MODEL]))

        with patch.object(tab, "send", side_effect=change_thread):
            result = tab.switch(42, self.locks, MODEL, "交接内容")
        self.assertEqual(result, tab.NEW_WRITER_TIMEOUT)
        self.assertGreaterEqual(self.time, 90)
        self.assertEqual(self.sent, ["/new", "\r"])

    def test_second_writer_appears_after_paste_cancels_enter(self):
        self.picker = None
        other = Path("01234567-89ab-7000-8000-000000000004.lock")

        def change_thread(pid, text):
            self.send(pid, text)
            if text == QUESTION:
                self.locks.glob.return_value = [self.new, other]

        with patch.object(tab, "send", side_effect=change_thread):
            result = tab.switch(42, self.locks, MODEL, "交接内容", question=QUESTION)
        self.assertEqual(result, tab.HANDOFF_UNCONFIRMED)
        self.assertEqual(self.sent, ["/new", "\r", QUESTION])

    def test_branch_queue_rechecks_exclusive_owner_even_with_a_ready_answer(self):
        other = Path("01234567-89ab-7000-8000-000000000004.lock")
        self.locks.glob.return_value = [self.new, other]
        self.frame = (2, ["branch answer", EMPTY], [MODEL])
        self.assertFalse(tab.submit(42, self.locks, self.new, MODEL, "交接内容", lambda: True))
        self.assertEqual(self.sent, [])
        with patch.object(tab, "codex_owner", side_effect=lambda path: 99 if path == other else 42):
            self.assertTrue(tab.submit(42, self.locks, self.new, MODEL, "交接内容", lambda: True))
        self.assertEqual(self.sent, ["交接内容", "\r"])

    def test_no_repeat_enter_while_picker_still_visible(self):
        def redraw(expected=None):
            if not self.sent:
                return IDLE
            return (6, ["› /new"], []) if len(self.sent) == 1 else (0, PICKER, [])

        with patch.object(tab, "send", side_effect=lambda pid, text: self.sent.append(text)), \
                patch.object(tab, "screen", side_effect=redraw):
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.NEW_THREAD_TIMEOUT)
        self.assertEqual(self.sent, ["/new", "\r", "\r"])



SUCCESSOR = "01a2c74f-c3b6-7990-99bd-280cc8aff729"
# Screens captured from Codex 0.180.0 under a pseudo console, hidden cursor.
STATUS = "  pirten/example xhigh · ~\\AppData\\Local\\Temp\\work · 修复接续 [[400]]"
WARNING = "  ← for agents · ? for shortcuts                    ⚠ 1 warning · f2 to view"
PICKER_DIRECTORY = [
    "  Working directory · resume", "  Session = latest cwd recorded in the resumed session",
    "  Current = your current working directory", "", "› 1. Use session directory (C:\\work2)",
    "  2. Use current directory (C:\\work)", "  3. Always use session directory",
    "  4. Always use current directory", "", "  enter continue · esc use session · ctrl+c quit",
]


EXPERIMENTAL = [
    ERROR, "", "  Experimental features", "  Checked features are configured on. Some take effect only in new",
    "", "› [ ] Bundled tools in login shells  Keep bundled tools such as ripgrep available when",
    "                                     login shell startup resets PATH.",
    "  [ ] Network proxy                  Apply network proxy restrictions to sandboxed",
    "                                     sessions that already have network access.",
    "  [ ] System proxy                   Use macOS or Windows system proxy settings for Codex",
    "                                     requests.",
    "  [ ] Prevent sleep while running    Keep your computer awake while Codex is running a",
    "                                     thread.", "", "", "  space toggle · enter save · esc cancel",
]
APPROVAL = [
    "  Would you like to run the following command?", "", "  $ Set-Content -Path approved.txt -Value ran", "",
    "› 1. Yes, proceed (y)", "  2. Yes, and don't ask again for commands that start with `Set-Content",
    "     -Path approved.txt", "     -Value ran` (p)", "  3. No, and tell Codex what to do differently (esc)",
    "  ", "  ", "  ", "  ", "  Press enter to confirm or esc to cancel",
]


class Composer:
    """Codex 0.180's composer as the helper drives it: logical lines with a caret,
    a one-slot cut buffer, undo, a height limit, popups and the status row."""

    def __init__(self, draft, *, height=None, width=80, undo=True, lag=0, busy=0):
        # A busy Codex reads keys only after `busy` looks at the old screen.
        self.busy, self.waiting, self.queued = busy, 0, []
        self.text = "\n".join(draft)
        self.caret = len(self.text)
        self.cut = ""
        self.undos, self.redos = [], []
        self.height, self.width, self.undo_bound, self.lag = height, width, undo, lag
        self.scroll = self.swallow = 0
        self.stale = self.overlay = None
        self.loaded = self.cancelled = False
        self.fail_switch = self.held_elsewhere = False
        self.paste_instead = None
        self.submitted, self.batches, self.hooks = [], [], []

    def bol(self, at=None):
        return self.text.rfind("\n", 0, self.caret if at is None else at) + 1

    def eol(self, at=None):
        end = self.text.find("\n", self.caret if at is None else at)
        return len(self.text) if end < 0 else end

    def edit(self, text, caret, record=True):
        if record and text != self.text:
            self.undos.append((self.text, self.caret))
            self.redos.clear()
        self.text, self.caret = text, caret

    def type(self, chars, record=True):
        """The user, or a burst of characters, types at the caret."""
        self.edit(self.text[:self.caret] + chars + self.text[self.caret:], self.caret + len(chars), record)

    def key(self, code, char, mods, burst):
        if code == 0x45 and mods == 8:
            self.caret = self.eol(min(self.caret + 1, len(self.text))) if self.caret == self.eol() else self.eol()
        elif code == 0x41 and mods == 8:
            self.caret = self.bol(max(0, self.caret - 1)) if self.caret == self.bol() else self.bol()
        elif code == 0x24:
            self.caret = self.bol()
        elif code == 0x23:
            self.caret = self.eol()
        elif code == 0x08:
            if self.caret:
                self.edit(self.text[:self.caret - 1] + self.text[self.caret:], self.caret - 1)
        elif code == 0x2E:
            # Codex keeps the command name as one element.
            size = 7 if self.text.startswith("/resume ", self.caret) else 1
            self.edit(self.text[:self.caret] + self.text[self.caret + size:], self.caret)
        elif code == 0x55 and mods == 8:
            start = self.bol()
            start -= start == self.caret and start > 0
            if start != self.caret:
                self.cut = self.text[start:self.caret]
                self.edit(self.text[:start] + self.text[self.caret:], start)
        elif code == 0x59 and mods == 8:
            self.type(self.paste_instead if self.loaded and self.paste_instead is not None else self.cut)
        elif code == 0x4A and mods == 8:
            self.type("\n")
        elif code == 0x76:
            source, target = (self.redos, self.undos) if mods else (self.undos, self.redos)
            if self.undo_bound and source:
                target.append((self.text, self.caret))
                self.text, self.caret = source.pop()
        elif code == 13:
            self.enter()
        elif code == 0xE7:
            self.type(char, record=not burst)
        else:
            raise AssertionError((code, mods))

    def popup(self):
        word = self.text[:self.caret].split(" ")[-1]
        return word.startswith("@")

    def enter(self):
        if self.text.startswith("/resume "):
            self.text, self.caret, self.undos, self.redos = "", 0, [], []
            self.loaded = not self.fail_switch
        elif self.swallow:
            self.swallow -= 1
        elif not self.popup():
            self.submitted.append(self.text)
            self.text, self.caret, self.undos = "", 0, []

    def press(self, pid, keys, restoring=False):
        keys = list(keys)
        if self.cancelled and not restoring:
            raise RuntimeError("codex-closed")
        if self.lag:
            self.stale = [self.frame(), self.lag]
        self.batches.append(keys)
        self.queued.append(keys)
        self.waiting = self.busy
        if not self.busy:
            self.drain()

    def drain(self, *args):
        while self.queued:
            self.read(self.queued.pop(0))
        return True

    def read(self, keys):
        previous = None
        for code, char, mods in keys:
            self.key(code, char, mods, burst=code == previous == 0xE7)
            previous = code
        for hook in list(self.hooks):
            hook(self, keys)

    def rows(self):
        """Visual rows and the row holding the caret."""
        rows, at, offset = [], 0, 0
        for line in self.text.split("\n"):
            pieces = [line[i:i + self.width] for i in range(0, len(line), self.width)] or [""]
            for index, piece in enumerate(pieces):
                start = offset + index * self.width
                if start <= self.caret <= offset + len(line) and self.caret >= start:
                    at = len(rows)
                rows.append(piece)
            offset += len(line) + 1
        return rows, at

    def frame(self):
        if self.overlay:
            return -1, self.overlay, []
        above = [ERROR, ""]
        if self.popup():
            above += ["› shot.txt  ./      File", "", "  enter/tab insert · esc close · ↑/↓ select · ←/→ filter", ""]
        if not self.text:
            return 2, above + [EMPTY], ["", STATUS, WARNING]
        rows, at = self.rows()
        tall = bool(self.height) and len(rows) > self.height
        top = 0
        if tall:
            top = self.scroll = max(at - self.height + 1, min(self.scroll, at, len(rows) - self.height))
        shown = rows[top:top + self.height] if tall else rows
        shown = [(("› " if i == 0 else "  ") + row).rstrip() for i, row in enumerate(shown)]
        if tall and top:
            shown[0] += "    ↑"
        if tall and top + self.height < len(rows):
            shown[-1] += "    ↓"
        caret = at - top
        x = 2 + self.caret - self.bol() if caret == len(shown) - 1 and not tall else -1
        return x, above + shown[:caret + 1], shown[caret + 1:] + ([] if tall else ["", STATUS, WARNING])

    def screen(self, expected=None):
        self.waiting -= 1
        if self.queued and self.waiting <= 0:
            self.drain()
        if self.stale and self.stale[1] > 0:
            self.stale[1] -= 1
            return self.stale[0]  # Codex has not redrawn yet
        return self.frame()


class ResumeReplay(unittest.TestCase):
    """The queued handoff path types only /resume and waits for the thread to load."""

    def carried(self, draft, *, typing=0, hooks=(), **options):
        """Move `draft` from a composer replaying Codex's editing keys."""
        setup = {key: options.pop(key) for key in ("fail_switch", "held_elsewhere", "swallow", "paste_instead")
                 if key in options}
        fake = Composer(draft, **options)
        for key, value in setup.items():
            setattr(fake, key, value)
        fake.hooks = list(hooks)
        self.time, self.sent = 0, []

        def send(pid, text):
            self.sent.append(text)
            fake.press(pid, [(13 if char == "\r" else 0xE7, char, 0) for char in text])

        def screen(expected=None):
            if typing and self.time < typing and not fake.batches:
                return 3, [ERROR, "", "› " + draft[-1][:1 + int(self.time)]], ["", STATUS, WARNING]
            return fake.screen(expected)

        def owner(file):
            return 99 if fake.held_elsewhere else 42 if fake.loaded else None

        with TemporaryDirectory() as folder, patch.object(tab, "press", side_effect=fake.press), \
                patch.object(tab, "send", side_effect=send), patch.object(tab, "screen", side_effect=screen), \
                patch.object(tab, "codex_owner", side_effect=owner), \
                patch.object(tab, "delivery_cancelled", side_effect=lambda: fake.cancelled), \
                patch.object(tab, "shared_process", return_value=False), \
                patch.object(tab, "drain", side_effect=fake.drain), \
                patch.object(tab.sys, "stderr", new_callable=io.StringIO) as stderr:
            cut_file = Path(folder) / "draft.cut"
            fake.marker = cut_file
            try:
                status = tab.carry_draft(42, self.locks, MODEL, SUCCESSOR, lambda: True, "source",
                                         cut_file=cut_file)
            except RuntimeError:
                status = tab.HANDOFF_UNCONFIRMED  # as __main__ does
            fake.kept = cut_file.exists()
            fake.check = stderr.getvalue().strip()
        return status, fake

    def test_a_draft_moves_to_the_new_thread_and_is_sent(self):
        for draft in (["先别推送"], ["1. 修复支付", "", "2. 再跑测试"], ["很长的第%02d行" % i for i in range(9)],
                      ["结尾有换行", ""], ["", "补充说明：先别推送"]):
            with self.subTest(draft=draft):
                marked = []
                status, fake = self.carried(draft, hooks=[lambda f, keys: marked.append(f.marker.exists())
                                                          if keys == list(tab.CUT_LINE) else None])
                self.assertEqual((status, fake.check), (0, ""))
                self.assertEqual(fake.submitted, [tab.BREAK.join(draft) + " "])
                self.assertIn("/resume " + SUCCESSOR, self.sent)
                self.assertGreaterEqual(self.time, tab.DRAFT_IDLE)
                # The marker exists for every cut and goes once the draft is sent.
                self.assertTrue(marked and all(marked))
                self.assertFalse(fake.kept)

    def test_keys_codex_has_not_read_yet_are_waited_for(self):
        # A busy Codex leaves keys unread; the screen still shows the old state.
        for draft, options in ((["很长的一段说明文字，" * 60], {"width": 40, "height": 8}),
                               (["第%02d行 条目说明" % i for i in range(20)], {"height": 8}),
                               (["先别推送", "再跑测试"], {})):
            with self.subTest(draft=draft[0][:12]):
                status, fake = self.carried(draft, busy=80, **options)
                self.assertEqual((status, fake.kept, fake.queued), (0, False, []))
                sent = fake.submitted or [fake.text]
                self.assertEqual(sent[0].rstrip(), tab.BREAK.join(draft))

    def test_tall_drafts_and_late_redraws_add_no_stray_breaks(self):
        for draft, options in ((["第%02d行" % i for i in range(16)], {"height": 10}),
                               (["第%02d行" % i for i in range(16)], {"height": 10, "lag": 3}),
                               (["单行草稿"], {"lag": 4}), (["甲", "乙"], {"lag": 4})):
            with self.subTest(draft=draft[0], **options):
                status, fake = self.carried(draft, **options)
                self.assertEqual((status, fake.check), (0, ""))
                self.assertEqual(fake.submitted, [tab.BREAK.join(draft) + " "])

    def test_a_draft_is_not_taken_while_it_is_being_typed(self):
        draft = "这段话还没有打完呢一二三四五六七八九十甲乙丙丁"
        status, fake = self.carried([draft], typing=20)
        self.assertEqual(status, 0)
        self.assertGreaterEqual(self.time, 20 + tab.DRAFT_IDLE)
        self.assertEqual(fake.submitted, [draft + " "])

    def test_a_wrong_paste_or_a_command_draft_is_never_submitted(self):
        # A paste holding only part of the draft is as wrong as other text.
        for draft, options, check in ((["先别推送"], {"paste_instead": "别的内容"}, "04"),
                                      (["先别推送，等我看过"], {"paste_instead": "等我看过"}, "04"),
                                      (["先别推送"], {"paste_instead": "先别推送，立即部署"}, "03"),
                                      (["/model"], {}, ""), (["!rm -r build"], {}, ""),
                                      (["", "/review 支付"], {}, "")):
            with self.subTest(draft=draft, **options):
                status, fake = self.carried(draft, **options)
                self.assertEqual(status, 0)
                self.assertEqual(fake.submitted, [])
                self.assertEqual(self.sent.count("\r"), 1)  # only the /resume command
                self.assertEqual(fake.check, check and "pirten-check=draft-" + check)
                self.assertEqual(fake.kept, check == "04")

    def test_a_popup_gets_a_second_enter(self):
        status, fake = self.carried(["看一下 @src"])
        self.assertEqual((status, fake.submitted), (0, ["看一下 @src "]))
        status, fake = self.carried(["先别推送"], swallow=1)
        self.assertEqual((status, fake.submitted, self.sent.count("\r")), (0, ["先别推送 "], 3))

    def test_enter_needs_the_exact_draft_right_before_it(self):
        def after_the_space(change):
            def hook(fake, keys):
                if keys == [(0xE7, " ", 0)]:
                    change(fake)
            return hook
        for name, change in (("typing", lambda f: f.type("，等等")),
                             ("approval", lambda f: setattr(f, "overlay", APPROVAL)),
                             ("cancel", lambda f: setattr(f, "cancelled", True))):
            with self.subTest(name):
                status, fake = self.carried(["把 build 目录删掉"], hooks=[after_the_space(change)])
                self.assertEqual((status, fake.submitted, self.sent.count("\r")), (0, [], 1))
                self.assertFalse(fake.kept)  # the draft stays visible in the composer

    def test_typing_during_the_move_is_never_submitted_or_reordered(self):
        draft = ["第一行 删除日志前先备份", "第二行 然后检查磁盘", "第三行 最后告诉我结果"]
        def once(extra):
            done = []
            def hook(fake, keys):
                if keys == list(tab.CUT_LINE) and not done:
                    done.append(fake.type(extra))  # lands on the line that was just emptied
            return hook
        def slowly():
            typed = iter("，千万别直接删")
            def hook(fake, keys):
                if tab.CUT_LINE[0] in keys:
                    fake.type(next(typed, ""))
            return hook
        for extra, hook in (("先别", once("先别")), ("，", slowly())):
            with self.subTest(extra):
                status, fake = self.carried(draft, hooks=[hook])
                self.assertEqual((status, fake.check), (tab.HANDOFF_UNCONFIRMED, "pirten-check=draft-01"))
                self.assertEqual(fake.submitted, [])
                self.assertEqual(self.sent, [])
                self.assertEqual(fake.text.replace(tab.BREAK, "\n"), "\n".join(draft) + extra)
                self.assertFalse(fake.kept)

    def test_a_tall_command_is_moved_but_never_run(self):
        draft = ["/review focus on payment code"] + ["第%02d行" % i for i in range(15)]
        status, fake = self.carried(draft, height=10)
        self.assertEqual((status, fake.submitted, fake.check), (0, [], ""))
        self.assertEqual(fake.text, tab.BREAK.join(draft))
        # Longer than two views: the middle is read too, then it is sent.
        for count in (30, 75):
            draft = ["第%02d行 条目说明" % i for i in range(count)]
            status, fake = self.carried(draft, height=10)
            self.assertEqual((status, fake.submitted, fake.check), (0, [tab.BREAK.join(draft) + " "], ""))
        # A line ending in an arrow is not a scroll mark: it is still sent.
        status, fake = self.carried(["价格走势 ↓"])
        self.assertEqual((status, fake.submitted), (0, ["价格走势 ↓ "]))
        # Repeated lines cannot be pieced together for certain: moved, never sent.
        draft = ["同样的一行内容，重复很多次"] * 30
        status, fake = self.carried(draft, height=10)
        self.assertEqual((status, fake.submitted, fake.check), (0, [], "pirten-check=draft-03"))
        self.assertEqual(fake.text, tab.BREAK.join(draft))
        self.assertFalse(fake.kept)

    def test_a_failed_switch_restores_the_draft_with_its_line_breaks(self):
        draft = ["第一行说明", "  第二行 保留缩进", "第三行"]
        for name, options in (("held", {"held_elsewhere": True}), ("unconfirmed", {"fail_switch": True})):
            with self.subTest(name):
                status, fake = self.carried(draft, **options)
                self.assertNotEqual(status, 0)
                self.assertEqual(fake.submitted, [])
                # Undo brings back the lines; a submitted /resume cleared its history.
                lines = "\n" if name == "held" else tab.BREAK
                self.assertEqual(fake.text, lines.join(draft))
                self.assertFalse(fake.kept)
        status, fake = self.carried(draft, held_elsewhere=True, undo=False)
        self.assertEqual((status, fake.text), (tab.NEW_THREAD_ACTIVE, tab.BREAK.join(draft)))

    def test_a_key_typed_into_the_resume_command_is_kept_after_the_draft(self):
        def hook(fake, keys):
            if fake.text == "/resume " + SUCCESSOR:
                fake.type("x")
        status, fake = self.carried(["别改数据库结构"], hooks=[hook])
        self.assertEqual(status, tab.HANDOFF_UNCONFIRMED)
        self.assertEqual((fake.text, fake.submitted), ("别改数据库结构x", []))
        self.assertNotIn("\r", self.sent)
        self.assertFalse(fake.kept)

    def test_cancellation_after_the_cut_restores_the_draft_without_enter(self):
        draft = ["需求说明：支付回调要做幂等", "订单状态机补齐超时分支"]
        def when(test):
            def hook(fake, keys):
                if test(fake, keys):
                    fake.cancelled = True
            return hook
        for name, test in (("after the cut", lambda f, keys: keys == list(tab.CUT_LINE) and not f.text),
                           ("in the loop", lambda f, keys: keys == list(tab.CUT_LINE)),
                           ("resume typed", lambda f, keys: f.text.startswith("/resume "))):
            with self.subTest(name):
                status, fake = self.carried(draft, hooks=[when(test)])
                self.assertNotEqual(status, 0)
                self.assertEqual(fake.submitted, [])
                self.assertNotIn("\r", self.sent)
                self.assertEqual(fake.text.replace(tab.BREAK, "\n"), "\n".join(draft))
                self.assertFalse(fake.kept)
                last_cut = max(i for i, keys in enumerate(fake.batches) if keys == list(tab.CUT_LINE))
                self.assertTrue(any(tab.PASTE_CUT[0] in keys or tab.UNDO[0] in keys
                                    for keys in fake.batches[last_cut + 1:]))

    def test_text_typed_in_the_new_thread_stays_below_the_draft(self):
        def hook(fake, keys):
            if fake.loaded and not fake.text and (13, "\r", 0) in keys:
                fake.type("新消息")
        status, fake = self.carried(["先别推送"], hooks=[hook])
        self.assertEqual((status, fake.submitted, fake.check), (0, [], "pirten-check=draft-02"))
        self.assertEqual(fake.text, "先别推送\n新消息")
        self.assertFalse(fake.kept)

    def test_the_marker_stays_while_the_draft_is_only_in_the_cut_buffer(self):
        def hook(fake, keys):
            if keys == list(tab.CUT_LINE) and not fake.text:
                fake.overlay = APPROVAL  # the composer is gone before the switch
        status, fake = self.carried(["先别推送"], hooks=[hook])
        self.assertNotEqual(status, 0)
        self.assertEqual((fake.kept, fake.check, fake.cut), (True, "pirten-check=draft-04", "先别推送"))
        self.assertNotIn("\r", self.sent)

    def test_an_unreadable_composer_is_left_alone_within_seconds(self):
        custom = (2, [ERROR] + [""] * 20 + ["› 先别推送"], ["", "  mock-model default", WARNING])
        for name, frame in (("status line", custom), ("picker", (-1, EXPERIMENTAL, [])),
                            ("approval", (-1, APPROVAL, []))):
            with self.subTest(name), patch.object(tab, "press", side_effect=AssertionError("typed")):
                self.time, self.frame = 0, frame
                status = tab.carry_draft(42, self.locks, MODEL, SUCCESSOR, lambda: True, "source")
                self.assertEqual(status, tab.NOT_EMPTY)
                self.assertLess(self.time, 2 * tab.UNREADABLE)
                self.claim.assert_not_called()

    def test_pickers_are_not_drafts_and_an_empty_first_line_is(self):
        for rows in (EXPERIMENTAL, APPROVAL):
            self.assertIsNone(tab.composer_block((-1, rows, [])))
        empty_first = (20, [ERROR, "", "", "›", "  补充说明：先别推送"], ["", STATUS, WARNING])
        self.assertEqual(tab.draft_block(empty_first, verified=True), ("›", "  补充说明：先别推送"))
        # Under an earlier prompt it must not pass for a blank /new page either.
        header = [">_ OpenAI Codex (v0.180.0)", "C:\\work", "", "› 上一条消息", "", ERROR]
        self.assertFalse(tab.welcome_page((20, header + ["", "›", "  补充说明"], ["", STATUS]), "C:\\work"))
        self.assertIsNone(tab.draft_block((2, [ERROR, "", "›", "  "], ["", STATUS, WARNING]), verified=True))

    def setUp(self):
        for name in ("kernel", "rm"):
            guard = patch.object(tab, name, object())
            guard.start()
            self.addCleanup(guard.stop)
        self.time = 0
        self.sent = []
        self.loaded = False
        self.picker = False
        self.frame = (2, [ERROR, "", EMPTY], ["", STATUS, WARNING])
        self.locks = Path("locks")
        patches = patch.multiple(
            tab, time=SimpleNamespace(monotonic=lambda: self.time, sleep=self.advance),
            attached=lambda pid: pid == 42, screen=lambda expected=None: self.frame, send=self.send,
            codex_owner=lambda file: 42 if self.loaded else None,
        )
        patches.start()
        self.addCleanup(patches.stop)
        claim = patch.object(tab, "claim_typing", return_value=True)
        self.claim = claim.start()
        self.addCleanup(claim.stop)

    def advance(self, seconds):
        self.time += seconds

    def send(self, pid, text):
        self.assertEqual(pid, 42)
        self.sent.append(text)
        if text != "\r":
            self.frame = (2 + len(text), ["› " + text], ["", STATUS, "   ⚠ 1 warning · f2 to view"])
        elif self.picker and len(self.sent) == 2:
            self.frame = (0, PICKER_DIRECTORY[:1], PICKER_DIRECTORY[1:])
        else:
            self.loaded = True

    def resume(self):
        return tab.resume_successor(42, self.locks, MODEL, SUCCESSOR, lambda: True)

    def test_xingchi_handoff_only_opens_the_verified_successor_and_leaves_drafts_alone(self):
        sid = SUCCESSOR[:-1] + '5'
        prompt = '【星驰 自动接续 ' + sid + '】离线回放'
        with TemporaryDirectory() as folder:
            root = Path(folder)
            saved = root / 'pirten-handoff' / sid / 'brief.json'
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({'source':sid, 'xingchiProvider':'xc'}), encoding='utf8')
            source = root / 'source.jsonl'
            source.touch()
            env = {'PIRTEN_GUARD_PROVIDER':'xc'}
            with patch.dict(tab.os.environ, env, clear=True):
                self.assertEqual(tab.main(saved, 'gpt-5.4', prompt), tab.BUSY)
            env['PIRTEN_GUARD_SUCCESSOR'] = SUCCESSOR
            with patch.dict(tab.os.environ, env, clear=True), patch.object(tab, 'kernel', Mock()), \
                    patch.object(tab, 'source_rollout', return_value=source), patch.object(tab, 'codex_owner', return_value=42), \
                    patch.object(tab, 'wait_for_composer', side_effect=[tab.NOT_EMPTY,0]), \
                    patch.object(tab, 'report_frame'), patch.object(tab, 'carry_draft') as carry, \
                    patch.object(tab, 'resume_successor', return_value=0) as resume:
                self.assertEqual(tab.main(saved, 'gpt-5.4', prompt), tab.NOT_EMPTY)
                carry.assert_not_called()
                resume.assert_not_called()
                self.assertEqual(tab.main(saved, 'gpt-5.4', prompt), 0)
                self.assertEqual(resume.call_args.args[3], SUCCESSOR)
                self.assertEqual(self.sent, [])

    def test_resume_never_uses_another_limited_writer_in_the_same_console(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            self.locks = root / 'thread-writer-locks'
            self.locks.mkdir()
            sid = SUCCESSOR[:-1] + '5'
            peer = SUCCESSOR[:-1] + '6'
            for thread in (sid, peer):
                (self.locks / (thread + '.lock')).touch()
            saved = root / 'pirten-handoff' / sid / 'brief.json'
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({'source': sid}), encoding='utf8')
            source = root / 'old.jsonl'
            source.touch()
            mock = Mock()
            mock.AttachConsole.return_value = True
            for error in [ERROR, '■ pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续']:
                self.frame = (2, [error, '', EMPTY], ['', STATUS, WARNING])
                with patch.object(tab, 'kernel', mock), patch.object(tab, 'source_rollout', return_value=source), \
                        patch.object(tab, 'codex_owner', side_effect=lambda f: None if f.stem == SUCCESSOR else 42), \
                        patch.dict(tab.os.environ, {'PIRTEN_GUARD_SUCCESSOR': SUCCESSOR}, clear=True):
                    status = tab.main(saved, MODEL, '【Pirten 自动接续 ' + sid + '】离线回放')
                self.assertEqual(self.sent, [])
                self.assertNotEqual(status, 0)
                self.claim.assert_not_called()

    def replay_shared(self, *, other=False, switch=False, duplicate=False, pinned=None,
                      explicit=False, draft=False, missing=False, stop=False, name=None, closed=False,
                      embedded=False, reopened=False, picker=None, wrong_cwd=False, wrapped=False,
                      sidebar=False, late_draft=False):
        # The recorded TUI and the daemon that owns both files have different PIDs.
        sid = SUCCESSOR[:-1] + '5'
        peer = SUCCESSOR[:-1] + '6'
        writer = 42 if embedded else 35040
        self.sent.clear()
        self.loaded = False
        self.claim.reset_mock()
        with TemporaryDirectory() as folder:
            root = Path(folder)
            locks = root / 'thread-writer-locks'
            locks.mkdir()
            for thread in (sid, peer):
                if thread == sid or not closed:
                    (locks / (thread + '.lock')).touch()
            saved = root / 'pirten-handoff' / sid / 'brief.json'
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps({'source': sid, 'cwd': r'C:\work'}), encoding='utf8')
            source = root / 'old.jsonl'
            source.touch()
            title = name or '回放终端接续'
            db = sqlite3.connect(root / 'state_5.sqlite')
            try:
                db.execute('create table threads(id primary key, name, cwd, archived)')
                for tid, label in [(sid, title), (peer, title if duplicate else '另一个任务')]:
                    db.execute('insert into threads values(?,?,?,0)', (tid, label, r'\\?\C:\work'))
                db.commit()
            finally:
                db.close()
            env = {'PIRTEN_GUARD_SUCCESSOR': SUCCESSOR, 'PIRTEN_GUARD_SHARED': '1',
                   'PIRTEN_GUARD_CANCEL': str(root / 'cancel')}
            if embedded or reopened:
                del env['PIRTEN_GUARD_SHARED']
            if pinned:
                env['PIRTEN_GUARD_PID'] = str(pinned)
            attached = None
            refreshes = 0
            mock = Mock()
            def attach(pid):
                nonlocal attached
                attached = pid
                return pid in (42, 51)
            mock.AttachConsole.side_effect = attach
            def owner(file):
                if file.stem == SUCCESSOR and not self.loaded:
                    return None
                return writer
            def frame(expected=None):
                nonlocal refreshes
                if picker and len(self.sent) == 2:
                    lines = [line.replace('C:\\work2', picker) for line in PICKER_DIRECTORY]
                    return 0, lines[:1], lines[1:]
                ours = (attached == 42 or other) and not missing and not (switch and self.sent)
                label = (sid if explicit else title) if ours else (peer if explicit else '另一个任务')
                if label.startswith('【Pirten'):
                    label = label.split('】')[0] + '】请用 UTF-8…'
                path = r'C:\wrong' if wrong_cwd else r'C:\work'
                status = ['', '  pirten/example xhigh · ' + path + ' · ' + label, WARNING]
                if wrapped:
                    status = ['', '  pirten/example xhigh · C:\\wo', '  rk · ' + label[:3],
                              '  ' + label[3:], WARNING]
                refreshes += 1
                if late_draft and self.sent:
                    prompt = '› ' + self.sent[0] + ' 草稿'
                elif self.sent:
                    prompt = '› ' + self.sent[0]
                else:
                    prompt = '› 草稿' if draft else EMPTY
                result = 2, [ERROR, '', prompt], status
                return with_sidebar(result, title='邻居任务 ' + str(refreshes)) if sidebar else result
            def send(pid, text):
                self.picker = bool(picker)
                self.send(pid, text)
                if stop:
                    (root / 'cancel').touch()
            with patch.object(tab, 'kernel', mock), patch.object(tab, 'source_rollout', return_value=source), \
                    patch.object(tab, 'codex_owner', side_effect=owner), patch.object(tab, 'screen', side_effect=frame), \
                    patch.object(tab, 'attached', side_effect=lambda pid: pid == attached), \
                    patch.object(tab.ct, 'get_last_error', return_value=6, create=True), \
                    patch.object(tab, 'codex_pids', return_value=[35040, 51, 42]), \
                    patch.object(tab, 'send', side_effect=send), patch.dict(tab.os.environ, env, clear=True):
                return tab.main(saved, MODEL, '【Pirten 自动接续 ' + sid + '】离线回放')

    def test_shared_status_row_keeps_matching_after_subagents_ran(self):
        sid = "01a2c000-1111-7222-8333-444455556666"
        with TemporaryDirectory() as folder:
            home = Path(folder)
            with closing(sqlite3.connect(home / "state_5.sqlite")) as db:
                db.execute("CREATE TABLE threads (id TEXT, name TEXT, cwd TEXT, archived INTEGER)")
                db.execute("INSERT INTO threads VALUES (?, ?, ?, 0)", (sid, "修复支付", "C:\\work"))
                db.commit()
            brief = {"source": sid, "cwd": "C:\\work"}
            row = "  pirten/example xhigh · C:\\work · 修复支付"
            for suffix, expected in (("", True), (" · Main [default]", True), (" · Ada [explorer]", False)):
                with self.subTest(suffix=suffix):
                    frame = (2, [EMPTY], ["", row + suffix, "  ← for agents · ? for shortcuts"])
                    self.assertEqual(tab.shared_frame(frame, home, brief), expected)

    def test_shared_console_search_uses_only_local_codex_rows(self):
        rows = b'"codex.exe","2500","Console"\r\n"other.exe","42"\r\n"CODEX.EXE","35040"\r\n'
        with patch.dict(tab.os.environ, {'SystemRoot': r'C:\Windows'}), \
                patch.object(tab.subprocess,'CREATE_NO_WINDOW',0x08000000,create=True), \
                patch.object(tab.subprocess, 'run', return_value=SimpleNamespace(stdout=rows)) as run:
            self.assertEqual(tab.codex_pids(), [2500, 35040])
            self.assertIn('imagename eq codex.exe', run.call_args.args[0])
            run.side_effect = OSError()
            self.assertEqual(tab.codex_pids(), [])

    def test_shared_terminal_uses_the_right_console_and_daemon_lock_for_success(self):
        for case in [{}, {'explicit': True, 'duplicate': True}, {'duplicate': True, 'closed': True},
                     {'reopened': True}, {'embedded': True}, {'wrapped': True}, {'sidebar': True},
                     {'name': '【Pirten 自动接续 ' + SUCCESSOR[:-1] + '9】请用 UTF-8 读取交接文件'}]:
            self.assertEqual(self.replay_shared(**case), 0, case)
            self.assertEqual(self.sent, ['/resume ' + SUCCESSOR, '\r'])
            self.claim.assert_called_once()

    def test_shared_terminal_routes_a_draft_through_the_recovery_marker(self):
        with patch.object(tab, 'carry_draft', return_value=0) as carry:
            self.assertEqual(self.replay_shared(draft=True), 0)
        carry.assert_called_once()
        pid, locks, model, successor, _, source = carry.call_args.args
        self.assertEqual((pid, model, successor), (42, MODEL, SUCCESSOR))
        self.assertEqual(carry.call_args.kwargs['cut_file'], locks.parent / 'pirten-handoff' / source / 'draft.cut')
        self.assertEqual(self.sent, [])

    def test_shared_terminal_rejects_ambiguous_changed_and_occupied_tabs(self):
        for case in [{'duplicate': True}, {'other': True}, {'pinned': 51}, {'missing': True},
                     {'explicit': True, 'wrong_cwd': True},
                     {'wrong_cwd': True}, {'embedded': True, 'missing': True}, {'embedded': True, 'duplicate': True}]:
            self.assertNotEqual(self.replay_shared(**case), 0, case)
            self.assertEqual(self.sent, [], case)
            self.claim.assert_not_called()
        for case in [{'switch': True}, {'stop': True}, {'late_draft': True}]:
            self.assertNotEqual(self.replay_shared(**case), 0, case)
            self.assertEqual(self.sent, ['/resume ' + SUCCESSOR], case)

    def test_shared_identity_is_limited_to_the_active_status_line(self):
        brief = {'source': SUCCESSOR, 'cwd': r'C:\work'}
        status = '  pirten/example xhigh · C:\\work · '
        for label in ['另一个任务', '说明 ' + SUCCESSOR, SUCCESSOR[:-2] + '…']:
            frame = (2, [SUCCESSOR, ERROR, '', EMPTY], ['', status + label, WARNING])
            self.assertFalse(tab.shared_frame(with_sidebar(frame, 44, SUCCESSOR), Path.cwd(), brief))
        self.assertTrue(tab.shared_frame(with_sidebar((2, [ERROR, '', EMPTY],
                            ['', status + SUCCESSOR, WARNING])), Path.cwd(), brief))

    def test_shared_terminal_confirms_only_the_saved_directory(self):
        for embedded in (False, True):
            self.assertEqual(self.replay_shared(embedded=embedded, picker=r'C:\work'), 0)
            self.assertEqual(self.sent, ['/resume ' + SUCCESSOR, '\r', '\r'])
        self.assertNotEqual(self.replay_shared(picker=r'C:\another'), 0)
        self.assertEqual(self.sent, ['/resume ' + SUCCESSOR, '\r'])

    def test_stop_written_after_resume_echo_blocks_enter_and_directory_selection(self):
        for after in [1, 2]:
            self.picker = True
            self.sent.clear()
            self.loaded = False
            self.frame = (2, [ERROR, '', EMPTY], ['', STATUS, WARNING])
            with TemporaryDirectory() as folder:
                record = Path(folder) / 'stopped.json'
                def send(pid, text):
                    self.send(pid, text)
                    if len(self.sent) == after:
                        record.write_text('{"at":124,"category":"safety-violation"}')
                env = {'PIRTEN_GUARD_STOP': str(record), 'PIRTEN_GUARD_RESUMED': '123'}
                with patch.dict(tab.os.environ, env), patch.object(tab, 'send', side_effect=send):
                    result = self.resume()
                self.assertEqual(self.sent, ['/resume ' + SUCCESSOR, '\r'][:after])
                self.assertNotEqual(result, 0)

    def test_sidebar_focus_after_resume_keeps_enter_out_of_the_sidebar(self):
        def send(pid, text):
            self.send(pid, text)
            _, rows, footer = with_sidebar(self.frame)
            self.frame = (26, rows, footer)
        with patch.object(tab, "send", side_effect=send):
            self.assertEqual(self.resume(), tab.HANDOFF_UNCONFIRMED)
        self.assertEqual(self.sent, ["/resume " + SUCCESSOR])

    def test_types_one_command_and_waits_for_the_thread(self):
        self.assertEqual(self.resume(), 0)
        self.assertEqual(self.sent, ["/resume " + SUCCESSOR, "\r"])

    def test_wrapped_counting_notice_above_background_terminals(self):
        first = '■ {"error":{"code":"invalid_request_error","message":"pirten: 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话'
        second = '继续，已有合格记录不受影响。 (HTTP 400, invalid_request_error)","type":"invalid_request_error"}}'
        footer = ["", "  GPT-6.3 Astra · pirten xhigh fast · D:/work · 修复接续", WARNING]
        rows = [first, second, "", "  2 background terminals running · /ps to view · /stop to close", ""]
        for history, prompt in ((rows[1:], EMPTY), (rows, "› 草稿")):
            self.frame = tab.composer_frame(2, [*history, prompt], footer, False)
            self.assertNotEqual(self.resume(), 0)
            self.assertEqual(self.sent, [])
        self.frame = tab.composer_frame(2, [*rows, EMPTY], footer, False)
        self.assertEqual(self.resume(), 0)
        self.assertEqual(self.sent, ["/resume " + SUCCESSOR, "\r"])

    def test_unknown_or_blank_error_body_still_resumes_once(self):
        for message in ("■", "■ opaque", "■ 改过的报错", '■ {"reason":"E123"}'):
            self.loaded = False
            self.sent.clear()
            self.frame = (2, [message, "", EMPTY], ["", STATUS, WARNING])
            self.assertEqual(self.resume(), 0)
            self.assertEqual(self.sent, ["/resume " + SUCCESSOR, "\r"])

    def test_verified_writer_can_resume_after_banner_scrolls_away(self):
        self.frame = (2, ["…", EMPTY], ["", STATUS, WARNING])
        source = "01a2c4ae-4d93-7950-9280-b161ab1c4785"
        with patch.object(tab, "shared_process", return_value=True):
            self.assertEqual(tab.resume_successor(42, self.locks, MODEL, SUCCESSOR, lambda: True, source),
                             tab.BACKGROUND)
            self.assertEqual(self.sent, [])
        with patch.object(tab, "shared_process", return_value=False):
            for prompt in ("› 草稿", "› /new"):
                self.frame = (2, ["…", prompt], ["", STATUS, WARNING])
                self.assertNotEqual(tab.resume_successor(42, self.locks, MODEL, SUCCESSOR, lambda: True, source), 0)
                self.assertEqual(self.sent, [])
            self.frame = (2, ["…", EMPTY], ["", STATUS, WARNING])
            self.assertEqual(tab.resume_successor(42, self.locks, MODEL, SUCCESSOR, lambda: True, source), 0)
            self.assertEqual(self.sent, ["/resume " + SUCCESSOR, "\r"])

    def test_confirms_only_the_session_directory_question(self):
        self.picker = True
        self.assertEqual(self.resume(), 0)
        self.assertEqual(self.sent, ["/resume " + SUCCESSOR, "\r", "\r"])

    def test_draft_or_missing_limit_sends_nothing(self):
        for frame in ((8, [ERROR, "", "› 草稿"], ["", STATUS]), (2, ["其他内容", "", EMPTY], ["", STATUS])):
            self.frame = frame
            self.assertNotEqual(self.resume(), 0)
            self.assertEqual(self.sent, [])

    def test_a_loaded_thread_is_not_typed_again(self):
        self.loaded = True
        self.assertEqual(self.resume(), 0)
        self.assertEqual(self.sent, [])
        self.claim.assert_not_called()

    def test_welcome_screen_cannot_stand_in_for_the_source_when_the_error_scrolled_out(self):
        self.frame = (2, ['>_ OpenAI Codex (v0.180.0)', r'C:\work', '', EMPTY], ['', STATUS, WARNING])
        result = tab.resume_successor(42, self.locks, MODEL, SUCCESSOR, lambda: True,
                                      'old', brief={'cwd': r'C:\work'})
        self.assertNotEqual(result, 0)
        self.assertEqual(self.sent, [])
        self.claim.assert_not_called()

    def test_resume_waits_for_a_late_echo_without_retyping(self):
        def delayed(expected=None):
            if self.sent and self.time < 8:
                return 3, ['› /res'], ['', STATUS]
            return self.frame
        with patch.object(tab, 'screen', side_effect=delayed):
            self.assertEqual(self.resume(), 0)
        self.assertEqual(self.sent, ['/resume ' + SUCCESSOR, '\r'])

    def test_wrapped_picker_requires_the_whole_highlighted_session_path(self):
        lines = ['  Working directory ·', '  resume', '', '› 1. Use session',
                 r'   directory (C:\My Project\wo', '   rk)', *PICKER_DIRECTORY[5:-1],
                 '  enter continue · esc use session ·', '  ctrl+c quit']
        frame = 0, lines[:1], lines[1:]
        self.assertTrue(tab.resume_picker(frame))
        self.assertTrue(tab.picker_directory_matches(frame, r'C:\My Project\work'))
        self.assertFalse(tab.picker_directory_matches(frame, r'C:\My Project\other'))
        lines[3] = '  1. Use session'
        lines[6] = '› 2. Use current directory (C:\\work)'
        self.assertFalse(tab.resume_picker((0, lines[:1], lines[1:])))

    def test_enter_waits_for_an_exact_echo(self):
        def mistyped(pid, text):
            self.sent.append(text)
            self.frame = (3, ["› /res"], ["", STATUS])
        with patch.object(tab, "send", side_effect=mistyped):
            self.assertEqual(self.resume(), tab.HANDOFF_UNCONFIRMED)
        self.assertEqual(self.sent, ["/resume " + SUCCESSOR])

    def test_unloaded_thread_is_reported(self):
        def never(pid, text):
            self.send(pid, text)
            self.loaded = False
        with patch.object(tab, "send", side_effect=never):
            self.assertEqual(self.resume(), tab.RESUME_UNCONFIRMED)

    def test_a_known_route_cannot_hide_a_draft_or_control_below_the_prompt(self):
        for extra in ('› 草稿', 'enter select · esc back', '  • 对话内容', '→ other/model'):
            self.frame = (2, [ERROR, '', EMPTY], ['', STATUS, extra, WARNING])
            self.assertNotEqual(self.resume(), 0, extra)
            self.assertEqual(self.sent, [])

    def test_route_status_row_with_hidden_cursor_keeps_the_composer(self):
        # 0.180 shows "provider/model effort · directory · title", which wraps when narrow.
        wrapped = ["", "  pirten/example xhigh · ~\\AppData\\Local\\Temp\\pirten-term-",
                   "  M7obqp\\work · PG-SRC", WARNING]
        for footer in (["", STATUS, WARNING], wrapped):
            frame = tab.composer_frame(2, [ERROR, "", EMPTY], footer, False)
            self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0, footer)
        draft = ["  继续写的第二行", "", STATUS]
        self.assertNotEqual(tab.composer_frame(2, [ERROR, "", "› 第一行"], draft, False)[0], 2)

    def test_three_line_status_in_a_narrow_pane_still_types(self):
        # 80x24: the title wraps the model row to three lines; one tail looks like a model name.
        footer = ["", "  pirten/example xhigh · ~\\AppData\\work · 【Pirten", "  src/app.ts 自动接续 0123",
                  "  请用 UTF-8…", WARNING]
        self.assertEqual(tab.composer_status((2, [ERROR, "", EMPTY], footer), MODEL, check_error=True), 0)
        self.assertEqual(tab.composer_status((2, [ERROR, "", EMPTY], ["", "other/model · x · y"]), MODEL), tab.WRONG_MODEL)
        self.assertEqual(tab.composer_status((2, [ERROR, "", EMPTY], footer + ["  草稿"]), MODEL), tab.LAYOUT)

    def test_long_title_keeps_the_controls_at_the_bottom(self):
        footer = ["", "  pirten/example xhigh · C:/work · 【Pirten", "  自动接续", "  任务编号",
                  "  读取交接文件", "  会话标题", WARNING]
        for extra, expected in [([], 0), (["› 正在输入"], tab.LAYOUT), (["  草稿"], tab.LAYOUT)]:
            frame = (2, [ERROR, "", EMPTY], footer + extra)
            self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), expected)

    def test_status_row_that_wraps_after_the_separator(self):
        footer = ["", "  pirten/example xhigh ·", "  ~\\AppData\\work · PG-SRC", "  [[400]]", WARNING]
        frame = tab.composer_frame(2, [ERROR, "", EMPTY], footer, False)
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)

    def test_console_errors_before_the_first_key_stay_retryable(self):
        with patch.object(tab, "typing_claimed", False):
            self.assertEqual(tab.io_failure("read", 6, before_input=not tab.typing_claimed), 43)
            with patch.dict(tab.os.environ, {"PIRTEN_GUARD_UNSENT": ""}):
                self.assertTrue(claim_first_key())
            self.assertTrue(tab.typing_claimed)

    def test_a_slash_token_after_a_wrapped_row_is_not_another_model(self):
        footer = ["", "  pirten/example xhigh · ~\\AppData\\work · 【Pirten", "  src/app.ts", WARNING]
        self.assertEqual(tab.composer_status((2, [ERROR, "", EMPTY], footer), MODEL, check_error=True), 0)

    def test_characters_outside_the_bmp_are_sent_as_two_units(self):
        sent = []
        kernel = Mock()
        kernel.CreateFileW.return_value = 7
        def write(handle, records, count, written):
            sent.extend(records[i].char for i in range(count) if records[i].pressed)
            written._obj.value = count
            return 1
        kernel.WriteConsoleInputW.side_effect = write
        with patch.object(tab, "kernel", kernel), patch.object(tab, "send", send_keys), \
                patch.object(tab, "attached", return_value=True):
            tab.send(42, "a\U0001f525")
        self.assertEqual([ord(c) for c in sent], [97, 0xD83D, 0xDD25])


if __name__ == "__main__":
    unittest.main()
