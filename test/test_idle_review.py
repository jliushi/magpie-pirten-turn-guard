"""Use only isolated files and in-memory Codex transports."""
import gzip
import io
import json
import os
import sqlite3
import sys
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
if sys.platform == 'win32':
    import idle_review as review
else:
    # Same offline console stub as test_same_tab on non-Windows machines.
    import ctypes
    with patch.object(ctypes, 'WinDLL', create=True):
        import idle_review as review

ROOT = "01a22222-aaaa-7000-8000-000000000001"
CHILD = ROOT[:-1] + "2"
OTHER = ROOT[:-1] + "3"
TURN = ROOT[:-1] + "4"
MODEL = "group/route"
TIME = 1798271534000


def history(tid, n=3, questions=1, pair=True, turn=TURN, at=TIME, cwd="local"):
    child = tid != ROOT
    meta = dict(id=tid, originator="codex-tui", model_provider="magpie", session_id=ROOT,
                source={"subagent": {"thread_spawn": {"parent_thread_id": ROOT}}} if child else "cli",
                thread_source="subagent" if child else "user", cwd=cwd)
    events, usage = [], []

    def add(typ, **payload):
        events.append(dict(type=typ, payload=payload,
                           timestamp=datetime.fromtimestamp(at / 1000, timezone.utc).isoformat()))

    def message(text):
        add("response_item", type="message", role="user", content=[dict(text=text)])

    add("session_meta", **meta)
    last_turn = turn
    if child and questions == 2:
        turn = TURN[:-2] + "80"
    add("event_msg", type="task_started", turn_id=turn)
    add("turn_context", turn_id=turn, model=MODEL, approval_policy="on-request",
        sandbox_policy={"type": "workspace-write", "exclude_tmpdir_env_var": True, "exclude_slash_tmp": True})
    message("<environment_context>")
    message("<subagent_notification>{}</subagent_notification>")
    for i in range(n):
        if child and questions == 2 and i == 2:
            add("event_msg", type="task_complete", turn_id=turn)
            turn = last_turn
            add("event_msg", type="task_started", turn_id=turn)
            add("turn_context", **{**events[2]["payload"], "turn_id": turn})
            message("请复查调用方")
        if i < questions and (not child or i == 0):
            message("请检查这个提交")
        if i == 0:
            add("response_item", type="function_call", call_id="a")
        if i == 1 and pair:
            add("response_item", type="function_call_output", call_id="a")
        rid = tid + turn + str(i)
        add("token_usage_record", thread_id=tid, session_id=ROOT, turn_id=turn, response_id=rid, model=MODEL)
        usage.append(dict(agent="codex", session=ROOT, req=MODEL, provider="pirten", ep="/v1/responses",
                          status=200, kind="collab_spawn" if child else "", response_id=rid, up_parts={"tools": 23}))
    add("event_msg", type="task_complete", turn_id=turn)
    return events, usage


def analyze(tid, events, usage):
    return review.summarize(events, tid, review.usage_index(usage, {"pirten"}))


def lines(records):
    return "".join(json.dumps(row) + "\n" for row in records)


class UsageReplay(unittest.TestCase):
    def test_incremental_usage_preserves_conflicts_and_limits_until_rotation(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name)
        reader = review.UsageReader()
        self.addCleanup(reader.close)
        self.cache = {'reader': reader}
        file = self.home / 'usage.jsonl'
        _, rows = history(CHILD, n=10)
        limit = dict(rows[1], status=400, upstream_status=400, err='本会话累计调用已达 140 次上限')

        def check():
            return review.child_usage(self.home, self.cache, review.usage_version(self.home))

        file.write_bytes(lines(rows[:1]).encode())
        index = check()
        with file.open('ab') as stream:
            stream.write(lines([limit, rows[2], dict(rows[2], session=OTHER)]).encode())
        self.assertIs(check(), index)
        self.assertIsNone(index[rows[2]['response_id']])
        self.assertEqual(self.cache['exhausted'], {(ROOT, 'pirten')})
        tail = lines([rows[3]]).encode()
        with file.open('ab') as stream:
            stream.write(tail[:-1])
        self.assertNotIn(rows[3]['response_id'], check())
        with file.open('ab') as stream:
            stream.write(tail[-1:] + lines([dict(rows[0], session=OTHER)]).encode())
        self.assertEqual(check(), review.usage_index(review.gateway_rows(file)))
        file.write_bytes(lines(rows).encode())
        self.assertEqual(check(), review.usage_index(rows))
        self.assertFalse(self.cache['exhausted'])
        file.write_bytes(lines(rows[:1]).encode())
        self.assertEqual(check(), review.usage_index(rows[:1]))
        archive = self.home / 'usage-archive'
        archive.mkdir()
        file.rename(archive / 'usage-1.jsonl')
        file.write_bytes(lines([dict(rows[0], session=OTHER), rows[1]]).encode())
        self.assertEqual(check(), review.usage_index([rows[0], dict(rows[0], session=OTHER), rows[1]]))
        file.unlink()
        self.assertEqual(check(), review.usage_index(rows[:1]))
        self.assertIsNone(reader.stream)
        # A gzip reader can return both records before discovering a missing trailer.
        compressed = gzip.compress(lines([rows[1], limit]).encode())
        rotated = archive / 'usage-2.jsonl.gz'
        rotated.write_bytes(compressed[:-4])
        self.assertEqual(check(), review.usage_index(rows[:1]))
        self.assertFalse(self.cache['exhausted'])
        rotated.write_bytes(compressed)
        self.assertEqual(check(), review.usage_index(rows[:2]))
        self.assertEqual(self.cache['exhausted'], {(ROOT, 'pirten')})


class IdleReview(unittest.TestCase):
    def test_incomplete_stream_cannot_supply_the_fifteenth_reply(self):
        _, usage = history(CHILD, n=15)
        row = dict(usage[-1], upstream_status=200, out=17, stop='completed', ws=True)
        self.assertEqual(len(review.usage_index(usage[:-1] + [row])), 15)
        for change in [dict(out=0), dict(usage_unknown=True), dict(stop=None), dict(stop='incomplete'),
                       dict(err_type='agent_canceled'), dict(upstream_status=None)]:
            self.assertEqual(len(review.usage_index(usage[:-1] + [dict(row, **change)])), 14)

    def setUp(self):
        for name in ("AppServer", "subprocess.Popen", "same_tab.kernel", "same_tab.rm"):
            guard = patch("idle_review." + name, side_effect=AssertionError("live transport"))
            guard.start()
            self.addCleanup(guard.stop)
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name).resolve()
        self.folder = self.home / "sessions"
        self.folder.mkdir()
        self.db = sqlite3.connect(self.home / "state_5.sqlite")
        self.addCleanup(self.db.close)
        self.db.execute("create table threads(id primary key,rollout_path,updated_at_ms,archived,"
                        "originator,model_provider,source,thread_source)")
        self.settings = TIME - 1, {"pirten"}, ""
        self.sent = []
        self.cache = {}
        self.ledger = self.home / "pirten-handoff" / "reviews"

    def add(self, tid, **kwargs):
        file = self.folder / ("rollout-test-" + tid + ".jsonl")
        events, usage = history(tid, cwd=str(self.home), **kwargs)
        if file.exists():
            events = events[1:]
        with file.open("a", encoding="utf8") as stream:
            stream.write(lines(events))
        at = kwargs.get("at", TIME)
        os.utime(file, (at / 1000, at / 1000))
        with (self.home / "usage.jsonl").open("a", encoding="utf8") as stream:
            stream.write(lines(usage))
        self.db.execute("insert or replace into threads values (?,?,?,0,'codex-tui','magpie',?,?)",
                        (tid, str(file), at, "cli" if tid == ROOT else "child", "user" if tid == ROOT else "subagent"))
        self.db.commit()
        return file

    def run_scan(self, now=TIME + review.IDLE, send=None):
        def submit(file, target, prompt, claim, current):
            self.assertTrue(claim())
            self.sent.append((target.thread, prompt))
            return "submitted"
        def commit(repo, ledger):
            return ("abc"[len(list(ledger.glob("*.commit")))]) * 40
        with patch.object(review, "next_commit", side_effect=commit):
            review.scan(self.home, self.home, self.settings, self.cache, now, send or submit, lambda: True)

    def tracked(self):
        data = (self.home / "pirten-handoff" / "subagents.json").read_text(encoding="utf8")
        self.assertNotIn("请检查这个提交", data)
        self.assertNotIn(str(self.home).replace("\\", "\\\\"), data)
        return json.loads(data)["threads"]

    def test_sibling_call_limit_blocks_only_the_same_session_and_provider(self):
        self.add(CHILD, n=3)
        self.add(OTHER, n=4)
        self.settings = TIME - 1, {"pirten", "p2"}, ""
        file = self.home / "usage.jsonl"
        rows = list(review.records(file))
        for row in rows[3:]:
            row["provider"] = "p2"
        error = dict(agent="codex", session=ROOT, provider="pirten", kind="collab_spawn", ep="/v1/responses",
                     status=400, upstream_status=400, err="pirten: 本会话累计调用已达 100 次上限，请新开会话继续。")
        exhausted = set()
        review.usage_index([dict(error, err="当前会话已达 140 次调用上限")], exhausted=exhausted)
        self.assertEqual(exhausted, {(ROOT, "pirten")})
        rows.extend([error, dict(error, provider="p2", session=OTHER), dict(error, provider="p2", upstream_status=None),
                     dict(error, provider="p2", err_type="agent_canceled"),
                     dict(error, provider="p2", err="当前会话已达 100 轮上限"),
                     dict(error, provider="p2", err="输入上下文已达 250K 上限")])
        file.write_text(lines(rows), encoding="utf8")
        self.run_scan()
        self.assertEqual([tid for tid, _ in self.sent], [OTHER])
        self.assertEqual(self.tracked()[CHILD]["review"], "session-limit")
        self.assertEqual(self.tracked()[CHILD]["byProvider"]["pirten"]["replies"], 3)

    def test_selected_and_rerouted_siblings_are_recorded_before_idle_only_selected_runs(self):
        self.add(CHILD, n=14, questions=2)
        self.add(OTHER, n=24, questions=1)
        file = self.home / "usage.jsonl"
        rows = list(review.records(file))
        for row in rows[14:]:
            row.update(provider="workbuddy-ai", ep="/v1/responses → /v1/chat/completions")
        file.write_text(lines(rows + rows), encoding="utf8")
        self.run_scan(TIME + 1)
        tracked = self.tracked()
        self.assertEqual(set(tracked), {CHILD, OTHER})
        self.assertEqual(tracked[CHILD]["review"], "waiting")
        self.assertEqual(tracked[CHILD]["byProvider"]["pirten"]["missingReplies"], 1)
        self.assertEqual(tracked[OTHER]["review"], "unselected")
        stats = tracked[OTHER]["byProvider"]["workbuddy-ai"]
        self.assertEqual((stats["questions"], stats["replies"], stats["missingQuestions"]), (1, 24, 1))
        self.assertFalse(self.sent)
        self.run_scan()
        self.assertEqual([t for t, _ in self.sent], [CHILD])
        self.assertEqual(self.tracked()[CHILD]["review"], "submitted")
        self.assertEqual(self.tracked()[OTHER]["review"], "unselected")
        self.cache.clear()
        self.run_scan()
        self.assertEqual(len(self.sent), 1)

    def test_no_selection_still_tracks_running_incomplete_and_aborted_children(self):
        first = self.add(CHILD, n=3)
        other = self.add(OTHER, n=15)
        first.write_text(lines(list(review.records(first))[:-1]), encoding="utf8")
        events = list(review.records(other))
        events[-1]["payload"]["type"] = "turn_aborted"
        other.write_text(lines(events), encoding="utf8")
        self.settings = (TIME-1, set(), "")
        self.run_scan()
        tracked = self.tracked()
        self.assertEqual((tracked[CHILD]["state"], tracked[CHILD]["localReplies"]), ("running", 3))
        self.assertEqual(tracked[OTHER]["state"], "aborted")
        self.assertFalse(self.sent)
        with first.open("ab") as f:
            f.write(b'{"type":')
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["localReplies"], 3)
        self.assertEqual(self.tracked()[CHILD]["state"], "unreadable")
        self.assertFalse(self.sent)

    def test_xingchi_selection_excluded_from_pirten_idle_reviews(self):
        opts = dict(idleReview=True, providers=["xc", "my-star", "p2"],
                    xingchiProviders=["xc", "my-star"], reviewSince=TIME-1)
        spec = str(Path(review.__file__).resolve().parent)
        plugins = dict(plugins=[dict(spec=spec, options=opts)])
        (self.home / "plugins.json").write_text(json.dumps(plugins), encoding="utf8")
        self.assertEqual(review.config(self.home, self.home)[1], {"p2"})

    def test_supplier_pause_stops_idle_child_dispatch_until_resume(self):
        self.add(CHILD)
        path = self.home / "pirten-handoff" / "stopped.json"
        path.parent.mkdir()
        path.write_text(json.dumps(dict(at=TIME)), encoding="utf8")
        opts = dict(idleReview=True, providers=["pirten"], reviewSince=TIME-1)
        spec = str(Path(review.__file__).resolve().parent)
        for resumed, count in [(0, 0), (TIME + 1, 1)]:
            opts["resumeAfterStop"] = resumed
            plugins = dict(plugins=[dict(spec=spec, options=opts)])
            (self.home / "plugins.json").write_text(json.dumps(plugins), encoding="utf8")
            self.settings = review.config(self.home, self.home)
            self.run_scan(TIME + review.CHILD_IDLE)
            self.assertEqual(len(self.sent), count)

    def test_desktop_without_cli_still_records_children_and_never_dispatches(self):
        self.add(CHILD)
        folder = self.home / "custom config" / "magpie"
        folder.mkdir(parents=True)
        (self.home / "usage.jsonl").rename(folder / "usage.jsonl")
        spec = str(Path(review.__file__).resolve().parent)
        opts = dict(idleReview=True, providers=["pirten"], reviewSince=TIME-1)
        plugins = dict(plugins=[dict(spec=spec, options=opts)])
        (folder / "plugins.json").write_text(json.dumps(plugins), encoding="utf8")
        with patch.dict(os.environ, {"CODEX_HOME": str(self.home), "XDG_CONFIG_HOME": str(folder.parent)}), \
                patch.object(Path, "home", return_value=self.home), \
                patch.object(sys, "argv", ["idle_review.py"]), \
                patch.object(review, "shared_reader", os.open), \
                patch.object(sys, "stdin", io.StringIO(str(TIME-1) + "\n")), \
                patch.object(review, "deliver", side_effect=AssertionError("unexpected send")):
            review.main()
        self.assertEqual(self.tracked()[CHILD]["byProvider"]["pirten"]["replies"], 3)
        self.assertFalse(self.ledger.exists())

    def test_late_gateway_row_and_new_provider_are_rechecked_without_rollout_changes(self):
        self.add(CHILD, n=2)
        file = self.home / "usage.jsonl"
        rows = list(review.records(file))
        rows[-1]["provider"] = "other"
        file.write_text(lines(rows[:1]), encoding="utf8")
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["review"], "unverified")
        self.assertFalse(self.sent)
        file.write_text(lines(rows), encoding="utf8")
        self.run_scan()
        child = self.tracked()[CHILD]
        self.assertEqual(child["review"], "unselected")
        self.assertEqual(child["byProvider"]["pirten"]["replies"], 1)
        self.assertEqual(child["byProvider"]["other"]["replies"], 1)
        self.assertFalse(self.sent)
        self.settings = (TIME-1, {"other"}, "")
        self.run_scan()
        self.assertEqual([t for t, _ in self.sent], [CHILD])

    def test_archived_child_and_rotated_usage_counted_without_dispatch(self):
        file = self.add(CHILD)
        folder = self.home / "archived_sessions"
        folder.mkdir()
        path = file.rename(folder / file.name)
        self.db.execute("update threads set rollout_path=?, archived=1", (str(path),))
        self.db.commit()
        archive = self.home / "usage-archive"
        archive.mkdir()
        log = self.home / "usage.jsonl"
        with gzip.open(archive / "usage-000001.jsonl.gz", "wb") as gz:
            gz.write(b"\0" + log.read_bytes())
        log.write_bytes(b"")
        self.run_scan()
        tracked = self.tracked()[CHILD]
        self.assertEqual(tracked["review"], "archived")
        self.assertEqual(tracked["byProvider"]["pirten"]["replies"], 3)
        self.assertFalse(self.sent)

    def test_missing_early_reply_must_not_cause_a_false_shortfall(self):
        self.add(CHILD, n=15, questions=2)
        log = self.home / "usage.jsonl"
        complete = log.read_bytes()
        log.write_bytes(complete.split(b"\n", 1)[1])
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["unmatchedReplies"], 1)
        self.assertFalse(self.sent)
        log.write_bytes(complete)
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["review"], "complete")
        self.assertFalse(self.sent)

    def test_late_archive_is_rechecked_and_a_broken_archive_is_isolated(self):
        self.add(CHILD, n=15, questions=2)
        log = self.home / "usage.jsonl"
        first, rest = log.read_bytes().split(b"\n", 1)
        log.write_bytes(rest)
        archive = self.home / "usage-archive"
        archive.mkdir()
        (archive / "usage-000001.jsonl.gz").write_bytes(b"broken")
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["unmatchedReplies"], 1)
        with gzip.open(archive / "usage-000002.jsonl.gz", "wb") as gz:
            gz.write(first + b"\n")
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["review"], "complete")
        self.assertFalse(self.sent)

    def test_provider_switch_is_checked_again_immediately_before_delivery(self):
        self.add(CHILD, n=14, questions=2)
        with patch.object(review, "next_commit", return_value="a"*40):
            send = Mock()
            review.scan(self.home, self.home, self.settings, self.cache, TIME + review.IDLE,
                        send, lambda: False)
        send.assert_not_called()
        self.assertFalse(list(self.ledger.iterdir()))

    def test_compressed_child_with_old_index_path_is_recorded(self):
        try:
            from compression import zstd
        except ImportError:
            self.skipTest("compressed Codex history needs Python 3.14")
        path = self.add(CHILD)
        path.with_suffix(".jsonl.zst").write_bytes(zstd.compress(path.read_bytes()))
        path.unlink()
        self.settings = (TIME-1, set(), "")
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["byProvider"]["pirten"]["replies"], 3)
        self.assertFalse(self.sent)

    def test_missing_response_id_is_not_a_verified_shortfall(self):
        path = self.add(CHILD, n=15, questions=2)
        events = list(review.records(path))
        first = next(e["payload"] for e in events if e["type"] == "token_usage_record")
        del first["response_id"]
        path.write_text(lines(events), encoding="utf8")
        os.utime(path, (TIME / 1000, TIME / 1000))
        self.run_scan()
        self.assertFalse(self.sent)
        entry = self.tracked()[CHILD]
        self.assertEqual(entry["review"], "unverified")
        self.assertEqual(entry["unmatchedReplies"], 1)

    def test_corrupt_compressed_child_does_not_block_its_sibling(self):
        path = self.add(CHILD, at=TIME+1)
        path.with_suffix(".jsonl.zst").write_bytes(b"damaged frame")
        path.unlink()
        self.add(OTHER, n=15, questions=2)
        self.run_scan()
        entries = self.tracked()
        self.assertEqual(entries[CHILD]["state"], "unreadable")
        self.assertEqual(entries[OTHER]["review"], "complete")
        self.assertFalse(self.sent)

    def test_legacy_child_without_originator_is_counted_but_cannot_run(self):
        path = self.add(CHILD)
        events = list(review.records(path))
        del events[0]["payload"]["originator"]
        path.write_text(lines(events), encoding="utf8")
        os.utime(path, (TIME / 1000, TIME / 1000))
        self.db.execute("update threads set originator=null")
        self.db.commit()
        self.run_scan()
        entry = self.tracked()[CHILD]
        self.assertEqual(entry["localReplies"], 3)
        self.assertEqual(entry["review"], "unverified")
        self.assertFalse(self.sent)

    def test_index_keeps_parent_even_without_a_history_and_cannot_authorize_sends(self):
        missing = self.add(CHILD)
        self.add(OTHER)
        missing.unlink()
        source = json.dumps({"subagent": {"thread_spawn": {"parent_thread_id": TURN}}})
        self.db.execute("update threads set source=?", (source,))
        self.db.commit()
        self.run_scan()
        entries = self.tracked()
        self.assertEqual(entries[CHILD]["parent"], TURN)
        self.assertEqual(entries[CHILD]["review"], "missing")
        self.assertEqual(entries[OTHER]["review"], "unverified")
        self.assertFalse(self.sent)

    def test_legacy_spawn_without_thread_source_keeps_its_counts_read_only(self):
        path = self.add(CHILD)
        events = list(review.records(path))
        del events[0]["payload"]["thread_source"]
        path.write_text(lines(events), encoding="utf8")
        os.utime(path, (TIME / 1000, TIME / 1000))
        self.run_scan()
        child = self.tracked()[CHILD]
        self.assertEqual((child["parent"], child["localReplies"], child["review"]), (ROOT, 3, "unverified"))
        self.assertFalse(self.sent)

    def test_only_the_original_child_is_retried_until_both_thresholds_are_met(self):
        self.add(CHILD, n=12, questions=1)
        self.run_scan(send=lambda *a: "not-writable")
        self.assertEqual(self.tracked()[CHILD]["review"], "not-writable")
        self.assertFalse(self.sent)
        self.run_scan(TIME + review.IDLE + review.CHILD_IDLE)
        at = TIME + review.IDLE + review.CHILD_IDLE + 1
        self.add(CHILD, n=2, questions=1, turn=OTHER, at=at)
        self.run_scan(at + review.CHILD_IDLE - 1)
        self.assertEqual(self.tracked()[CHILD]["byProvider"]["pirten"]["missingReplies"], 1)
        self.run_scan(at + review.CHILD_IDLE)
        at += review.CHILD_IDLE + 1
        self.add(CHILD, n=1, questions=1, turn=ROOT, at=at)
        self.run_scan(at + review.IDLE)
        self.assertEqual([t for t, _ in self.sent], [CHILD, CHILD])
        self.assertEqual(self.tracked()[CHILD]["review"], "complete")

    def test_parallel_children_and_main_do_not_share_counts(self):
        logs = [history(ROOT, 15, 2), history(CHILD, 14, 2), history(OTHER, 16, 1)]
        usage = sum((u for _, u in logs), [])
        for tid, (events, _), counts in zip((ROOT, CHILD, OTHER), logs, ((15, 2, False), (14, 2, True), (16, 1, True))):
            t = analyze(tid, events, usage + usage)
            self.assertEqual((t.replies, t.questions, t.needs_review), counts)
        self.assertTrue(analyze(CHILD, *history(CHILD, 16, 2, False)).needs_review)
        self.assertTrue(analyze(CHILD, *history(CHILD, 100, 1)).needs_review)

    def test_mismatches_and_incomplete_turns_never_dispatch(self):
        events, usage = history(CHILD)
        for field, value in [("provider", "other"), ("status", 400), ("req", "other/model"),
                             ("kind", "thread_title"), ("client_ip", "10.0.0.1"), ("session", OTHER)]:
            self.assertIsNone(analyze(CHILD, events, usage[:-1] + [{**usage[-1], field: value}]))
        for kind in ("task_started", "turn_aborted"):
            self.assertIsNone(analyze(CHILD, events + [dict(type="event_msg", payload=dict(type=kind, turn_id=TURN))], usage))
        self.assertIsNone(analyze(CHILD, events[:-1], usage))
        events[-1]["payload"]["error"] = {"message": "stopped"}
        self.assertIsNone(analyze(CHILD, events, usage))

    def test_exact_idle_boundary_global_commit_claim_restart_and_next_turn(self):
        self.add(ROOT)
        self.add(CHILD)
        self.add(OTHER, n=15, questions=2)
        self.run_scan(TIME + review.CHILD_IDLE - 1)
        self.assertFalse(self.sent)
        self.run_scan(TIME + review.CHILD_IDLE)
        self.assertEqual([tid for tid, _ in self.sent], [CHILD])
        self.run_scan(TIME + review.IDLE - 1)
        self.assertEqual(len(self.sent), 1)
        self.run_scan()
        self.assertEqual({tid for tid, _ in self.sent}, {ROOT, CHILD})
        self.assertIn(str(self.home), self.sent[0][1])
        self.assertEqual({p.split()[1][:40] for _, p in self.sent}, {"a"*40, "b"*40})
        self.cache.clear()
        self.run_scan()
        self.assertEqual(len(self.sent), 2)
        new_time = TIME + review.IDLE + 10000
        self.add(CHILD, turn=OTHER, at=new_time)
        self.run_scan(new_time + review.CHILD_IDLE - 1)
        self.assertEqual(len(self.sent), 2)
        self.run_scan(new_time + review.IDLE)
        self.assertEqual(self.sent[-1][0], CHILD)
        self.assertIn("c"*40, self.sent[-1][1])
        self.assertEqual(len(self.sent), 3)
        self.add(CHILD, turn=ROOT, n=9, at=new_time + review.IDLE + 1)
        self.run_scan(new_time + 2*review.IDLE + 1)
        self.assertEqual(len(self.sent), 3)

    def test_activation_archive_override_and_changed_during_claim(self):
        self.add(ROOT)
        self.add(CHILD)
        self.db.execute("update threads set archived=1 where id=?", (ROOT,))
        self.db.commit()
        self.settings = TIME + 1, {"pirten"}, str(self.folder)
        self.run_scan()
        self.assertFalse(self.sent)
        self.settings = TIME - 1, {"pirten"}, str(self.folder)

        def race(file, t, prompt, claim, current):
            self.assertEqual(t.thread, CHILD)
            self.assertIn(str(self.folder), prompt)
            with file.open("ab") as stream:
                stream.write(b"partial")
            self.assertFalse(claim())
            return "changed"
        self.run_scan(send=race)
        self.assertFalse(list(self.ledger.iterdir()))

    def test_queued_message_is_never_run_inside_a_review_turn(self):
        rpc = Mock()
        config = {"sandbox_mode": "workspace-write", "sandbox_workspace_write": {
            "exclude_slash_tmp": True, "exclude_tmpdir_env_var": True}}
        rpc.call.side_effect = [{}, {"config": config}, {"data": [{"id": "q"}]}]
        claim = Mock(return_value=True)
        target = analyze(CHILD, *history(CHILD))
        result = review.direct_review(rpc, target, "review", claim, False, self.folder / "review.jsonl")
        self.assertEqual(result, "queued-pending")
        claim.assert_not_called()
        self.assertNotIn("thread/resume", [call.args[0] for call in rpc.call.call_args_list])

    def test_child_direct_input_validates_identity_status_and_target(self):
        target = analyze(CHILD, *history(CHILD))
        thread = dict(id=CHILD, sessionId=ROOT, parentThreadId=ROOT, modelProvider="magpie",
                      model=MODEL, status={"type": "idle"}, canAcceptDirectInput=True)
        for shared in (False, True):
            for update in [{"id": ROOT}, {"status": {"type": "active"}}, {"canAcceptDirectInput": False},
                           {"sessionId": OTHER}, {"parentThreadId": OTHER}, {}]:
                rpc = Mock()
                config = {"sandbox_mode": "workspace-write", "sandbox_workspace_write": {
                    "exclude_slash_tmp": True, "exclude_tmpdir_env_var": True}}
                rpc.call.side_effect = [{}, {"config": config}, {"data": []}, {"thread": {**thread, **update}},
                                        {"data": [{"id": TURN, "status": "completed"}]}, {"data": []}, {"turn": {"id": OTHER}}]
                claim = Mock(return_value=True)
                result = review.direct_review(rpc, target, "review", claim, shared, self.folder / "review.jsonl")
                methods = [c.args[0] for c in rpc.call.call_args_list]
                expected = ["config/read", "thread/queue/list", "thread/read" if shared else "thread/resume"]
                self.assertEqual(methods[1:1 + len(expected)], expected)
                self.assertNotIn("model", rpc.call.call_args_list[len(expected)].args[1])
                if update:
                    self.assertNotIn("turn/start", methods)
                    claim.assert_not_called()
                else:
                    self.assertEqual(result, "submitted")
                    args = rpc.call.call_args.args[1]
                    self.assertEqual(args["threadId"], CHILD)
                    self.assertEqual(args["sandboxPolicy"], {"type": "readOnly", "networkAccess": False})
                    self.assertEqual(rpc.finish.call_args.args[:2], (CHILD, OTHER))
                    self.assertNotIn("model", args)
                    log = self.folder / "review.jsonl"
                    context = dict(turn_id=OTHER, model=MODEL, approval_policy="never", sandbox_policy={"type": "read-only"})
                    log.write_text(lines([dict(type="turn_context", payload=context)]))
                    rpc.call.side_effect = [{"data": [{"id": OTHER, "status": "completed"}]}, {"thread": thread}, {}]
                    restore = rpc.finish.call_args.args[2]
                    self.assertTrue(restore())
                    rpc.call.assert_called_with("thread/settings/update", {
                        "threadId": CHILD, "approvalPolicy": "on-request",
                        "sandboxPolicy": dict(type="workspaceWrite", writableRoots=[], networkAccess=False,
                                              excludeTmpdirEnvVar=True, excludeSlashTmp=True)})
                    rpc.call.reset_mock()
                    for change in [{"turn_id": ROOT}, {"approval_policy": "untrusted"},
                                   {"sandbox_policy": {"type": "workspace-write"}}]:
                        log.write_text(lines([dict(type="turn_context", payload={**context, **change})]))
                        self.assertFalse(restore())
                    rpc.call.assert_not_called()

    def test_only_exact_builtin_policies_are_restored_as_named_profiles(self):
        for kind, name in [("danger-full-access", ":danger-full-access"), ("workspace-write", ":workspace"),
                           ("read-only", ":read-only")]:
            original = {"sandbox_policy": {"type": kind}, "approval_policy": "on-request"}
            self.assertEqual(review.review_permissions(original, None),
                             {"approvalPolicy": "on-request", "permissions": name})

    def test_another_review_preserves_the_settings_restored_after_the_previous_one(self):
        events, usage = history(CHILD)
        context = events[2]["payload"]
        context.update(permission_profile={"type": "managed", "file_system": {"entries": []}}, cwd="local")
        original = analyze(CHILD, events, usage).permissions
        extra, replies = history(CHILD, turn=OTHER)
        extra[2]["payload"].update(approval_policy="never", sandbox_policy={"type": "read-only"})
        restored = dict(model=MODEL, cwd="local", approval_policy="on-request",
                        permission_profile=context["permission_profile"])
        last = dict(type="event_msg", payload=dict(type="thread_settings_applied", thread_id=CHILD,
                                                   thread_settings=restored))
        def next_settings():
            return analyze(CHILD, events + extra[1:] + [last], usage + replies).permissions
        self.assertEqual(next_settings(), original)
        restored["permission_profile"] = {"type": "disabled"}
        self.assertIsNone(next_settings())
        restored["active_permission_profile"] = {"id": ":danger-full-access"}
        self.assertEqual(next_settings(), {"approvalPolicy": "on-request", "permissions": ":danger-full-access"})
        restored["model"] = "other/model"
        self.assertIsNone(next_settings())

    def test_custom_workspace_review_skips_when_a_reload_would_expand_or_drop_rights(self):
        target = analyze(CHILD, *history(CHILD))
        for config in [{"sandbox_mode": "read-only"}, {"sandbox_mode": "workspace-write"},
                       {"sandbox_mode": "workspace-write", "sandbox_workspace_write": {
                           "exclude_slash_tmp": True, "exclude_tmpdir_env_var": True, "network_access": True}}]:
            rpc = Mock()
            rpc.call.side_effect = [{}, {"config": config}]
            claim = Mock()
            self.assertEqual(review.direct_review(rpc, target, "review", claim, True, self.folder / "r.jsonl"),
                             "settings-unavailable")
            claim.assert_not_called()
            self.assertEqual([call.args[0] for call in rpc.call.call_args_list], ["initialize", "config/read"])

    def test_successful_guard_replies_count_by_response_id_for_both_surfaces(self):
        for thread in (ROOT, CHILD):
            events, usage = history(thread, n=15, questions=2)
            for row in usage[-5:]:
                row['agent'] = 'pirten_guard'
            target = analyze(thread, events, usage)
            self.assertIsNotNone(target)
            self.assertEqual(target.replies, 15)
            self.assertFalse(target.needs_review)
            usage[-1]['agent'] = 'unknown-client'
            self.assertIsNone(analyze(thread, events, usage))

    def test_openai_desktop_and_child_match_only_forwarded_responses(self):
        for tid in (ROOT, CHILD):
            events, usage = history(tid)
            meta = events[0]["payload"]
            meta.update(originator="Codex Desktop", model_provider="openai")
            if tid == ROOT:
                meta["source"] = "vscode"
            for row in usage:
                row["ep"] = "/backend-api/codex/responses → /v1/responses"
            self.assertIsNone(analyze(tid, events, usage[:-1]))
            target = analyze(tid, events, usage)
            self.assertIsNotNone(target)
            self.assertEqual(target.model_provider, "openai")
            self.assertEqual(target.provider, "pirten")
            self.assertEqual(target.requires_owner, tid == ROOT)
            meta["originator"] = "codex-tui"
            self.assertIsNone(analyze(tid, events, usage))

    def test_desktop_without_owner_requires_activity_guard_and_unknown_successor_still_waits(self):
        links = self.home / "pirten-handoff" / "successors"
        links.mkdir(parents=True)
        for origin, surface in (("Codex Desktop", None), ("codex_work_desktop", None),
                                ("pirten_guard", None), ("pirten_guard", "desktop"), ("pirten_guard", "cli")):
            if surface:
                (links / (ROOT + ".json")).write_text(json.dumps(dict(surface=surface)))
            events, usage = history(ROOT, n=83, questions=1)
            events[0]["payload"].update(source="vscode", originator=origin)
            target = review.summarize(events, ROOT, review.usage_index(usage, {"pirten"}), home=self.home)
            self.assertTrue(target.needs_review)
            if surface == "cli":
                self.assertFalse(target.requires_owner)
                continue
            claim = Mock()
            unknown = origin == "pirten_guard" and not surface
            self.assertEqual(target.desktop, not unknown)
            expected = "owner-required" if unknown else "desktop-busy"
            with patch.object(review.same_tab, "codex_owner", return_value=None), \
                    patch.object(review, "desktop_available", return_value=False):
                result = review.deliver(self.home, ["fake"], self.folder, target, "review", claim, lambda: True)
                self.assertEqual(result, expected)
                review.AppServer.assert_not_called()
            rpc = Mock()
            self.assertEqual(review.direct_review(rpc, target, "review", claim, False, self.folder), expected)
            rpc.call.assert_not_called()
            with patch.object(review.same_tab, "codex_owner", return_value=42), \
                    patch.object(review, "AppServer", return_value=rpc) as start:
                rpc.call.side_effect = [{}, {"config": {"sandbox_mode": "workspace-write", "sandbox_workspace_write": {
                    "exclude_slash_tmp": True, "exclude_tmpdir_env_var": True}}}, {"data": [{"id": "queued"}]}]
                result = review.deliver(self.home, ["fake"], self.folder, target, "review", claim, lambda: True)
                self.assertEqual(result, "queued-pending")
                start.assert_called_once_with(["fake"], True)
                self.assertNotIn("thread/resume", [call.args[0] for call in rpc.call.call_args_list])
            claim.assert_not_called()

    def test_desktop_waits_for_user_then_reviews_the_original_thread_once(self):
        file = self.add(ROOT, n=83)
        events = list(review.records(file))
        events[0]["payload"].update(source="vscode", originator="Codex Desktop")
        file.write_text(lines(events), encoding="utf8")
        os.utime(file, (TIME / 1000, TIME / 1000))
        self.db.execute("update threads set source='vscode', originator='Codex Desktop' where id=?", (ROOT,))
        self.db.commit()
        thread = dict(id=ROOT, sessionId=ROOT, modelProvider="magpie", model=MODEL,
                      status={"type": "idle"}, canAcceptDirectInput=True)
        config = {"sandbox_mode": "workspace-write", "sandbox_workspace_write": {
            "exclude_slash_tmp": True, "exclude_tmpdir_env_var": True}}
        rpc = Mock(owned=False)
        rpc.call.side_effect = [{}, {"config": config}, {"data": []}, {"thread": thread},
                                {"data": [{"id": TURN, "status": "completed"}]}, {"data": []}, {"turn": {"id": OTHER}}]
        rpc.desktop_ready.return_value = True

        def send(*args):
            return review.deliver(self.home, ["fake"], *args)

        with patch.object(review.same_tab, "codex_owner", return_value=None), \
                patch.object(review, "desktop_available", return_value=False) as free, \
                patch.object(review, "AppServer", return_value=rpc) as start:
            self.run_scan(send=send)
            self.assertFalse(list(self.ledger.iterdir()))
            free.return_value = True
            self.run_scan(TIME + review.IDLE + 29999, send=send)
            start.assert_not_called()
            self.run_scan(TIME + review.IDLE + 30000, send=send)
            self.run_scan(TIME + review.IDLE + 60000, send=send)
            start.assert_called_once_with(["fake"], False)
            rpc.watch_desktop.assert_called_once_with(ROOT)
            methods = [call.args[0] for call in rpc.call.call_args_list]
            self.assertEqual(methods.count("thread/queue/list"), 2)
            self.assertEqual(methods.count("turn/start"), 1)
            self.assertEqual(rpc.call.call_args.args[1]["sandboxPolicy"], {"type": "readOnly", "networkAccess": False})
            self.assertEqual(rpc.finish.call_args.args[:2], (ROOT, OTHER))
            self.assertEqual(len(list(self.ledger.iterdir())), 2)

    def test_desktop_rechecks_owner_queue_and_activity_before_claim(self):
        target = replace(analyze(ROOT, *history(ROOT)), desktop=True, cli=False, permissions={"permissions": ":workspace"})
        thread = dict(id=ROOT, sessionId=ROOT, modelProvider="magpie", model=MODEL,
                      status={"type": "idle"}, canAcceptDirectInput=True)
        for case in ("opened", "queue", "active"):
            rpc, claim = Mock(owned=True), Mock()
            rpc.call.side_effect = [{}, {"data": []}, {"thread": thread},
                                    {"data": [{"id": TURN, "status": "completed"}]},
                                    {"data": [{"id": "user"}] if case == "queue" else []}]
            rpc.desktop_ready.return_value = case != "active"
            with patch.object(review.same_tab, "codex_owner", side_effect=[None, 42 if case == "opened" else None]), \
                    patch.object(review, "desktop_available", return_value=True), \
                    patch.object(review, "AppServer", return_value=rpc):
                status = review.deliver(self.home, ["fake"], self.folder, target, "review", claim, lambda: True)
                self.assertEqual(status, "queued-pending" if case == "queue" else "desktop-busy")
                claim.assert_not_called()
                methods = [call.args[0] for call in rpc.call.call_args_list]
                self.assertNotIn("turn/start", methods)
                if case == "opened":
                    self.assertNotIn("thread/resume", methods)
                rpc.close.assert_called_once()

    def test_background_successors_use_their_own_server_for_review(self):
        target = analyze(ROOT, *history(ROOT))
        for surface in ("shared", "desktop", "cli"):
            with self.subTest(surface=surface), patch.object(review, "surface", return_value=surface), \
                    patch.object(review.same_tab, "codex_owner", return_value=42), \
                    patch.object(review.same_tab.kernel, "AttachConsole", return_value=False) as attach, \
                    patch.object(review, "AppServer") as start, patch.object(review, "direct_review") as direct:
                review.deliver(self.home, ["fake"], self.folder, target, "review", lambda: True, lambda: True)
                start.assert_called_once_with(["fake"], True)
                self.assertEqual(direct.call_args.args[1].thread, ROOT)
                self.assertEqual(attach.called, surface == "cli")

    def test_writer_without_control_socket_waits_and_retries_later(self):
        self.add(CHILD)
        started = []

        def unreachable(codex, shared):
            started.append(shared)
            rpc = Mock(owned=True)
            rpc.call.side_effect = ValueError("codex-unavailable")
            return rpc

        def send(file, target, prompt, claim, current):
            return review.deliver(self.home, ["fake"], file, target, prompt, claim, current)

        with patch.object(review.same_tab, "codex_owner", return_value=42), \
                patch.object(review, "AppServer", side_effect=unreachable):
            for later in (0, review.CHILD_IDLE - 1, review.CHILD_IDLE):
                self.run_scan(TIME + review.IDLE + later, send=send)
                self.assertEqual(self.tracked()[CHILD]["review"], "owner-busy")
        self.assertEqual(started, [True, True])
        self.assertFalse(list(self.ledger.iterdir()))
        rpc = Mock()
        rpc.call.side_effect = OSError(22, "closed pipe")
        target, file = analyze(CHILD, *history(CHILD)), self.folder / "r.jsonl"
        self.assertEqual(review.direct_review(rpc, target, "review", Mock(), True, file), "owner-busy")
        with self.assertRaises(OSError):
            review.direct_review(rpc, target, "review", Mock(), False, file)

    def test_shortfall_near_the_call_limit_is_not_reported_complete(self):
        for model in ("gpt-6.3-astra", "Gemini-3-pro", "other-model", None):
            for replies, questions, status in ((90, 1, "due"), (91, 1, "near-limit"), (99, 1, "near-limit"),
                                               (91, 2, "complete"), (100, 1, "limit")):
                events, usage = history(ROOT, replies, questions)
                target = analyze(ROOT, events, [dict(row, model=model) for row in usage])
                self.assertEqual(review.review_status(target, {"state": "completed"}, self.settings, TIME + review.IDLE),
                                 status, (model, replies))
        self.add(CHILD, n=91)
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["review"], "submitted")
        self.assertEqual(len(self.sent), 1)

    def test_multi_agent_v2_without_a_verified_path_is_not_dispatched(self):
        path = self.add(CHILD)
        events = list(review.records(path))
        events[0]["payload"]["multi_agent_version"] = "v2"
        path.write_text(lines(events), encoding="utf8")
        os.utime(path, (TIME / 1000, TIME / 1000))
        self.run_scan()
        self.assertEqual(self.tracked()[CHILD]["review"], "unsupported")
        self.assertFalse(self.sent)

    def test_agents_md_counts_once_with_the_task_but_never_supplies_a_missing_reply_or_tool(self):
        rules = dict(type="response_item", payload=dict(type="message", role="user",
                     content=[dict(text="# AGENTS.md instructions for C:/work\n<INSTRUCTIONS>rules</INSTRUCTIONS>")]))
        for tid in (ROOT, CHILD):
            for replies, pair, needed in [(15, True, False), (14, True, True), (15, False, True)]:
                events, usage = history(tid, n=replies, pair=pair)
                events[3:3] = [rules, rules]
                target = analyze(tid, events, usage)
                self.assertEqual((target.questions, target.replies, target.needs_review), (2, replies, needed))
        events, usage = history(CHILD, n=15, questions=0)
        events[3:3] = [rules, rules]
        self.assertEqual(analyze(CHILD, events, usage).questions, 1)

    def test_agents_md_v2_counts_only_the_childs_rules_and_completed_assignment(self):
        events, usage = history(CHILD, n=15)
        meta = events[0]["payload"]
        meta["multi_agent_version"] = "v2"
        meta["source"]["subagent"]["thread_spawn"]["agent_path"] = "/root/worker"
        events[5] = dict(type="response_item", payload=dict(type="agent_message", recipient="/root/worker",
                         content=[dict(type="input_text", text="Message Type: NEW_TASK\n"), dict(type="encrypted_content")]))
        rules = dict(type="response_item", payload=dict(type="message", role="user",
                     content="# AGENTS.md instructions\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>"))
        main, _ = history(ROOT, turn=OTHER)
        main.insert(3, rules)
        events[1:1] = main
        self.assertEqual(analyze(CHILD, events, usage).questions, 1)
        events.insert(len(main) + 3, rules)
        record = {}
        target = review.summarize(events, CHILD, review.usage_index(usage), record)
        self.assertEqual((target.questions, target.needs_review, record["localQuestions"]), (2, False, 2))
        events[-1]["payload"]["error"] = {"message": "failed"}
        self.assertIsNone(review.summarize(events, CHILD, review.usage_index(usage), record))
        self.assertEqual(record["byProvider"]["pirten"]["questions"], 0)

    def test_child_counts_only_distinct_completed_turns_and_matched_successes(self):
        events, usage = history(CHILD, n=15)
        events.insert(-2, dict(type="response_item", payload=dict(type="message", role="user", content="追加")))
        target = analyze(CHILD, events, usage + usage)
        self.assertEqual((target.questions, target.replies, target.needs_review), (1, 15, True))
        usage[0]["upstream_status"] = 400
        self.assertIsNone(analyze(CHILD, events, usage))

    def test_locked_v1_child_can_relay_after_a_late_notification(self):
        file = self.add(ROOT)
        self.add(CHILD)
        notice = dict(type="response_item", metadata=dict(client_authored=False), payload=dict(
            type="message", role="user", content=[dict(text="<subagent_notification/>")],
            internal_chat_message_metadata_passthrough=dict(content_item_kinds=["multi_agent.subagent_notification"])))
        with file.open("a", encoding="utf8") as stream:
            stream.write(lines([notice]))
        os.utime(file, (TIME / 1000, TIME / 1000))

        def send(path, target, prompt, claim, current):
            if target.thread == CHILD:
                return "owner-busy"
            self.assertEqual(target.thread, ROOT)
            self.assertIn("send_input", prompt)
            self.assertIn(CHILD, prompt)
            self.assertTrue(claim())
            return "relay-queued"

        self.run_scan(TIME + review.CHILD_IDLE, send=send)
        self.assertEqual(self.tracked()[CHILD]["review"], "relay-queued")

    def test_v2_task_is_routed_once_to_the_verified_root_without_a_console(self):
        self.add(ROOT, n=15, questions=2)
        file = self.add(CHILD, n=15)
        events = list(review.records(file))
        meta = events[0]["payload"]
        meta["multi_agent_version"] = "v2"
        meta["source"]["subagent"]["thread_spawn"]["agent_path"] = "/root/worker"
        events.insert(1, history(ROOT)[0][0])
        events.insert(5, dict(type="response_item", payload=dict(type="agent_message", recipient="/root/worker",
                              content=[dict(type="input_text", text="Message Type: NEW_TASK\n"), dict(type="encrypted_content")])))
        file.write_text(lines(events), encoding="utf8")
        os.utime(file, (TIME / 1000, TIME / 1000))

        def send(file, target, prompt, claim, current):
            self.assertFalse(target.cli)
            self.assertTrue(target.relay.endswith(CHILD + "-" + TURN))
            self.assertIn("collaboration.followup_task", prompt)
            self.assertIn("/root/worker", prompt)
            self.assertTrue(claim())
            self.sent.append(target.thread)
            return "submitted"

        self.run_scan(TIME + review.CHILD_IDLE, send=send)
        self.assertEqual(self.tracked()[CHILD]["review"], "relayed")
        self.assertEqual(self.tracked()[CHILD]["byProvider"]["pirten"]["missingQuestions"], 1)
        self.cache.clear()
        self.run_scan(TIME + review.CHILD_IDLE, send=send)
        self.assertEqual(self.sent, [ROOT])

    def test_locked_child_never_types_in_its_parent(self):
        target = analyze(CHILD, *history(CHILD))
        with patch.object(review.same_tab, "codex_owner", return_value=42), \
                patch.object(review, "AppServer") as start, patch.object(review, "direct_review") as direct:
            review.deliver(self.home, ["fake"], self.folder, target, "review", lambda: True, lambda: True)
            start.assert_called_once_with(["fake"], True)
            self.assertEqual(direct.call_args.args[1].thread, CHILD)
            review.same_tab.kernel.AttachConsole.assert_not_called()

    def test_same_commit_and_same_turn_cannot_be_assigned_twice(self):
        target = analyze(CHILD, *history(CHILD))
        other = replace(target, thread=OTHER)
        def claim(t, p, take):
            return take()
        with patch.object(review, "next_commit", return_value="a"*40):
            self.assertTrue(review.assign(target, self.home, self.folder, lambda: True, claim))
            self.assertFalse(review.assign(other, self.home, self.folder, lambda: True, claim))
        self.assertEqual(len(list(self.folder.glob("*.turn"))), 1)
        self.assertEqual(len(list(self.folder.glob("*.commit"))), 1)


class DesktopWatch(unittest.TestCase):
    def server(self):
        process = Mock(stdout=[])
        with patch.object(review.subprocess, "Popen", return_value=process), patch.object(review.AppServer, "read"):
            rpc = review.AppServer(["offline"], False)
        self.addCleanup(rpc.close)
        return rpc

    def test_return_to_desktop_interrupts_exact_review_and_restores_before_release(self):
        rpc = self.server()
        restore = Mock(return_value=True)
        def interrupt(method, params, **kwargs):
            rpc.messages.put({"method": "turn/completed", "params": {"threadId": ROOT, "turn": {"id": OTHER}}})
        rpc.notify = Mock(side_effect=interrupt)
        with patch.object(review, "desktop_available", return_value=False):
            rpc.watch_desktop(ROOT)
            rpc.finish(ROOT, OTHER, restore)
            self.assertTrue(rpc.closed.wait(3))
        rpc.notify.assert_called_once_with("turn/interrupt", {"threadId": ROOT, "turnId": OTHER}, id=0)
        restore.assert_called_once()

    def test_early_completion_still_releases_the_writer(self):
        rpc = self.server()
        restore = Mock(return_value=True)
        rpc.messages.put({"method": "turn/completed", "params": {"threadId": ROOT, "turn": {"id": OTHER}}})
        rpc.messages.put({"id": 1, "result": {"turn": {"id": OTHER}}})
        turn = rpc.call("turn/start", {})["turn"]["id"]
        rpc.finish(ROOT, turn, restore)
        self.assertTrue(rpc.closed.wait(2))
        restore.assert_called_once()
