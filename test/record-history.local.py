"""Keep local Pirten evidence outside the plugin and Git. No gateway or client calls."""
import gzip
import hashlib
import json
import os
import re
import sqlite3
import zlib
from collections import Counter
from pathlib import Path

HOME = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
MAGPIE = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "magpie"
DATABASE = HOME / "pirten-replay" / "history.sqlite"
PROVIDERS = {"pirten", "p2", "free.pirten.com", "api.pirten.com"}
RETIRED_REJECTION = "脱敏代理用占位符替换真实内容"
SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    digest BLOB PRIMARY KEY, source TEXT NOT NULL, file TEXT, line INTEGER,
    agent TEXT, session TEXT, provider TEXT, route TEXT, time TEXT, kind TEXT,
    status INTEGER, error TEXT, category TEXT, payload BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS chronology ON events(agent,session,time);
CREATE INDEX IF NOT EXISTS by_route ON events(source,route);
CREATE INDEX IF NOT EXISTS by_session ON events(session,source,time);
CREATE TABLE IF NOT EXISTS plugin_log (
    time TEXT, entry TEXT, occurrence INTEGER, PRIMARY KEY(time,entry,occurrence)
);
CREATE TABLE IF NOT EXISTS snapshots (
    agent TEXT, session TEXT, format TEXT, source TEXT,
    digest BLOB, length INTEGER, payload BLOB NOT NULL,
    PRIMARY KEY(agent, session, format, source, digest)
);
CREATE VIEW IF NOT EXISTS sessions AS
    SELECT DISTINCT agent, session FROM events WHERE session <> ''
    AND source IN ('usage','routing','masking');
-- Usage counts individual provider attempts. A route can have many, or none
-- when Magpie declined to send. Never count the same failure at both layers.
CREATE VIEW IF NOT EXISTS errors AS
    SELECT source,agent,session,provider,route,time,status,category,error
    FROM events AS e WHERE category <> '' AND
    (source = 'usage' OR (source = 'routing' AND NOT EXISTS
        (SELECT 1 FROM events u WHERE u.source = 'usage' AND u.route = e.route
        AND u.session = e.session AND u.category <> '')));
"""


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def connect_readonly(file):
    return sqlite3.connect(file.resolve().as_uri() + "?mode=ro", uri=True)


def classify(status, error):
    if status == 200 and not error:
        return ""
    for pattern, label in (
        ("接口认证头代码", "auth_header"),
        ("疑似真实密钥", "credential"), ("历史上下文引用无效", "invalid_reference"),
        ("不支持上下文压缩", "compact"),
        ("带工具调用", "tools_required"), ("只收文本", "text_only"),
        ("仅开放 OpenAI Responses", "protocol"), ("not asked again", "gateway_cooldown"),
    ):
        if pattern in error:
            return label
    if re.search(r"(?:(?:80|100|130)\s*轮|(?:95|100|140)\s*次(?:调用)?)\s*上限", error):
        return "turn_limit"
    if re.search(r"(?:(?:250|400)\s*K|1\s*M)\s*上限", error, re.I):
        return "context_limit"
    return "stream_error" if status == 200 else "status_" + str(status)


def records(file, *, gateway=False):
    with (gzip.open if file.suffix == ".gz" else open)(file, "rb") as stream:
        for line, raw in enumerate(stream, 1):
            if gateway and b'pirten' not in raw.lower() and b'"p2' not in raw:
                continue
            # The oldest rotated file contains zero padding before some rows.
            raw = raw.lstrip(b"\0")
            if not raw.strip():
                continue
            try:
                yield line, json.loads(raw)
            except ValueError as exc:
                if not raw.endswith(b"\n") and not stream.peek(1):
                    print("Pending final line:", file.name, line)
                    break
                raise ValueError(f"{file.name}:{line}: invalid JSON") from exc


def add_event(db, source, file, line, row):
    data = encode(row)
    digest = hashlib.sha256(source.encode() + b"\0" + data).digest()
    if db.execute("SELECT 1 FROM events WHERE digest=?", (digest,)).fetchone():
        return
    route = row.get("route_id") or row.get("route") or row.get("id")
    error = row.get("err") or row.get("error") or ""
    if not isinstance(error, str):
        error = encode(error).decode()
    status = row.get("status")
    category = classify(status, error) if source in ("usage", "routing", "fallback") else ""
    db.execute("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
        digest, source, str(file.relative_to(MAGPIE)), line, row.get("agent"),
        row.get("session") or "", row.get("provider"), str(route or ""),
        row.get("t") or row.get("time"), row.get("kind") or row.get("what"),
        status, error, category, zlib.compress(data, 1)))


def retired_turn(row):
    # A client can record HTTP 200 while the output carries the provider error.
    return any(part.get("kind") == "context" and RETIRED_REJECTION in part.get("text", "")
               for part in row.get("output", []))


def collect_gateway(db):
    usage = MAGPIE / "usage.jsonl"
    excluded = set()
    groups = {
        "usage": [*sorted((MAGPIE / "usage-archive").glob("*.jsonl*")), usage],
        "routing": sorted((MAGPIE / "routing").glob("*.jsonl*")),
        "masking": sorted((MAGPIE / "masking").glob("*.jsonl*")),
    }
    for source, files in groups.items():
        for file in files:
            for line, row in records(file, gateway=True):
                provider = row.get("provider")
                host = row.get("host", "").lower()
                direct = provider in PROVIDERS or host == "pirten.com" or host.endswith(".pirten.com")
                kind = source
                if not direct:
                    if source == "usage" and row.get("req", "").split("/")[0] in PROVIDERS:
                        kind = "fallback"
                    elif source != "routing" or not any(
                            t.get("id", "").split("#")[0] in PROVIDERS for t in row.get("tries", [])):
                        continue
                # Both usage and routing precede the masking audit. Drop only
                # the rejected request, not other requests in the same session.
                if RETIRED_REJECTION in str(row.get("err") or row.get("error") or ""):
                    route = row.get("route_id") or row.get("id")
                    if route:
                        excluded.add((row.get("session"), str(route)))
                    continue
                if source == "masking" and (row.get("session"), str(row.get("route"))) in excluded:
                    continue
                # No account configuration, credential fragments or restoration maps.
                if source == "masking":
                    row["values"] = [{k: v[k] for k in ("p", "k", "n", "l", "a", "img") if k in v}
                                     for v in row.get("values", [])]
                for key in ("callerKeyId", "callerKeyName", "providerKeyId", "providerKeyName"):
                    row.pop(key, None)
                add_event(db, kind, file, line, row)
        print("Indexed", source, flush=True)

    known = set(db.execute("SELECT * FROM sessions"))
    for file in (MAGPIE / "gateway-conversations").rglob("turns.jsonl"):
        for line, row in records(file):
            if (row.get("agent"), row.get("session")) in known and not retired_turn(row):
                add_event(db, "turn", file, line, row)


def collect_plugin_log(db):
    # The prefix in plugin logs is not unique. Do not infer a session ID from it.
    folder = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local")) / "magpie/logs"
    counts = Counter()
    for name in ("app.old.log", "app.log"):
        file = folder / name
        if not file.exists():
            continue
        with file.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                match = re.search(r"\[pirten-(?:privacy|handoff|review)\] .+", line)
                if not match or not line.endswith("\n"):
                    continue
                key = (line[:19].replace("/", "-"), match[0])
                counts[key] += 1
                db.execute("INSERT OR IGNORE INTO plugin_log VALUES (?,?,?)", (*key, counts[key]))


def save(db, agent, session, fmt, source, data):
    digest = hashlib.sha256(data).digest()
    key = (agent, session, fmt, source, digest)
    if db.execute("""SELECT 1 FROM snapshots WHERE agent=? AND session=? AND format=?
                     AND source=? AND digest=?""", key).fetchone():
        return
    db.execute("INSERT INTO snapshots VALUES (?,?,?,?,?,?,?)",
               (*key, len(data), zlib.compress(data, 1)))


def read_log(file):
    if file.suffix == ".zst":
        from compression import zstd
        with zstd.open(file, "rb") as stream:
            data = stream.read()
    else:
        data = file.read_bytes()
    if data and not data.endswith(b"\n"):
        try:
            json.loads(data.rsplit(b"\n", 1)[-1])
        except ValueError:
            print("Pending final line:", file.name)
            data = data[:data.rfind(b"\n") + 1]
    return data


def filter_rollout(data):
    if RETIRED_REJECTION.encode() not in data:
        return data
    kept = []
    start = None
    for line in data.splitlines(keepends=True):
        event = json.loads(line)
        payload = event.get("payload") or {}
        if event.get("type") == "token_usage_record":
            # An earlier request succeeded within this turn. Keep its history.
            start = None
        elif event.get("type") == "event_msg":
            if payload.get("type") == "task_started":
                start = len(kept)
            elif payload.get("type") == "task_complete":
                if RETIRED_REJECTION in str(payload.get("error") or ""):
                    if start is not None:
                        del kept[start:]
                    start = None
                    continue
                start = None
        kept.append(line)
    return b"".join(kept)


def collect_codex(db, sessions):
    # Include local model selections that failed before a gateway attempt.
    threads = set(sessions)
    state = HOME / "state_5.sqlite"
    if state.exists():
        with connect_readonly(state) as index:
            threads.update(row[0] for row in index.execute("""
                SELECT id FROM threads WHERE model LIKE 'pirten/%' OR model LIKE 'p2/%'
                OR model_provider IN ('pirten','p2')"""))
    first_day = db.execute("SELECT min(time) FROM events WHERE source='routing'").fetchone()[0]
    for folder in ("sessions", "archived_sessions"):
        for file in (HOME / folder).rglob("rollout-*.jsonl*"):
            session = file.name.split(".jsonl")[0][-36:]
            if session not in threads and first_day and file.name[8:18] < first_day[:10]:
                continue
            data = read_log(file)
            if not data:
                continue
            head = json.loads(data.partition(b"\n")[0])
            meta = head.get("payload", {})
            if head.get("type") != "session_meta" or meta.get("id") != session:
                if session in sessions:
                    raise ValueError("Wrong rollout identity: " + file.name)
                continue
            if session in sessions:
                fmt = "rollout"
            elif session in threads or any(
                    json.loads(line)["payload"].get("model", "").split("/")[0] in PROVIDERS
                    for line in data.splitlines() if b'"type":"turn_context"' in line[:150]):
                fmt = "selection"
            elif meta.get("session_id") in sessions:
                fmt = "related_child"
            else:
                continue
            save(db, "codex", session, fmt, file.name, filter_rollout(data))


def collect_other_clients(db, known):
    projects = Path.home() / ".claude" / "projects"
    for file in projects.rglob("*.jsonl"):
        if ("claude", file.stem) in known:
            save(db, "claude", file.stem, "claude", file.name, read_log(file))

    opencode = Path.home() / ".local" / "share" / "opencode" / "opencode.db"
    if opencode.exists():
        with connect_readonly(opencode) as source:
            source.row_factory = sqlite3.Row
            for agent, session in known:
                if agent != "opencode":
                    continue
                history = {}
                for table in ("message", "part"):
                    rows = source.execute(f"SELECT * FROM {table} WHERE session_id=? ORDER BY time_created,id",
                                          (session,))
                    history[table] = [dict(row) for row in rows]
                if history["message"]:
                    save(db, agent, session, "opencode", opencode.name, encode(history))

    # Legacy local scripts wrote partial state. It is never a complete request.
    folder = Path(__file__).resolve().parents[2] / "pirten-rescue"
    for file in folder.glob("*.json"):
        records_by_id = json.loads(file.read_bytes())
        if file.name == "sessions.json":
            records_by_id = [item for group in records_by_id.values() for item in group]
        if isinstance(records_by_id, list):
            records_by_id = {item["session"]: item for item in records_by_id if "session" in item}
        for session, record in records_by_id.items():
            if ("codex", session) in known:
                save(db, "codex", session, "legacy", file.name, encode(record))


def main():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DATABASE, timeout=90) as db:
        db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)
        collect_gateway(db)
        collect_plugin_log(db)
        known = set(db.execute("SELECT * FROM sessions"))
        collect_codex(db, {s for a, s in known if a == "codex"})
        collect_other_clients(db, known)
        db.commit()
        print(DATABASE)
        print("Events", dict(db.execute("SELECT source,count(*) FROM events GROUP BY source")))
        print("Gateway sessions", dict(Counter(a for a, _ in known)))
        print("Snapshots", dict(db.execute("SELECT format,count(DISTINCT session) FROM snapshots GROUP BY format")))
        print("Errors by class", dict(db.execute("SELECT category,count(*) FROM errors GROUP BY category")))
        print("Database integrity", db.execute("PRAGMA quick_check").fetchone()[0])


if __name__ == "__main__":
    main()
