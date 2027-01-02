"""Offline + live macOS PTY replay tests for same_tab_macos.py."""

import json
import os
import sys
import threading
import time
import unittest
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
if sys.platform == "win32":
    raise unittest.SkipTest("requires POSIX terminals and Unix sockets")

import same_tab_macos as tab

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
    x, rows, footer = frame
    lines = [(title if i % 2 else "  Inactive · master").ljust(width) + "│ " + line
             for i, line in enumerate(rows + footer)]
    return x + width + 2 if x >= 0 else -1, lines[:len(rows)], lines[len(rows):]


class VirtualScreenTests(unittest.TestCase):
    def test_ansi_cursor_alt_screen_and_visibility(self):
        vs = tab.VirtualScreen(cols=80, rows=12)
        vs.feed(b"\x1b[?1049h\x1b[2J\x1b[1;1H" + ERROR.encode("utf-8"))
        vs.feed(b"\x1b[4;1H" + EMPTY.encode("utf-8"))
        vs.feed(b"\x1b[6;1H  " + MODEL.encode("utf-8"))
        vs.feed(b"\x1b[7;1H  ? for shortcuts")
        vs.feed(b"\x1b[4;3H\x1b[?25l")
        x, above, below, visible = vs.snapshot()
        self.assertFalse(visible)
        self.assertEqual(x, 2)
        frame = tab.composer_frame(x, above, below, visible)
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)

    def test_split_utf8_and_chinese_sidebar_alignment(self):
        vs = tab.VirtualScreen(cols=120, rows=10)
        titles = ["项目一", "已结束", "当前对话", "会话"]
        right = [ERROR, "", EMPTY, MODEL]
        for idx, (title, text) in enumerate(zip(titles, right), start=1):
            pad = 22 - sum(2 if ord(c) > 127 else 1 for c in title)
            raw = f"\x1b[{idx};1H{title}{' ' * pad}│ {text}".encode("utf-8")
            # Feed byte-by-byte to verify incremental UTF-8 decoding.
            for b in raw:
                vs.feed(bytes([b]))
        vs.feed(b"\x1b[3;27H")  # cell col 26 (0-based): 22 + '│' + ' ' + '›' + ' '
        x, above, below, visible = vs.snapshot()
        self.assertTrue(visible)
        frame = tab.composer_frame(x, above, below, visible)
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)

    def test_scroll_erase_and_osc_stripping(self):
        vs = tab.VirtualScreen(cols=60, rows=5)
        vs.feed("\x1b]0;Window Title\x07line1\r\nline2\r\nline3\r\nline4\r\nline5\r\nline6")
        x, above, below, _ = vs.snapshot()
        self.assertEqual(above[0], "line2")
        self.assertEqual(above[-1], "line6")
        self.assertEqual(x, 5)


class MacOSBackendTests(unittest.TestCase):
    def test_lsof_parsing_filters_codex_and_requires_single_owner(self):
        fake_single = SimpleNamespace(returncode=0, stdout="p1234\ncCodex\np9999\ncSpotlight\n", stderr="")
        fake_multi = SimpleNamespace(returncode=0, stdout="p1234\ncCodex\np5678\nccodex\n", stderr="")
        fake_node = SimpleNamespace(returncode=0, stdout="p4321\ncnode\n", stderr="")
        fake_ps_codex = SimpleNamespace(returncode=0, stdout="/opt/homebrew/bin/node /lib/@openai/codex/bin/codex.js\n", stderr="")
        with TemporaryDirectory() as root:
            f = Path(root) / "test.lock"
            f.write_text("")
            with patch.object(tab, "_run_cmd", return_value=fake_single):
                self.assertEqual(tab.codex_owner(f), 1234)
            with patch.object(tab, "_run_cmd", return_value=fake_multi):
                self.assertIsNone(tab.codex_owner(f))
            with patch.object(tab, "_run_cmd", side_effect=[fake_node, fake_ps_codex]):
                self.assertEqual(tab.codex_owner(f), 4321)

    def test_terminal_app_readonly_respects_draft_and_uses_background_when_idle(self):
        with TemporaryDirectory() as root:
            rollout = Path(root) / "rollout.jsonl"
            rollout.write_text("hello")
            version = tab.rollout_version(rollout)
            backend = tab.TerminalAppReadOnlyBackend(42, "/dev/ttys001")
            prev = tab._ACTIVE_BACKEND
            tab._ACTIVE_BACKEND = backend
            try:
                draft_text = f"{ERROR}\n\n› 我正在写一半草稿\n\n  {MODEL}\n  ? for shortcuts\n"
                idle_text = f"{ERROR}\n\n{EMPTY}\n\n  {MODEL}\n  ? for shortcuts\n"
                with patch.object(tab, "_osascript", return_value=draft_text):
                    self.assertEqual(
                        tab.prepare_handoff(42, Path(root), MODEL, rollout, version, {"source": "old"}, lambda: True),
                        tab.NOT_EMPTY,
                    )
                with patch.object(tab, "_osascript", return_value=idle_text), \
                        patch.object(tab.time, "sleep"):
                    self.assertEqual(
                        tab.prepare_handoff(42, Path(root), MODEL, rollout, version, {"source": "old"}, lambda: True),
                        tab.BACKGROUND,
                    )
            finally:
                tab._ACTIVE_BACKEND = prev

    def test_branch_check_rejects_another_client_or_provider(self):
        with TemporaryDirectory() as root:
            file = Path(root) / 'events.jsonl'
            def state(**override):
                meta = dict(id='next', source='cli', originator='codex_cli_rs', model_provider='magpie')
                meta.update(override)
                records = [('session_meta', meta), ('event_msg', dict(type='task_started', turn_id='t')),
                           ('turn_context', dict(model=MODEL, turn_id='t')),
                           ('response_item', dict(type='message', role='user', content=[dict(text=QUESTION)])),
                           ('event_msg', dict(type='task_complete', turn_id='t'))]
                file.write_text(''.join(json.dumps(dict(type=k, payload=p)) + '\n' for k, p in records))
                return tab.branch_state(file, 'next', MODEL, QUESTION)
            self.assertEqual(state(), 'ready')
            self.assertEqual(state(source='vscode'), 'stop')
            self.assertEqual(state(model_provider='openai'), 'stop')
            self.assertEqual(state(thread_source='subagent'), 'stop')

    def test_tmux_backend_read_and_send(self):
        backend = tab.TmuxBackend(42, "/opt/homebrew/bin/tmux", "%3")
        meta = SimpleNamespace(returncode=0, stdout="2\t2\t1\t6\n", stderr="")
        cap = SimpleNamespace(returncode=0, stdout=f"{ERROR}\n\n{EMPTY}\n\n  {MODEL}\n  ? for shortcuts\n", stderr="")
        after = SimpleNamespace(returncode=0, stdout="2\t2\n", stderr="")
        ok = SimpleNamespace(returncode=0, stdout="", stderr="")
        with patch.object(tab, "_run_cmd", side_effect=[meta, cap, after, ok, ok]) as run_cmd:
            frame = backend.read_screen()
            self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)
            backend.send("/new")
            backend.send("\r")
        self.assertEqual(run_cmd.call_args_list[3].args[0], ["/opt/homebrew/bin/tmux", "send-keys", "-t", "%3", "-l", "--", "/new"])
        self.assertEqual(run_cmd.call_args_list[4].args[0], ["/opt/homebrew/bin/tmux", "send-keys", "-t", "%3", "Enter"])

    def test_live_pty_guard_end_to_end_screen_and_send(self):
        """Run a real fake TUI inside PtyGuard over a real Unix socket on macOS."""
        with TemporaryDirectory() as root:
            home = Path(root)
            received_file = home / "received.txt"
            fake_tui = (
                "import sys, termios, tty\n"
                "sys.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[1;1H" + ERROR + "\\x1b[3;1H" + EMPTY +
                "\\x1b[5;1H  " + MODEL + "\\x1b[6;1H  ? for shortcuts\\x1b[3;3H')\n"
                "sys.stdout.flush()\n"
                "line = sys.stdin.readline().strip()\n"
                f"open({str(received_file)!r}, 'w', encoding='utf-8').write(line)\n"
            )
            guard = tab.PtyGuard([sys.executable, "-u", "-c", fake_tui], home=home)
            result = {}

            def drive():
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and (guard.child_pid is None or not tab.socket_path_for(guard.child_pid, home).exists()):
                    time.sleep(0.05)
                pid = guard.child_pid
                sock = tab.socket_path_for(pid, home)
                backend = tab.PtyProxyBackend(pid, sock)
                # Wait for fake TUI to draw the limit screen.
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    frame = backend.read_screen()
                    if tab.composer_status(frame, MODEL, check_error=True) == 0:
                        result["verified"] = True
                        break
                    time.sleep(0.05)
                backend.send("/new\r")

            t = threading.Thread(target=drive, daemon=True)
            t.start()
            rc = guard.run()
            t.join(timeout=5)
            self.assertEqual(rc, 0)
            self.assertTrue(result.get("verified"))
            self.assertEqual(received_file.read_text(encoding="utf-8"), "/new")
            self.assertFalse(tab.socket_path_for(guard.child_pid, home).exists())


class MacOSTerminalReplay(unittest.TestCase):
    def setUp(self):
        self.time = 0
        self.rollout = Mock()
        self.rollout.stat.return_value.st_size = 1024
        self.rollout.stat.return_value.st_mtime_ns = 7
        self.version = (1024, 7)
        self.locks = Mock()
        self.new = Path("01234567-89ab-7000-8000-000000000002.lock")
        self.sent = []
        self.frame = IDLE
        self.picker = None
        self.locks.glob.return_value = []
        patches = patch.multiple(
            tab,
            time=SimpleNamespace(monotonic=lambda: self.time, sleep=self.advance),
            attached=lambda pid: pid == 42,
            codex_owner=lambda file: 42,
            screen=lambda expected=None: self.frame,
            send=self.send,
        )
        patches.start()
        self.addCleanup(patches.stop)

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

    def welcome(self, shown="~/Desktop/示例项目", prompt=EMPTY):
        return (2, ["  >_ OpenAI Codex (v0.180.0)", "     " + shown, "  permissions: YOLO mode",
                    "", "    ⠀⠉⢀⣀⠈⠉", "", prompt], ["", MODEL, "← for agents · ? for shortcuts"])

    def outgoing(self):
        old = Path("01234567-89ab-7000-8000-000000000001.lock")
        self.locks.glob.return_value = [old, self.new]
        self.frame = self.welcome()
        return {"source": old.stem, "cwd": str(Path.home() / "Desktop" / "示例项目")}

    def test_delayed_redraw_then_current_worktree(self):
        self.picker = PICKER
        with patch.object(tab, "screen", side_effect=lambda: IDLE if self.time > 4 else (0, [], [])):
            self.assertEqual(tab.wait_for_composer(42, MODEL, self.rollout, self.version), 0)
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "\r", "交接内容", "\r"])

    def test_same_directory_welcome_supports_posix_and_shortened_paths(self):
        brief = self.outgoing()
        tip = ["", "  Tip: Use /fork to branch the current chat"]
        for shown, sidebar in product(("~/Desktop/示例项目", "~/…/示例项目"), (False, True)):
            frame = (2, ["  >_ OpenAI Codex (v0.180.0)", "     " + shown, *tip, "", EMPTY],
                     ["", MODEL, "← for agents · ? for shortcuts"])
            if sidebar:
                frame = with_sidebar(frame)
            self.assertTrue(tab.welcome_page(frame, brief["cwd"]), (shown, sidebar))
        for bad in ("…", "~/…", "~/Desktop/示例…目", "…/示例项目", "~/其他/…/示例项目"):
            self.assertFalse(tab.welcome_page(self.welcome(bad), brief["cwd"]), bad)

    def test_codex_0180_keeps_old_writer_for_a_minute(self):
        old = Path("01234567-89ab-7000-8000-000000000001.lock")
        self.locks.glob.side_effect = lambda pattern: (
            [old] if len(self.sent) < 2 else [old, self.new] if self.time < 61 else [self.new]
        )
        result = tab.switch(42, self.locks, MODEL, "交接内容", brief={"source": old.stem})
        self.assertEqual(result, 0)
        self.assertGreaterEqual(self.time, 61)
        self.assertEqual(self.sent, ["/new", "\r", "交接内容", "\r"])

    def test_host_restart_resumes_exact_new_writer_once(self):
        sid = "01234567-89ab-7000-8000-000000000001"
        prompt = "【Pirten 自动接续 " + sid + "】读取交接摘要"
        fake_backend = SimpleNamespace(name="tmux", read_only=False, pid=42, alive=lambda: True)
        with TemporaryDirectory() as root, patch.dict(os.environ, {"PIRTEN_GUARD_PROVIDER": "pirten"}):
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
            self.frame = (2, [EMPTY], ["", MODEL])
            with patch.object(tab.time, "time", create=True, return_value=1000), \
                    patch.object(tab, "detect_backend", return_value=fake_backend):
                with patch.object(tab, "wait_for_replacement", side_effect=SystemExit), self.assertRaises(SystemExit):
                    tab.finish_replacement(42, self.locks, self.new, MODEL, prompt, None, marker)
                raw = marker.read_text()
                self.assertEqual(json.loads(raw)["target"], self.new.stem)
                os.environ["PIRTEN_GUARD_RESUME"] = raw
                with patch.object(tab, "codex_owner", return_value=99):
                    self.assertEqual(tab.main(saved, MODEL, prompt), tab.NEW_THREAD_ACTIVE)
                self.assertEqual(self.sent, [])
                self.assertEqual(tab.main(saved, MODEL, prompt), 0)
                self.assertFalse(marker.exists())
                self.assertEqual(self.sent, [prompt, "\r"])

    def test_hidden_cursor_parked_composer_and_sidebar_protection(self):
        history = ["• 正在检查", "", ERROR, ""]
        status = ["", "  GPT-6.3 Astra · pirten xhigh fast · ~/demo · Clarify",
                  "  ← for agents · ? for shortcuts            ⚠ 1 warning · f2 to view"]
        lines = history + [EMPTY] + status
        frame = tab.composer_frame(4, lines[:2], lines[2:], False)
        self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)
        draft_lines = history + ["› 用户草稿"] + status
        draft_frame = tab.composer_frame(4, draft_lines[:2], draft_lines[2:], False)
        self.assertNotEqual(tab.composer_status(draft_frame, MODEL, check_error=True), 0)

    def test_branch_question_and_shared_process_isolation(self):
        with patch.object(tab, "queued_handoff", return_value=0) as queue:
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", question=QUESTION), 0)
        self.assertEqual(self.sent, ["/new", "\r", QUESTION, "\r"])
        queue.assert_called_once_with(42, self.new, MODEL, QUESTION, "交接内容")

        self.sent.clear()
        self.frame = IDLE
        self.locks.glob.return_value = [self.new]
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", brief={"source": "old"}), tab.BACKGROUND)
        self.assertEqual(self.sent, [])

    def test_only_the_helper_that_claims_unsent_marker_types(self):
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

    def test_tall_footer_and_background_quota_exemption(self):
        meter = "→ workbuddy-ai/aux workbuddy-ai Credits 0% Extra credits 27% Total credits 23%"
        rows = ["■ 当前会话上下文已接近 250K 上限，请直接新开一个会话继续", "", EMPTY]
        self.assertEqual(tab.composer_status((2, rows, ["", meter, "? for shortcuts"]), MODEL, check_error=True), 0)

        tall_status = ["", "  GPT-6.3 Astra · pirten xhigh fast · /demo · Task",
                       "  ← for agents · ? for shortcuts", "", "  ⚠ 1 warning · f2 to view"]
        self.frame = (2, [ERROR, "", EMPTY], tall_status)
        self.assertEqual(
            tab.prepare_handoff(42, self.locks, MODEL, self.rollout, self.version, {"source": "old"}, lambda: True),
            tab.BACKGROUND,
        )
        persistent_footer = [
            "",
            "  GPT-6.3 Astra · Pirten 开发者计划 persistent · ~/demo-project · 核对进度并继续 Pirten 任务",
            "  ← for agents · ? for shortcuts                                               ∞ Persistent · ⚠ 2 warnings · f2 to view",
        ]
        self.assertTrue(all(tab.known_status_row(row) for row in persistent_footer))
        hidden_frame = tab.composer_frame(2, [ERROR, "", EMPTY], persistent_footer, False)
        self.assertEqual(tab.composer_status(hidden_frame, MODEL, check_error=True), 0)

    def test_current_limit_messages(self):
        for message in ("当前会话已达 130 轮上限，建议整理交接摘要后在新会话中继续。",
                        "本会话累计调用已达 140 次上限，跨日不清零，重发也可能计次。请新开会话继续",
                        "当前会话已达 140 次调用上限，请新开会话继续。",
                        "当前会话输入上下文已接近 400 k 上限，请直接新开一个会话继续。",
                        "当前会话上下文已达到或接近 400K 上限，请新开会话继续。",
                        "当前会话已达 100 轮上限，请在新会话中继续。",
                        "当前会话输入上下文已达到 1M 上限，请直接新开一个会话继续。",
                        "当前会话已达80轮上限，请新开会话继续",
                        "单会话助手轮数已达 80 轮上限，请新开会话继续",
                        "当前会话已达 80 轮上限，建议整理交接摘要后在新会话中继续。",
                        "当前会话已达 80 轮上限。请在新会话中继续。",
                        "本会话累计调用已达 95 次上限，跨日不清零，重发也可能计次。请新开会话继续",
                        "本会话累计调用已达 95 次上限，请新开会话继续",
                        "本会话累计调用已达100次上限，跨日不清零，重发也可能计次。请新开会话继续"):
            frame = (2, [message, "", EMPTY], ["", MODEL, "  ? for shortcuts"])
            self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), 0)

    def test_limit_requires_handoff_advice(self):
        for message in ("当前会话已达 140 轮上限，请在新会话中继续。",
                        "当前会话已达 111 轮，建议在新会话中继续。", "当前会话已达 130 轮上限，请稍后重试",
                        "当前会话已达80轮上限，请稍后重试", "当前会话已达80轮上限，等待用户确认",
                        "建议整理交接摘要后在新会话中继续。"):
            frame = (2, [message, "", EMPTY], ["", MODEL, "  ? for shortcuts"])
            self.assertEqual(tab.composer_status(frame, MODEL, check_error=True), tab.NO_LIMIT)


if __name__ == "__main__":
    unittest.main()
