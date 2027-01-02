"""Local, read-only Codex history checks for the opt-in idle review scheduler."""
from __future__ import annotations

import ctypes as ct
import gzip
import hashlib
import json
import os
import queue
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from contextlib import closing, nullcontext
from dataclasses import dataclass, replace
from datetime import datetime
from functools import lru_cache
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import same_tab

IDLE = 30 * 60 * 1000
CHILD_IDLE = 30_000
MIN_QUESTIONS = 2
MIN_REPLIES = 15
DESKTOP_ORIGINS = ("Codex Desktop", "codex_work_desktop", "pirten_guard")
RESPONSES_ENDPOINTS = ("/v1/responses", "/backend-api/codex/responses")
CALL_LIMIT = re.compile(r"(?:累计调用(?:次数)?\s*(?:已达到?|达到)?|当前会话已达到?)\s*(?:100|140)\s*次(?:调用)?\s*上限")
# Reserve room for the review itself against the assistant reply limit.
REPLY_LIMIT = 100
REVIEW_HEADROOM = 10
RETRY = 10 * 60 * 1000
PER_PASS = 3  # after a long sleep many threads fall due at once
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}")
SHA = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})")
AGENTS_HEADER = re.compile(r"^# AGENTS\.md instructions(?=\s|$)")
CONTEXT = re.compile(r"^(?:Sent by Codex from task |"
                     r"<(?:environment_context|turn_aborted|subagent_notification|external_browser_tabs|codex_delegation|"
                     r"permissions instructions|collaboration_mode|system_reminder|send_user_message))")
HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


@dataclass(frozen=True)
class Target:
    thread: str
    session: str
    parent: str
    turn: str
    model: str
    provider: str
    reply_limit: int
    replies: int
    questions: int
    tools: bool
    pair: bool
    finished: int
    cwd: str
    cli: bool
    permissions: dict | None = None
    # Codex never accepts direct input for a multi-agent v2 sub-agent.
    direct: bool = True
    requires_owner: bool = False
    desktop: bool = False
    agent_path: str | None = None
    relay: str | None = None
    model_provider: str = "magpie"

    @property
    def short_child(self):
        return bool(self.parent) and (self.replies < MIN_REPLIES or self.questions < MIN_QUESTIONS)

    @property
    def shortfall(self):
        return self.replies < MIN_REPLIES or self.questions < MIN_QUESTIONS or not self.tools or not self.pair

    @property
    def needs_review(self):
        return self.short_child or (self.replies <= self.reply_limit - REVIEW_HEADROOM and self.shortfall)


def records(file):
    def parse(stream):
        for line in stream:
            if not line.endswith(b"\n"):
                raise ValueError("incomplete-record")
            if line.strip():
                yield json.loads(line)

    if file.suffix == ".zst":
        from compression import zstd
        try:
            with zstd.open(file, "rb") as stream:
                yield from parse(stream)
        except zstd.ZstdError as exc:
            raise ValueError("bad-compressed-record") from exc
    else:
        with file.open("rb") as stream:
            yield from parse(stream)


def usage_index(rows, providers=None, exhausted=None):
    """A gateway session can serve several parallel threads. Only join by response ID."""
    index = {}
    for row in rows:
        if (row.get("agent") not in ("codex", "pirten_guard") or not row.get("provider")
                or (providers is not None and row.get("provider") not in providers)
                or row.get("kind") not in (None, "", "collab_spawn")
                or (row.get("ep") or "").split(" → ", 1)[0] not in RESPONSES_ENDPOINTS
                or row.get("client_ip") not in (None, "", "127.0.0.1", "::1", "::ffff:127.0.0.1")
                or (row.get("native_session") and row.get("native_session") != row.get("session"))):
            continue
        if (exhausted is not None and row.get("status") == 400 and row.get("upstream_status") == 400
                and row.get("err_type") != "agent_canceled" and UUID.fullmatch(row.get("session") or "")
                and CALL_LIMIT.search(str(row.get("err") or ""))):
            exhausted.add((row["session"], row["provider"]))
        response = row.get("response_id")
        if (not response or row.get("status") != 200 or row.get("upstream_status") not in (None, 200)
                or row.get("usage_unknown") or row.get("err_type") == "agent_canceled"):
            continue
        output = row.get("out")
        if output is not None and (not isinstance(output, (int, float)) or output <= 0):
            continue
        if (row["provider"] == "pirten" and (row.get("ws") or output is not None or row.get("stop") is not None)
                and (row.get("stop") != "completed" or row.get("upstream_status") != 200 or not output)):
            continue
        model = row.get("req") or row["provider"] + "/" + row.get("model", "")
        item = (row.get("session"), row["provider"], model, bool((row.get("up_parts") or {}).get("tools")), REPLY_LIMIT)
        index[response] = item if index.get(response, item) == item else None
    return index


def user_input(content):
    if isinstance(content, str):
        content = [{"text": content}]
    rules = task = False
    for part in content:
        text = (part.get("text") or "").strip()
        if AGENTS_HEADER.match(text):
            rules = True
        elif text and not CONTEXT.match(text) and not text.startswith("【Pirten 子代理补审】"):
            task = True
    return rules, task


def summarize(events, thread, index, observation=None, home=None):
    """Keep counters, never the text of messages, commands or tool output."""
    meta = turn = started = complete = latest = applied = None
    agent_path = question_provider = parent = None
    pending_rules, rules_provider = False, None
    counted_rules = set()
    delegated = False
    answered = set()
    workspace = restored = None
    calls, counts, seen = {}, {}, set()
    pending, returned = set(), set()
    asked = False
    state = "waiting"
    local_questions = missing_ids = 0
    trusted = True
    for event in events:
        typ, p = event["type"], event["payload"]
        kind = p.get("type")
        if typ == "session_meta":
            if parent and not seen and p.get("id") != thread and UUID.fullmatch(p.get("id") or ""):
                continue  # An ancestor header copied into the child's fork.
            if meta or p.get("id") != thread or p.get("model_provider") not in ("magpie", "openai"):
                return
            src = p.get("source")
            # Some old child histories lack a client name. Their counts are
            # useful, but a partial identity must never authorize a review.
            # "pirten_guard" marks a continuation thread this plugin prepared.
            origin = p.get("originator")
            if p["model_provider"] == "openai" and origin not in DESKTOP_ORIGINS:
                return
            trusted &= origin == "codex-tui" or origin in DESKTOP_ORIGINS
            if not trusted and observation is None:
                return
            # A continuation opened in the terminal is delivered like any CLI thread;
            # deliver() still requires that the console process owns it.
            cli = p["model_provider"] == "magpie" and origin in ("codex-tui", "pirten_guard")
            if src == ("cli" if origin == "codex-tui" else "vscode") and p.get("thread_source") in (None, "user"):
                parent = None
            elif isinstance(src, dict) and p.get("thread_source") in ("subagent", None):
                trusted &= p.get("thread_source") == "subagent"
                parent = src.get("subagent", {}).get("thread_spawn", {}).get("parent_thread_id")
                if p.get("multi_agent_version") == "v2":
                    agent_path = src["subagent"]["thread_spawn"].get("agent_path")
                if (not UUID.fullmatch(parent or "") or parent == thread
                        or p.get("parent_thread_id", parent) != parent
                        or (observation is not None and observation.get("parent", parent) != parent)):
                    return
            else:
                return
            session = p.get("session_id") or thread
            if not UUID.fullmatch(session) or (not parent and session != thread):
                return
            meta = p
            if observation is not None:
                if not parent:
                    return
                observation.update(parent=parent, session=session)
        elif typ == "event_msg" and kind == "task_started":
            if state != "waiting":
                pending_rules = False
            rules_provider = None
            state = "running"
            started = p["turn_id"]
            turn = complete = latest = restored = None
            calls.clear()
            pending.clear()
            returned.clear()
            asked = False
            question_provider = None
        elif typ == "turn_context":
            turn = p
            complete = restored = None
            if (turn.get("sandbox_policy") or {}).get("type") == "workspace-write":
                workspace = turn
        elif typ == "event_msg" and kind == "thread_settings_applied" and p.get("thread_id") == thread:
            applied = p.get("thread_settings")
            if complete:
                restored = applied
        elif typ == "event_msg" and kind == "turn_aborted":
            state = "aborted"
            started = complete = None
        elif typ == "event_msg" and kind == "task_complete":
            if p.get("error") or p.get("turn_id") != started:
                state = "error"
                complete = None
            else:
                state = "completed"
                if rules_provider and UUID.fullmatch(started or "") and rules_provider not in counted_rules:
                    counted_rules.add(rules_provider)
                    local_questions += 1
                    counts[rules_provider][1] += 1
                if parent and question_provider and UUID.fullmatch(started or "") and started not in answered:
                    answered.add(started)
                    local_questions += 1
                    counts[question_provider][1] += 1
                complete = event["timestamp"]
        elif typ == "response_item":
            # A late completion notification is not a new turn on the idle parent.
            if (complete and (event.get("metadata") or {}).get("client_authored") is False
                    and kind == "message" and p.get("role") == "user"
                    and (p.get("internal_chat_message_metadata_passthrough") or {}).get("content_item_kinds")
                    == ["multi_agent.subagent_notification"]):
                continue
            complete = None
            if kind == "message" and p.get("role") == "user":
                rules, task = user_input(p.get("content", []))
                pending_rules |= rules
                if not agent_path:
                    asked |= task
            elif agent_path and kind == "agent_message" and p.get("recipient") == agent_path:
                if any(part.get("type") == "input_text" and (part.get("text") or "").splitlines()[:1] == ["Message Type: NEW_TASK"]
                       for part in p.get("content", [])):
                    asked = delegated = True
            elif p.get("call_id") and kind in ("function_call", "custom_tool_call"):
                pending.add(p["call_id"])
            elif p.get("call_id") and kind in ("function_call_output", "custom_tool_call_output"):
                returned.add(p["call_id"])
        elif typ == "token_usage_record":
            if agent_path and not delegated:
                continue
            complete = latest = None
            rid = p.get("response_id")
            row = index.get(rid)
            own = (meta and started and p.get("thread_id") == thread
                   and p.get("session_id") in (session, thread) and p.get("turn_id") == started)
            if own and not rid:
                missing_ids += 1
            fresh = own and rid and rid not in seen
            if fresh:
                seen.add(rid)
                local_questions += int(asked and not parent)
            if own and rid and row and row[0] in (session, thread) and row[2] == p.get("model"):
                latest = row
                provider = row[1]
                if fresh:
                    stats = counts.setdefault(provider, [0, 0, False, False])
                    stats[0] += 1
                    if pending_rules:
                        rules_provider = rules_provider or provider
                    if parent and asked:
                        question_provider = question_provider or provider
                    stats[1] += int(asked and not parent)
                    stats[2] |= row[3]
                    stats[3] |= any(calls.get(cid) == provider for cid in returned)
                    calls.update(dict.fromkeys(pending, provider))
            pending.clear()
            returned.clear()
            pending_rules = False
            asked = False
    if observation is not None and meta:
        observation.update(state=state if trusted else "unverified",
                           localQuestions=local_questions, localReplies=len(seen),
                           provider=latest[1] if latest else None,
                           byProvider={key: progress(*values) for key, values in counts.items()})
        if missing_ids:
            observation["missingResponseIds"] = missing_ids
    if (not meta or not trusted or not turn or not latest or not complete or not UUID.fullmatch(started or "")
            or turn.get("turn_id") != started or latest[2] != turn.get("model")
            or not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)+", latest[2])):
        return
    if parent and (missing_ids or len(seen) != sum(v[0] for v in counts.values())):
        return
    finished = int(datetime.fromisoformat(complete.replace("Z", "+00:00")).timestamp() * 1000)
    cwd = turn.get("cwd") or meta["cwd"]
    permissions = review_permissions(turn, applied)
    # Following an automatic review, the last turn is intentionally read-only.
    # Its later settings record is what a subsequent review must restore.
    if restored and not permissions and restored.get("model") == turn.get("model") and restored.get("cwd") == cwd:
        profile = (restored.get("active_permission_profile") or {}).get("id")
        if profile and restored.get("approval_policy"):
            permissions = dict(permissions=profile, approvalPolicy=restored["approval_policy"])
        elif workspace and workspace.get("cwd") == cwd and workspace.get("permission_profile"):
            permissions = review_permissions(workspace, restored)
    # A desktop handoff has the same originator as a CLI handoff. A missing
    # window record must never authorize taking a standalone writer.
    successor = not parent and origin == "pirten_guard"
    window = surface(home, thread) if successor and home else None
    desktop = not parent and (origin in ("Codex Desktop", "codex_work_desktop") or window == "desktop")
    requires_owner = (successor and window not in ("cli", "shared", "desktop")) or (desktop and meta["model_provider"] == "openai")
    return Target(thread, session, parent, started, latest[2], latest[1], latest[4], *counts[latest[1]], finished,
                  cwd, cli, permissions, direct=not (parent and meta.get("multi_agent_version") == "v2"),
                  requires_owner=requires_owner, desktop=desktop, agent_path=agent_path, model_provider=meta["model_provider"])


def workspace_policy(sandbox):
    return dict(type="workspaceWrite", networkAccess=sandbox.get("network_access", False),
                writableRoots=sandbox.get("writable_roots", []),
                excludeSlashTmp=sandbox.get("exclude_slash_tmp", False),
                excludeTmpdirEnvVar=sandbox.get("exclude_tmpdir_env_var", False))


def review_permissions(turn, applied):
    # Only the two settings overridden for a read-only review may be restored.
    approval = turn.get("approval_policy")
    sandbox = turn.get("sandbox_policy") or {}
    if not approval or not sandbox:
        return None
    result = {"approvalPolicy": approval}
    if applied:
        if (applied.get("approval_policy") != approval or applied.get("model") != turn.get("model")
                or applied.get("permission_profile") != turn.get("permission_profile")):
            return None
        profile = (applied.get("active_permission_profile") or {}).get("id")
        if profile and not profile.startswith(":"):
            return dict(result, permissions=profile)
    # Codex can acknowledge an anonymous policy and replace it with local
    # defaults at the next cold resume. Use built-ins only for exact matches.
    kind = sandbox.get("type")
    if kind == "danger-full-access":
        return dict(result, permissions=":danger-full-access")
    if kind == "read-only" and not sandbox.get("network_access"):
        return dict(result, permissions=":read-only")
    if kind == "workspace-write":
        policy = workspace_policy(sandbox)
        if policy == workspace_policy({}):
            return dict(result, permissions=":workspace")
        return dict(result, sandboxPolicy=policy)


def can_restore(rpc, target):
    if "permissions" in target.permissions:
        return True
    config = rpc.call("config/read", {"cwd": target.cwd, "includeLayers": False})["config"]
    return (config.get("sandbox_mode") == "workspace-write"
            and workspace_policy(config.get("sandbox_workspace_write") or {}) == target.permissions["sandboxPolicy"])


def progress(replies, questions, tools, pair):
    return dict(questions=questions, replies=replies,
                missingQuestions=max(0, MIN_QUESTIONS - questions),
                missingReplies=max(0, MIN_REPLIES - replies), tools=tools, pair=pair)


def version(file):
    info = file.stat()
    return info.st_size, info.st_mtime_ns


def rollout_path(home, tid, name, archived=False):
    if not UUID.fullmatch(tid) or not name:
        return
    file = Path(name).resolve()
    # SQLite can contain extended Windows paths alongside ordinary ones.
    if os.name == "nt" and re.match(r"^\\\\\?\\[a-zA-Z]:\\", str(file)):
        file = Path(str(file)[4:])
    root = (home / ("archived_sessions" if archived else "sessions")).resolve()
    if root not in file.parents or not file.name.endswith(("-" + tid + ".jsonl", "-" + tid + ".jsonl.zst")):
        return
    if not file.is_file() and file.suffix == ".jsonl":
        file = file.with_suffix(".jsonl.zst").resolve()
    if root in file.parents and file.is_file():
        return file


def candidates(home, since):
    # Only use the Codex index to locate live, unarchived threads. Recheck
    # identity, completion, provider and timestamps against the actual files.
    db = home / "state_5.sqlite"
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)) as conn:
        rows = conn.execute("""SELECT id, rollout_path FROM threads
            WHERE archived=0 AND updated_at_ms>=? AND model_provider IN ('magpie','openai')
            AND (originator IN (?,?,?) OR (model_provider='magpie' AND originator='codex-tui'))
            AND (source IN ('cli','vscode') OR thread_source='subagent')
            ORDER BY updated_at_ms""", (since, *DESKTOP_ORIGINS)).fetchall()
    for tid, name in rows:
        file = rollout_path(home, tid, name)
        if file:
            yield tid, file


def child_rows(home):
    db = home / "state_5.sqlite"
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)) as conn:
        return conn.execute("""SELECT id, rollout_path, archived, updated_at_ms, source FROM threads
            WHERE (model_provider='magpie' OR (model_provider='openai' AND originator IN (?,?,?)))
            AND (thread_source='subagent' OR source LIKE '%"thread_spawn"%')
            ORDER BY updated_at_ms DESC""", DESKTOP_ORIGINS).fetchall()


def indexed_parent(tid, source):
    # Old and archived histories can omit the spawn metadata. The index
    # retains the relationship but cannot establish a writable target.
    try:
        parent = json.loads(source)["subagent"]["thread_spawn"]["parent_thread_id"]
        if parent != tid and UUID.fullmatch(parent):
            return parent
    except (KeyError, TypeError, ValueError):
        return None


def gateway_rows(file):
    with (gzip.open if file.suffix == ".gz" else open)(file, "rb") as stream:
        yield from gateway_records(stream)


def gateway_records(lines):
    # A partial write at EOF or an old damaged line must not hide other agents.
    for line in lines:
        if b'response_id' not in line and b'400' not in line:
            continue
        try:
            row = json.loads(line.lstrip(b"\0"))
        except (UnicodeError, ValueError):
            continue
        if isinstance(row, dict):
            yield row


def shared_reader(file, flags):
    if sys.platform != 'win32':
        return os.open(file, flags)
    import msvcrt
    # Keep rotation possible while the scheduler is idle. Python open() on
    # Windows normally shares reads and writes but denies rename/delete.
    read, share_read_write_delete, open_existing = 0x80000000, 7, 3
    handle = same_tab.checked('usage', same_tab.kernel.CreateFileW, file, read, share_read_write_delete,
                              None, open_existing, 0, None)
    try:
        return msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except OSError:
        same_tab.kernel.CloseHandle(ct.c_void_p(handle))
        raise


class UsageReader:
    stream = None

    def close(self):
        if self.stream:
            self.stream.close()
            self.stream = None

    def open(self, file, identity):
        if not self.stream or self.identity != identity:
            self.close()
            self.stream = open(file, 'rb', opener=shared_reader)
            self.identity = identity
        # Discard any buffered bytes from a previous snapshot before seeking.
        self.stream.seek(0, os.SEEK_END)
        return self.stream


def complete_lines(stream, start, end):
    stream.seek(start)
    while start < end:
        line = stream.readline(end - start)
        if not line:
            raise OSError("usage truncated during indexing")
        if not line.endswith(b"\n"):
            stream.seek(start)
            break
        start += len(line)
        yield line


def usage_file_version(file):
    info = file.stat()
    return info.st_size, info.st_mtime_ns, info.st_dev, info.st_ino


def usage_version(folder):
    file = folder / "usage.jsonl"
    archives = sorted((folder / "usage-archive").glob("*.jsonl*"))
    return (usage_file_version(file) if file.exists() else None,
            tuple((p, usage_file_version(p)) for p in archives if p.is_file()))


def usage_boundary(stream, offset):
    length = min(offset, 256)
    stream.seek(offset - length)
    tail = stream.read(length)
    if len(tail) != length:
        raise OSError("usage truncated during indexing")
    return hashlib.sha256(tail).digest()


def merge_usage(index, updates):
    for rid, row in updates.items():
        index[rid] = row if index.get(rid, row) == row else None


def child_usage(folder, cache, stamp):
    if stamp == cache.get("usageStamp"):
        return cache["index"]
    current_stamp, archives = stamp
    if archives != cache.get("archives"):
        past, past_exhausted = {}, set()
        for file, _ in archives:
            # A gzip checksum failure invalidates even the rows already read.
            limits = set()
            try:
                part = usage_index(gateway_rows(file), exhausted=limits)
            except (OSError, EOFError, zlib.error):
                continue
            if past:
                merge_usage(past, part)
            else:
                past = part
            past_exhausted.update(limits)
        cache["past_exhausted"] = past_exhausted
        cache["past"] = past
        cache["archives"] = archives
    file = folder / "usage.jsonl"
    prior, prior_archives = cache.get("usageStamp", (None, None))
    reader = cache.get("reader")
    append = False
    limits = set()
    added, boundary, offset = {}, None, 0
    if current_stamp:
        with nullcontext(reader.open(file, current_stamp[2:])) if reader else file.open('rb') as stream:
            append = (prior and archives == prior_archives and current_stamp[2:] == prior[2:]
                      and current_stamp[0] > prior[0] and usage_boundary(stream, cache['offset']) == cache['boundary'])
            lines = complete_lines(stream, cache['offset'] if append else 0, current_stamp[0])
            added = usage_index(gateway_records(lines), exhausted=limits)
            offset = stream.tell()
            boundary = usage_boundary(stream, offset)
        # Later appends belong to the next tick. A rotation invalidates this one.
        after = usage_file_version(file)
        if after[2:] != current_stamp[2:] or (after[0] <= current_stamp[0] and after != current_stamp):
            if reader:
                reader.close()
            raise OSError("usage changed during indexing")
    elif reader:
        reader.close()
    current = cache["index"] if append else cache["past"].copy()
    exhausted = cache["exhausted"] if append else cache["past_exhausted"].copy()
    merge_usage(current, added)
    exhausted.update(limits)
    cache.update(usageStamp=stamp, index=current, exhausted=exhausted, boundary=boundary, offset=offset)
    return current


def review_status(target, record, settings, now):
    since, providers, _ = settings
    if record.get("archived"):
        return "archived"
    if not target or record.get("unmatchedReplies"):
        return "unverified" if record["state"] == "completed" else record["state"]
    if target.finished < since:
        return "before-enabled"
    if target.provider not in providers:
        return "unselected"
    if target.parent and not target.shortfall:
        return "complete"
    if not target.short_child and target.replies >= target.reply_limit:
        return "limit"
    if not target.needs_review:
        return "near-limit" if target.shortfall else "complete"
    if not target.direct and not re.fullmatch(r"/root(?:/[\w.-]+)+", target.agent_path or ""):
        return "unsupported"
    return "waiting" if now - target.finished < (CHILD_IDLE if target.parent else IDLE) else "due"


def save_children(file, data):
    file.parent.mkdir(parents=True, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False, dir=file.parent) as out:
            tmp = Path(out.name)
            json.dump(data, out, ensure_ascii=False, indent=2)
        os.replace(tmp, file)
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)


def write_tracking(home, settings, cache, now):
    since, providers, _ = settings
    cache["dirty"] = True
    save_children(home / "pirten-handoff" / "subagents.json",
                  dict(version=1, updatedAt=now, reviewSince=since,
                       selectedProviders=sorted(providers), threads=cache["children"]))
    cache["dirty"] = False


def track_children(home, folder, settings, cache, now):
    """Observe every child, including busy and unselected threads. Never dispatch from saved data."""
    since, _, _ = settings
    if settings != cache.get("settings"):
        reader = cache.get("reader")
        cache.clear()
        cache.update(settings=settings, dirty=True, reader=reader)
    file = home / "pirten-handoff" / "subagents.json"
    if "children" not in cache:
        try:
            saved = json.loads(file.read_text(encoding="utf-8"))
            prior = saved["threads"] if saved.get("version") == 1 else {}
            cache["children"] = {k: v for k, v in prior.items() if UUID.fullmatch(k) and isinstance(v, dict)}
        except (OSError, ValueError, KeyError, AttributeError):
            cache["children"] = {}
    children = cache["children"]
    usage_stamp = usage_version(folder)
    index = None
    dirty = cache["dirty"]
    for tid, name, archived, updated, source in child_rows(home):
        if not UUID.fullmatch(tid):
            continue
        old = children.get(tid, {})
        parent = indexed_parent(tid, source)
        # Historical entries cannot be dispatched. Don't decompress them on every tick.
        if ((archived or (updated or 0) < since) and old.get("updatedAt") == updated
                and (not parent or old.get("parent") == parent)
                and old.get("archived") == bool(archived) and old.get("state") not in ("unreadable", "missing")):
            if not archived and old.get("finished") and old.get("review") != "before-enabled":
                old["review"] = "before-enabled"
                dirty = True
            continue
        item = dict(archived=bool(archived), updatedAt=updated, state="missing")
        if parent:
            item["parent"] = parent
        try:
            path = rollout_path(home, tid, name, archived)
            if path:
                stamp = version(path)
                prior = cache.get(("child", tid))
                if (prior and prior[0] == stamp and prior[1] == archived and prior[2] == updated
                        and (not parent or old.get("parent") == parent)
                        and (not prior[3] or prior[4] == usage_stamp)):
                    if old.get("review") == "waiting" and now - old["finished"] >= CHILD_IDLE:
                        old["review"] = "due"
                        dirty = True
                    continue
                if index is None:
                    index = child_usage(folder, cache, usage_stamp)
                item["state"] = "unverified"
                t = summarize(records(path), tid, index, item)
                if version(path) != stamp:
                    raise ValueError("changed")
                if t:
                    item.update(turn=t.turn, finished=t.finished)
                unmatched = item.get("missingResponseIds", 0) + item.get("localReplies", 0) - sum(
                    v["replies"] for v in item.get("byProvider", {}).values())
                if unmatched:
                    item["unmatchedReplies"] = unmatched
                item["review"] = review_status(t, item, settings, now)
                cache["child", tid] = (stamp, archived, updated, unmatched, usage_stamp if unmatched else None)
        except (OSError, ImportError, ValueError, KeyError, TypeError, AttributeError, EOFError):
            item["state"] = "unreadable"
        if item["state"] in ("missing", "unreadable"):
            item = {**old, **item, "review": item["state"]}
            cache.pop(("child", tid), None)
        if item != old:
            children[tid] = item
            dirty = True
    if dirty:
        write_tracking(home, settings, cache, now)
    return index


def next_commit(repo, ledger):
    used = {file.stem for file in ledger.glob("*.commit")}
    result = subprocess.run(["git", "--no-optional-locks", "-C", str(repo), "rev-list",
                             "--date-order", "--max-count=" + str(len(used) + 1), "HEAD"],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0"},
                            timeout=10, check=True, creationflags=HIDDEN)
    return next((sha for sha in result.stdout.decode("ascii").splitlines()
                 if SHA.fullmatch(sha) and sha not in used), None)


def review_prompt(repo, sha):
    return (f"review {sha}，仓库「{repo}」。只读本地 Git 提交及相关源码，遵守该仓库 AGENTS.md。"
            "只报告真实可触发的问题，给出文件、行号、触发条件和影响。没有发现就直说。"
            "不改文件，不联网，不探测，不提交或推送，不部署，不派子代理。")


def assign(target, repo, ledger, current, deliver):
    # Two independent, persistent claims: one review per completed turn and
    # one assignment of each commit, even across different worktrees/hosts.
    receipt = ledger / (target.thread + "-" + target.turn + ".turn")
    if receipt.exists():
        return "already-sent"
    sha = next_commit(repo, ledger)
    if not sha:
        return "no-commit"
    mark = ledger / (sha + ".commit")
    claimed = False

    def claim(ready=lambda: True):
        nonlocal claimed
        if claimed or not current():
            return False
        try:
            with receipt.open("x", encoding="ascii") as out:
                out.write(sha)
        except FileExistsError:
            return False
        try:
            with mark.open("x", encoding="ascii") as out:
                out.write(receipt.stem)
        except FileExistsError:
            receipt.unlink()
            return False
        try:
            # Do not automatically resend after an ambiguous write or a crash.
            claimed = current() and ready()
            return claimed
        finally:
            if not claimed:
                mark.unlink()
                receipt.unlink()

    return deliver(target, review_prompt(repo, sha), claim)


def restore_after_review(rpc, target, turn, file):
    # A user can take over the shared thread during an automatic review. Do
    # not replace their settings, including when the review was interrupted.
    stamp = version(file)
    context = applied = None
    for event in records(file):
        payload = event["payload"]
        if event["type"] == "turn_context":
            context, applied = payload, None
        if event["type"] == "event_msg" and payload.get("type") == "thread_settings_applied":
            applied = payload["thread_settings"]
    if (not context or context.get("turn_id") != turn or context.get("approval_policy") != "never"
            or context.get("sandbox_policy", {}).get("type") != "read-only"
            or context["sandbox_policy"].get("network_access") or context.get("model") != target.model):
        return False
    if applied and (applied.get("approval_policy") != "never" or applied.get("model") != target.model
                    or applied.get("permission_profile") != context.get("permission_profile")):
        return False
    tid = target.thread
    turns = rpc.call("thread/turns/list", {"threadId": tid, "limit": 1, "sortDirection": "desc"})["data"]
    if not turns or turns[0]["id"] != turn or turns[0]["status"] == "inProgress":
        return False
    thread = rpc.call("thread/read", {"threadId": tid})["thread"]
    if (thread.get("id") != tid or thread.get("status", {}).get("type") != "idle"
            or thread.get("model") != target.model or thread.get("modelProvider") != target.model_provider
            or thread.get("sessionId") != target.session or thread.get("parentThreadId") != target.parent
            or version(file) != stamp):
        return False
    rpc.call("thread/settings/update", {"threadId": tid, **target.permissions})
    return True


@lru_cache(maxsize=1)
def windows_api():
    ui, os_api = ct.WinDLL("user32"), ct.WinDLL("kernel32")
    ui.GetForegroundWindow.restype = ct.c_void_p
    ui.GetWindowThreadProcessId.argtypes = [ct.c_void_p, ct.POINTER(ct.c_uint32)]
    os_api.OpenProcess.restype = ct.c_void_p
    os_api.QueryFullProcessImageNameW.argtypes = [ct.c_void_p, ct.c_uint32, ct.c_wchar_p, ct.POINTER(ct.c_uint32)]
    os_api.CloseHandle.argtypes = [ct.c_void_p]
    return ui, os_api


def desktop_available():
    """Same as the native worker: input age and foreground app only."""
    if sys.platform != "win32":
        return False
    try:
        ui, os_api = windows_api()
        last = (ct.c_uint32 * 2)(8, 0)
        if not ui.GetLastInputInfo(ct.byref(last)):
            return False
        if (os_api.GetTickCount() - last[1]) % (1 << 32) >= 60000:
            return True
        hwnd, pid = ui.GetForegroundWindow(), ct.c_uint32()
        if not hwnd or not ui.GetWindowThreadProcessId(hwnd, ct.byref(pid)):
            return False
        process = os_api.OpenProcess(0x1000, False, pid.value)
        if not process:
            return False
        try:
            name, size = ct.create_unicode_buffer(1024), ct.c_uint32(1024)
            return bool(os_api.QueryFullProcessImageNameW(process, 0, name, ct.byref(size))
                        and Path(name.value).name.lower() not in ("codex.exe", "chatgpt.exe"))
        finally:
            os_api.CloseHandle(process)
    except (OSError, AttributeError, ct.ArgumentError):
        return False


def writer_held(lock):
    # Restart Manager can return no PID even when a writer owns this file.
    try:
        with lock.open("rb") as stream:
            stream.read(1)
        return False
    except FileNotFoundError:
        return False
    except OSError:
        return True


def queued(rpc, tid):
    page = rpc.call("thread/queue/list", {"threadId": tid})
    return page.get("data") != [] or bool(page.get("nextCursor"))


def direct_review(rpc, target, prompt, claim, shared=False, file=None, before_resume=None):
    """Never steer a running turn or fall back to the parent or a new thread."""
    if target.requires_owner and not shared:
        return "owner-required"
    background = target.desktop and not shared
    if background and not before_resume:
        return "desktop-busy"
    if not target.permissions or not file:
        return "settings-unavailable"
    tid = target.thread
    try:
        rpc.call("initialize", {"clientInfo": {"name": "pirten_guard", "version": "1"},
                                "capabilities": {"experimentalApi": True, "requestAttestation": False}})
        rpc.notify("initialized", {})
    except (OSError, ValueError, queue.Empty):
        if not shared:
            raise
        # The writer has no control socket (--no-daemon, Desktop): os error 10050.
        return "owner-busy"
    if not can_restore(rpc, target):
        return "settings-unavailable"
    if queued(rpc, tid):
        return "queued-pending"
    if background:
        if not before_resume() or not desktop_available():
            return "desktop-busy"
        rpc.watch_desktop(tid)
    if shared:
        thread = rpc.call("thread/read", {"threadId": tid})["thread"]
        if ((target.parent or target.relay) and thread.get("id") == tid
                and thread.get("status", {}).get("type") == "notLoaded"):
            return "owner-busy"
    else:
        result = rpc.call("thread/resume", {"threadId": tid, "excludeTurns": True})
        thread = result["thread"]
    if (thread.get("id") != tid or thread.get("sessionId") != target.session
            or thread.get("parentThreadId") != target.parent or thread.get("modelProvider") != target.model_provider
            or thread.get("model") != target.model or thread.get("status", {}).get("type") != "idle"
            or thread.get("canAcceptDirectInput") is not True):
        return "not-writable"
    turns = rpc.call("thread/turns/list", {"threadId": tid, "limit": 1, "sortDirection": "desc"})["data"]
    if (not turns or turns[0]["id"] != target.turn or turns[0]["status"] != "completed"
            or turns[0].get("error")):
        return "changed"
    if (target.desktop or target.parent or target.relay) and queued(rpc, tid):
        return "queued-pending"
    if background:
        if not rpc.desktop_ready() or not claim(rpc.desktop_ready):
            return "desktop-busy"
    elif not claim():
        return "changed"
    result = rpc.call("turn/start", {
        "threadId": tid, "input": [{"type": "text", "text": prompt, "text_elements": []}],
        "approvalPolicy": "never", "sandboxPolicy": {"type": "readOnly", "networkAccess": False},
    })
    turn = result["turn"]["id"]
    rpc.finish(tid, turn, lambda: restore_after_review(rpc, target, turn, file))
    return "submitted"


class AppServer:
    """Local Codex stdio only. No HTTP client, no direct model calls."""
    def __init__(self, codex, shared):
        args = [*codex, "app-server"] + (["proxy"] if shared else ["--stdio"])
        self.process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, creationflags=HIDDEN)
        self.messages = queue.Queue()
        self.sequence = 0
        self.owned = True
        self.closed = threading.Event()
        self.yielding = threading.Event()
        self.desktop_writer = False
        self.review_turn = None
        self.completed = set()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            for line in self.process.stdout:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue  # a stray warning line does not end the session
                if "id" in msg or msg.get("method") == "turn/completed":
                    self.messages.put(msg)
        except (OSError, ValueError):
            pass
        finally:
            self.messages.put(None)

    def notify(self, method, params, **extra):
        data = json.dumps(dict(method=method, params=params, **extra)) + "\n"
        self.process.stdin.write(data.encode())
        self.process.stdin.flush()

    def notify_error(self, request_id):
        msg = {"id": request_id, "error": {"code": -32601, "message": "unsupported"}}
        self.process.stdin.write((json.dumps(msg) + "\n").encode())
        self.process.stdin.flush()

    def call(self, method, params):
        self.sequence += 1
        self.notify(method, params, id=self.sequence)
        deadline = time.monotonic() + 20
        while True:
            msg = self.messages.get(timeout=max(0, deadline - time.monotonic()))
            if msg and msg.get("id") == 0 and "method" not in msg:
                continue  # acknowledgement of our interrupt
            if msg and msg.get("method") == "turn/completed":
                p = msg["params"]
                self.completed.add((p["threadId"], p["turn"]["id"]))
                continue
            if msg is None or "error" in msg or "method" in msg and "id" in msg:
                raise ValueError("codex-unavailable")
            if msg.get("id") == self.sequence:
                return msg["result"]

    def desktop_ready(self):
        return not self.yielding.is_set() and desktop_available()

    def watch_desktop(self, tid):
        # Only used by a private stdio server, never by a proxy. Bound the
        # time to give up the writer even if resume or turn/start stalls.
        self.desktop_writer = True

        def watch():
            deadline = time.monotonic() + 30 * 60
            while not self.closed.wait(0.25):
                if time.monotonic() < deadline and self.desktop_ready():
                    continue
                self.yielding.set()
                log(tid, "desktop-yield")
                until = time.monotonic() + 2.5
                while not self.review_turn and time.monotonic() < until:
                    if self.closed.wait(0.05):
                        return
                turn = self.review_turn
                if turn:
                    try:
                        self.notify("turn/interrupt", {"threadId": tid, "turnId": turn}, id=0)
                    except (OSError, ValueError):
                        pass
                if not self.closed.wait(max(0, until - time.monotonic())):
                    self.close()
                return
        threading.Thread(target=watch, daemon=True).start()

    def finish(self, tid, turn, restore):
        self.review_turn = turn
        # A quick rejection can finish before the turn/start reply arrives.
        if (tid, turn) in self.completed:
            self.messages.put({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn}}})
        # Keep the stdio server alive until the real turn finishes, without
        # blocking the scheduler or retaining any assistant text.
        def wait():
            try:
                while (msg := self.messages.get()) is not None:
                    p = msg.get("params", {})
                    if (msg.get("method") == "turn/completed" and p.get("threadId") == tid
                            and p.get("turn", {}).get("id") == turn):
                        self.review_turn = None
                        # A completion can precede the last rollout write or idle notification.
                        for delay in (0, 0.15, 0.4, 1):
                            if delay:
                                time.sleep(delay)
                            if restore():
                                break
                        else:
                            log(tid, "review-settings-changed")
                        break
                    if "id" in msg and "method" in msg:
                        self.notify_error(msg["id"])
            except (KeyError, ValueError, TypeError, OSError, queue.Empty):
                log(tid, "review-restore-failed")
            finally:
                self.close()
        if not self.desktop_writer:
            limit = threading.Timer(30 * 60, self.close)
            limit.daemon = True
            limit.start()
        self.owned = False
        threading.Thread(target=wait).start()

    def close(self):
        if self.closed.is_set():
            return
        self.closed.set()
        try:
            self.process.stdin.close()
        except OSError:
            pass
        try:
            self.process.wait(0.5 if self.desktop_writer else 5)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            self.process.wait(5)


def surface(home, thread):
    """The window recorded for a continuation this plugin prepared."""
    try:
        return json.loads((home / "pirten-handoff" / "successors" / (thread + ".json")).read_text(encoding="utf-8"))["surface"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def queue_relay(codex, target, prompt, claim):
    rpc = AppServer(codex, False)
    try:
        rpc.call("initialize", {"clientInfo": {"name": "pirten_guard", "version": "1"},
                                "capabilities": {"experimentalApi": True, "requestAttestation": False}})
        rpc.notify("initialized", {})
        tid = target.thread
        turns = rpc.call("thread/turns/list", {"threadId": tid, "limit": 1, "sortDirection": "desc"})["data"]
        if (not turns or turns[0]["id"] != target.turn or turns[0]["status"] != "completed" or turns[0].get("error")):
            return "changed"
        page = rpc.call("thread/queue/list", {"threadId": tid})
        if page.get("data") != [] or page.get("nextCursor"):
            return "queued-pending"
        if not claim():
            return "changed"
        try:
            rpc.call("thread/queue/add", {"threadId": tid, "clientUserMessageId": target.relay,
                                          "input": [{"type": "text", "text": prompt, "text_elements": []}]})
        except (OSError, ValueError, queue.Empty):
            return "unconfirmed"
        return "relay-queued"
    finally:
        rpc.close()


def relay_prompt(child, prompt):
    action = (f"用 send_input 将任务发给原子代理 {child.thread}" if child.direct else
              f"用 collaboration.followup_task 将任务发给 {child.agent_path}（原线程 {child.thread}）")
    return (f"【Pirten 子代理补审】{action}，等待它完成。若该子代理已不存在、正在工作或已有新任务，请跳过。"
            f"只转交一次，不另建子代理，不代做。原样转交以下只读审查任务。\n{prompt}")


def deliver(home, codex, file, target, prompt, claim, current):
    locks = home / "thread-writer-locks"
    lock = locks / (target.thread + ".lock")
    pid = same_tab.codex_owner(lock)
    if target.requires_owner and not pid:
        return "owner-required"
    shared = bool(pid) or (target.desktop and writer_held(lock))
    if target.desktop and not shared and not desktop_available():
        return "desktop-busy"
    # The visible CLI can only be used for an exclusively owned main thread.
    if (pid and target.cli and not target.parent and not target.requires_owner and not target.desktop
            and surface(home, target.thread) not in ("desktop", "shared") and same_tab.codex_owner(file) == pid):
        same_tab.kernel.FreeConsole()
        if same_tab.kernel.AttachConsole(pid):
            try:
                def ready():
                    return current() and same_tab.codex_owner(file) == pid
                if same_tab.input_status(pid, locks, lock, target.model, ready) or not claim():
                    return "busy"
                sent = same_tab.submit(pid, locks, lock, target.model, prompt, ready)
                return "submitted" if sent else "unconfirmed"
            finally:
                same_tab.kernel.FreeConsole()
        # A CLI successor may now be owned by the daemon, which has no console.
        if not surface(home, target.thread):
            return "busy"
    rpc = AppServer(codex, shared)
    try:
        status = direct_review(rpc, target, prompt, claim, shared, file,
                             lambda: current() and not writer_held(lock) and not same_tab.codex_owner(lock))
    finally:
        if rpc.owned:
            rpc.close()
    if target.relay and status == "owner-busy" and same_tab.codex_owner(lock):
        return queue_relay(codex, target, prompt, claim)
    return status


def config(folder, home=None):
    plugins = json.loads((folder / "plugins.json").read_text(encoding="utf-8-sig"))
    for plugin in plugins["plugins"]:
        spec = plugin.get("spec", "")
        if (Path(spec) != Path(__file__).resolve().parent and
                not spec.lower().startswith("github:jliushi/magpie-pirten-turn-guard")):
            continue
        opts = plugin.get("options") or {}
        providers = opts.get("providers", [opts["provider"]] if opts.get("provider") else [])
        since = opts.get("reviewSince")
        if (plugin.get("off") or plugin.get("disabled") or opts.get("idleReview") is not True or not isinstance(since, int)
                or since <= 0 or not isinstance(providers, list)
                or not all(isinstance(x, str) and x for x in providers)):
            return
        if home and opts.get("stopOnRejection") is not False:
            try:
                stop = json.loads((home / "pirten-handoff" / "stopped.json").read_text(encoding="utf8"))
                if stop.get("at", 0) > (opts.get("resumeAfterStop") or 0):
                    providers = []
            except FileNotFoundError:
                pass
        xingchi = opts.get("xingchiProviders")
        selected = set(providers)
        if isinstance(xingchi, list):
            selected.difference_update(name for name in xingchi if isinstance(name, str))
        return since, selected, (opts.get("reviewRepo") or "").strip()


def log(tid, status):
    print(tid[-8:], status, flush=True)


def scan(home, folder, settings, cache, now, send, active):
    since, providers, override = settings
    index = track_children(home, folder, settings, cache, now)
    if not providers:
        return
    ledger = home / "pirten-handoff" / "reviews"
    ledger.mkdir(parents=True, exist_ok=True)
    children = cache["children"]
    updates = {}
    sent = 0
    for tid, file in candidates(home, since):
        try:
            stamp = version(file)
            delay = CHILD_IDLE if tid in children else IDLE
            if stamp == cache.get(tid) or now - stamp[1] // 1000000 < delay or now < cache.get(("retry", tid), 0):
                continue
            # A saved observation can never authorize a send. Verify the live
            # history with the latest successful provider, including reroutes.
            if index is None:
                index = child_usage(folder, cache, usage_version(folder))
            target = summarize(records(file), tid, index, home=home)
            if version(file) != stamp:
                continue
            if not target:
                # Magpie can append usage after the rollout has stopped changing.
                continue
            if (target.provider not in providers or target.finished < since or not target.needs_review
                    or (not target.direct and not re.fullmatch(r"/root(?:/[\w.-]+)+", target.agent_path or ""))):
                cache[tid] = stamp
                continue
            if now - target.finished < delay:
                continue
            if target.parent or tid in children:
                child = children.get(tid, {})
                if (not target.parent or child.get("parent") != target.parent
                        or child.get("turn") != target.turn or child.get("state") != "completed"
                        or child.get("unmatchedReplies") or child.get("provider") != target.provider):
                    continue
                updates[tid] = "changed"
            if (target.session, target.provider) in cache["exhausted"]:
                if target.parent:
                    updates[tid] = "session-limit"
                cache[tid] = stamp
                continue
            repo = Path(override or target.cwd)
            if (not repo.is_absolute() or str(repo).startswith("\\\\") or not repo.is_dir()
                    or any(c in str(repo) for c in "\r\n\t\0")):
                log(tid, "invalid-repo")
                if target.parent:
                    updates[tid] = "invalid-repo"
                continue

            relay = None

            def current():
                if not active() or not file.is_file() or version(file) != stamp:
                    return False
                live = dict(candidates(home, since))
                if relay and (live.get(target.session) != relay[0] or version(relay[0]) != relay[1]):
                    return False
                return live.get(tid) == file and active()

            def submit(t, prompt, claim):
                nonlocal relay
                if t.direct:
                    result = send(file, t, prompt, claim, current)
                    if not t.parent or result != "owner-busy":
                        return result
                root_file = dict(candidates(home, since)).get(t.session)
                if not root_file:
                    return "owner-busy" if t.direct else "parent-waiting"
                relay = root_file, version(root_file)
                owner = summarize(records(root_file), t.session, index, home=home)
                if (not owner or owner.parent or owner.finished < since or owner.provider not in providers
                        or now - max(relay[1][1] // 1000000, owner.finished) < CHILD_IDLE):
                    return "parent-waiting"
                if (owner.session, owner.provider) in cache["exhausted"]:
                    return "parent-limit"
                if not current():
                    return "changed"
                owner = replace(owner, cli=False, relay=f"pirten-review-{tid}-{target.turn}")
                result = send(root_file, owner, relay_prompt(t, prompt), claim, current)
                return "relayed" if result == "submitted" else result

            if not current():
                continue
            status = assign(target, repo, ledger, current, submit)
            if target.parent:
                updates[tid] = status
            dispatched = status in ("submitted", "relayed", "relay-queued", "unconfirmed")
            if dispatched or status == "already-sent":
                cache[tid] = stamp
            elif target.desktop and status in ("desktop-busy", "owner-busy", "not-writable"):
                cache["retry", tid] = now + 30000
            elif target.parent:
                cache["retry", tid] = now + CHILD_IDLE
            elif status in ("no-commit", "owner-required", "owner-busy", "queued-pending"):
                cache["retry", tid] = now + RETRY
            log(tid, status)
            sent += dispatched
            if sent >= PER_PASS:
                break
        except (OSError, ImportError, EOFError, ValueError, KeyError, TypeError, AttributeError, queue.Empty,
                sqlite3.Error, subprocess.SubprocessError) as exc:
            log(tid, type(exc).__name__)
            if tid in updates:
                updates[tid] = "unavailable"
    if any(children[k]["review"] != status for k, status in updates.items()):
        for tid, status in updates.items():
            children[tid]["review"] = status
        write_tracking(home, settings, cache, now)


def main():
    with closing(UsageReader()) as reader:
        run_scheduler(reader)


def run_scheduler(reader):
    home = Path(os.getenv("CODEX_HOME") or Path.home() / ".codex").resolve()
    folder = Path(os.getenv("XDG_CONFIG_HOME") or (Path.home() / ".config")) / "magpie"
    codex = sys.argv[1:]
    cache = {"reader": reader}

    def send(*args):
        return deliver(home, codex, *args)

    # The hook owns the pipe. A stopped/reloaded plugin cannot leave an
    # independent scheduler behind. Re-read the saved switch before writing.
    for line in sys.stdin:
        try:
            settings = config(folder, home)
            if not settings or line.strip() != str(settings[0]):
                print("stopped", flush=True)
                return
            now = int(time.time() * 1000)
            if codex:
                scan(home, folder, settings, cache, now, send, lambda: config(folder, home) == settings)
            else:
                track_children(home, folder, settings, cache, now)
        except (OSError, ValueError, TypeError, KeyError, sqlite3.Error) as exc:
            log("worker", type(exc).__name__)
        print("ready", flush=True)


if __name__ == "__main__":
    main()
