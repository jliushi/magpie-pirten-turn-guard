"""Check real parallel Codex children against persisted Magpie responses. No dispatch."""
import os
import sqlite3
import sys
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import idle_review as review

home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
file = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "magpie" / "usage.jsonl"
rows, guard = [], []
for source in [*sorted((file.parent / "usage-archive").glob("*.jsonl*")), file]:
    for row in review.gateway_rows(source):
        if row.get("status") != 200 or not row.get("response_id"):
            continue
        if row.get("kind") == "collab_spawn":
            rows.append(row)
        elif (row.get("agent") == "pirten_guard" and not row.get("kind") and
              row.get("ep") == "/v1/responses" and row.get("t", "").startswith("2026-12-30T20:56:")):
            guard.append(row)
assert rows, "missing local subagent history"
assert len(guard) >= 3, "missing Dec 30 idle review replies"
guard_index = review.usage_index(guard)
for row in guard:
    entry = guard_index.get(row["response_id"])
    assert entry and entry[:2] == (row["session"], row["provider"]), "review reply lost"
print("matched recorded guard replies:", len(guard_index))
providers = {row["provider"] for row in rows}
index = review.usage_index(rows, providers)
combined = {row["response_id"]:row["provider"] for row in rows}
sessions = {row["session"] for row in rows}
matched = defaultdict(list)
for tid, path in review.candidates(home, 0):
    events = review.records(path)
    meta = next(events)["payload"]
    if meta.get("thread_source") != "subagent" or meta.get("session_id") not in sessions:
        continue
    seen = {p["response_id"] for event in events if event["type"] == "token_usage_record"
            and (p := event["payload"]).get("thread_id") == tid and p.get("response_id") in combined}
    if not seen:
        continue
    t = review.summarize(review.records(path), tid, index)
    if t is None:
        continue
    assert t.parent and t.thread != t.session
    expected = Counter(combined[rid] for rid in seen)
    assert t.replies == expected[t.provider]
    assert review.summarize(review.records(path), tid, review.usage_index(rows, set())) is None
    matched[t.session].append(t.replies)
assert any(len(values) > 1 for values in matched.values()), "missing parallel children"
print("offline child replies by shared session:", [sorted(v) for v in matched.values()])

# Count the independent Codex inventory, including children that the original
# summary skipped. Save no live settings and never start a reviewer.
with closing(sqlite3.connect((home / "state_5.sqlite").as_uri() + "?mode=ro", uri=True)) as conn:
    expected_ids = {tid for tid, in conn.execute("""SELECT id FROM threads
        WHERE model_provider='magpie' AND thread_source='subagent'""")}
cache = {"children": {}, "settings": (1, set(), ""), "dirty": True}
with patch.object(review, "save_children") as save:
    review.track_children(home, file.parent, cache["settings"], cache, 1)
    tracker = save.call_args.args[1]["threads"]
assert expected_ids and expected_ids <= tracker.keys()
verified = defaultdict(list)
for tid, entry in tracker.items():
    if entry.get("session") not in sessions or entry.get("archived"):
        continue
    assert entry["review"] not in ("due", "submitted")
    for provider, stats in entry.get("byProvider", {}).items():
        assert stats["missingReplies"] == max(0, 15 - stats["replies"])
        assert stats["missingQuestions"] == max(0, 2 - stats["questions"])
    if entry["review"] == "unselected":
        verified[entry["session"]].append(entry["localReplies"])
assert any(len(v) > 1 for v in verified.values()), "unselected siblings were dropped"
print("recorded child IDs:", len(expected_ids), "with no providers selected")
