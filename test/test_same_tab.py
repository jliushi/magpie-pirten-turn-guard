"""Offline console replay. No Codex process or network connection is used."""

import io
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import same_tab as tab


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


class TerminalReplay(unittest.TestCase):
    def setUp(self):
        # Fail closed if any test tries to access a real console or owner.
        for name in ("kernel", "rm"):
            guard = patch.object(tab, name, object())
            guard.start()
            self.addCleanup(guard.stop)
        self.time = 0
        self.rollout = Mock()
        self.rollout.stat.return_value.st_mtime_ns = 7
        self.locks = Mock()
        self.new = Path("01234567-89ab-7000-8000-000000000002.lock")
        self.sent = []
        self.frame = IDLE
        self.locks.glob.return_value = []
        patches = patch.multiple(
            tab, time=SimpleNamespace(monotonic=lambda: self.time, sleep=self.advance),
            attached=lambda pid: pid == 42, codex_owner=lambda file: 42,
            screen=lambda: self.frame, send=self.send,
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

    def test_delayed_redraw_then_current_worktree(self):
        self.picker = PICKER
        with patch.object(tab, "screen", side_effect=lambda: IDLE if self.time > 4 else (0, [], [])):
            self.assertTrue(tab.ready_to_switch(42, MODEL, self.rollout, 7))
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "\r", "交接内容", "\r"])

    def test_direct_new_has_no_extra_enter(self):
        self.picker = None
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), 0)
        self.assertEqual(self.sent, ["/new", "\r", "交接内容", "\r"])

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

    def test_user_input_takes_priority_during_handoff(self):
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", lambda: False), tab.BUSY)
        self.assertEqual(self.sent, [])
        current = Mock(side_effect=[True, False])
        self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容", current), tab.INCOMPLETE)
        self.assertEqual(self.sent, ["/new"])

    def test_alternate_limit_message(self):
        frame = (2, ["■ 当前会话已达 100 轮上限，请新开会话继续", EMPTY], ["", MODEL])
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))

    def test_wrapped_context_limit_requires_explicit_new_session_instruction(self):
        model = "p2/gpt-6.2-sol"
        rows = ["■ p2: 当前会话上下文已接近 250K 上限，", "请直接新开一个会话继续", EMPTY]
        self.assertTrue(tab.composer_matches((2, rows, [model]), model, check_error=True))
        self.assertFalse(tab.composer_matches((2, [rows[0], EMPTY], [model]), model, check_error=True))

    def test_rotating_footer_and_cursor_below_picker(self):
        frame = (2, [ERROR, "", EMPTY], ["", "  workbuddy 森果莲 Credits 100% Extra credits 25%"])
        self.assertTrue(tab.composer_matches(frame, MODEL, check_error=True))
        self.assertTrue(tab.current_worktree_selected((0, PICKER, [])))
        self.assertFalse(tab.current_worktree_selected((0, PICKER + [EMPTY], [])))

    def test_selected_provider_limit_with_wrapped_notice(self):
        rows = ["■ alternate: 本会话累计调用已达 100 次上限,", "请新开会话继续", EMPTY]
        self.assertTrue(tab.composer_matches((2, rows, ["group/coding"]), "group/coding", check_error=True))
        self.assertFalse(tab.composer_matches((2, rows, ["12zx/example"]), "group/coding", check_error=True))
        self.assertFalse(tab.composer_matches((2, [rows[0], EMPTY], []), MODEL, check_error=True))

    def test_selection_changes_before_confirmation(self):
        changed = PICKER.copy()
        changed[2] = "  1. Use current Git worktree"
        changed[3] = "› 2. Create new Git worktree"
        self.picker = PICKER
        def redraw():
            if len(self.sent) == 2 and self.time > 0:
                return (0, changed, [])
            return self.frame
        with patch.object(tab, "screen", side_effect=redraw):
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.INCOMPLETE)
        self.assertEqual(self.sent, ["/new", "\r"])

    def test_unknown_picker_and_different_selection_are_left_alone(self):
        for index, replacement in [(0, "Choose a project"), (2, "  1. Use current Git worktree"),
                                   (3, "› 2. Create new Git worktree"), (5, "confirm deletion")]:
            self.picker = PICKER.copy()
            self.picker[index] = replacement
            self.sent.clear()
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.INCOMPLETE)
            self.assertEqual(self.sent, ["/new", "\r"])

    def test_draft_new_activity_or_other_model_cancels(self):
        for self.frame in [(5, [ERROR, "› 草稿"], []), (2, [EMPTY], []),
                           (2, [ERROR, EMPTY], ["→ other/model"]), IDLE]:
            version = 6 if self.frame == IDLE else 7
            self.assertFalse(tab.ready_to_switch(42, MODEL, self.rollout, version))
        self.assertEqual(self.sent, [])

    def test_no_repeat_enter_while_picker_still_visible(self):
        self.picker = PICKER
        with patch.object(tab, "send", side_effect=lambda pid, text: self.sent.append(text)), \
                patch.object(tab, "screen", side_effect=lambda: (6, ["› /new"], []) if len(self.sent) == 1
                             else (0, PICKER, [])):
            self.assertEqual(tab.switch(42, self.locks, MODEL, "交接内容"), tab.INCOMPLETE)
        self.assertEqual(self.sent, ["/new", "\r", "\r"])


if __name__ == "__main__":
    unittest.main()
