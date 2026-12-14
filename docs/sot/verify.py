"""Check design artifacts only. Does not start an agent or touch live data."""
import json
import re
import sqlite3
from pathlib import Path

root = Path(__file__).resolve().parent


def load(name):
    return json.loads((root / name).read_text(encoding="utf-8"))


def require(ok, label):
    if not ok:
        raise ValueError(label)


def verify_agy():
    research = root.parents[1] / "research"
    sources = (research / "session-agy-sources.md").read_text(encoding="utf-8")
    report = (research / "session-agy-acceptance.md").read_text(encoding="utf-8")
    clients = (root / "CLIENTS.md").read_text(encoding="utf-8")
    phase = sources.split("### 관찰한 JSONL")[0]
    rows = re.findall(r"^\| (\d+) [^|]+\| ([^|]+)\| ([^|]+)\|$", phase, re.M)
    require([int(n) for n, cli, app in rows if cli.strip() and app.strip()] == list(range(1, 12)),
            "AGY Phase A coverage by product")
    for policy in ("append_only=NOT_VERIFIED", "full_reconcile=ENABLED",
                   "incremental_offset=DISABLED"):
        require(policy in clients and all(policy in cell for cell in rows[9][1:]), policy)
    current = report.split("## B6 당시 실제 호스트")[0]
    require("공개 발화 배치 v2" in current and "공개 발화 배치 v2" in sources, "AGY v2 scope")
    for key in ("agy_cli", "agy_app"):
        require(f"| {key} | NOT_RUN | NOT_RUN | NOT_RUN |" in current, key + " live scope")
    refs = re.findall(r"^\| ([RVC]\d+) \| [^|]+\| ([^|]+)\|$", report, re.M)
    require([key for key, _ in refs] ==
            [f"C{i}" for i in range(1, 18)] + [f"R{i}" for i in range(1, 11)] +
            [f"V{i}" for i in range(1, 8)],
            "AGY regression references")
    for key, cell in refs:
        links = re.findall(r"\[([^]]+)\]\(([^)]+)\)", cell)
        require(links, key + " missing test")
        for title, path in links:
            target = (research / path).resolve()
            require(target.parent == research.parent / "test" and target.suffix == ".mjs"
                    and title in target.read_text(encoding="utf-8"), key + " test reference")


verify_agy()
print("PASS agy_design_only phase_a=11 regression_refs=17 four_host_refs=17")

from jsonschema import Draft202012Validator as Validator

catalog = load("mcp-tools.v1.json")["tools"]
tools = {tool["name"]: tool for tool in catalog}
require(len(catalog) == len(tools) == 5, "unexpected tool count")
for name, tool in tools.items():
    for part in ("inputSchema", "outputSchema"):
        Validator.check_schema(tool[part])
    require(tool["annotations"]["readOnlyHint"] == (name in {
        "memory_resume", "memory_read", "memory_recall"
    }), name)

cases = load("cases.json")
acceptance = cases["session_acceptance"]
require(acceptance["cycle"] == ["codex", "claude", "agy", "qwen", "codex"], "host cycle")
expected = {
    "existing": ["current_wiki", "check"], "decision": ["current_wiki"],
    "failure": ["episode", "check"], "open": ["open_handoff"], "closed": [], "foreign": []
}
questions = acceptance["questions"]
require(questions.keys() == expected.keys() and acceptance["repetitions"] == 3, "72 CLI trials")
for key, (prompt, answer, evidence) in questions.items():
    require(prompt.strip() and answer.strip() and evidence == expected[key], key)
    require(not re.search(r"memory_|task_id|[0-9a-f]{8}-", prompt, re.I), "hint in " + key)
require(questions["open"][0] == questions["closed"][0], "same resume prompt")
require(set(acceptance["forbidden"]) == {
    "raw_session", "pending", "foreign", "superseded_as_current"
}, "visibility")
checks = acceptance["checks"]
require(set(checks) == {f"{n:02}" for n in range(1, 16)}
        and len(set(checks.values())) == 15 and all(checks.values()), "15 acceptance items")
require(set(acceptance["sources"]) == {
    "codex_jsonl", "codex_zst", "codex_archive_jsonl", "codex_archive_zst",
    "claude", "claude_subagents", "qwen", "qwen_subagents", "agy_cli", "agy_app"
}, "source coverage including unsupported inputs")
counts = acceptance["counts"]
require(all(type(n) is int and n >= 0 for n in counts.values())
        and counts["unique_sessions"] == sum(counts[k] for k in
            ("existing", "new", "partial", "held", "excluded"))
        and counts["files"] > counts["unique_sessions"] and counts["unidentified_files"] > 0,
        "separate session and file counts")
require(acceptance["performance"] == {
    "sessions": [0, 1000, 10000], "samples": 20, "groups": 3,
    "relative_limit": 0.1, "floor_ms": 2
}, "p95 comparison")
covered = set()
outputs = 0
for case in cases["routing"]:
    name = case["tool"]
    if name is None:
        require(case["input"] is None, "no-call example")
        continue
    tool = tools[name]
    Validator(tool["inputSchema"]).validate(case["input"])
    if "result" in case:
        result = case["result"]
        Validator(tool["outputSchema"]).validate(result)
        if "relay" in result:
            require(result["relay"]["run_id"] == case["input"]["run_id"], "run mismatch")
            require(not result["handoffs"], "duplicate Relay handoff")
        covered.add(name)
        outputs += 1
require(covered == set(tools), "missing success example")
for case in cases["invalid"]:
    validator = Validator(tools[case["tool"]]["inputSchema"])
    require(not validator.is_valid(case["input"]), case["tool"])

for doc in [root.parent / "SOT.md", *root.glob("*.md")]:
    for target in re.findall(r"\]\(([^)]+)\)", doc.read_text(encoding="utf-8")):
        if not target.startswith(("https:", "../../../moonshot-relay/")):
            require((doc.parent / target).is_file(), target)

db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys=ON")
ddl = (root / "index.sql").read_text(encoding="utf-8")
legacy, version, extension = ddl.partition("PRAGMA user_version=1;")
require(version, "v1 schema boundary")
db.executescript(legacy + version)
for i, (kind, state) in enumerate([
    ("evidence", "not_applicable"), ("wiki", "approved"),
    ("wiki", "superseded"), ("note", "unreviewed")
], start=1):
    db.execute("""INSERT INTO docs(rid,id,kind,recorded_at,digest,relative_path,review)
                  VALUES(?,?,?,'2026-12-12T01:00:00Z','sample',?,?)""",
               (i, str(i), kind, str(i), state))
    db.execute("INSERT INTO search(rowid,title,body) VALUES(?,?,?)",
               (i, "캐시를", "재검증" if i == 1 else "결정"))
db.execute("INSERT INTO refs VALUES('2','evidence','missing',NULL)")


def find(kind, term):
    return [row[0] for row in db.execute("""
        SELECT id FROM search JOIN docs ON docs.rid=search.rowid
        WHERE search MATCH ? AND kind=? AND (kind='evidence' OR review='approved')
        ORDER BY (title=?) DESC,bm25(search,4,1),recorded_at DESC,id LIMIT 3
    """, ('"' + term + '"*', kind, term))]


require(find("evidence", "캐시") == ["1"], "prefix query")
require(find("wiki", "캐시") == ["2"], "wiki review filtering")
require(find("wiki", "재검증") == [] and find("evidence", "재검증") == ["1"],
        "evidence without a wiki")
local = cases["local_session"]
db.executescript(extension)
digest = "a" * 64
for segment, host in [("part1", "codex"), ("part2", "codex"), ("part3", "claude")]:
    db.execute("INSERT INTO session_segments VALUES(?,?,?,?)", (segment, host, "s", digest))
insert = "INSERT INTO session_events VALUES(?,?,?,?,?,?,?,?)"
db.executemany(insert, local["events"])
require(len(local["invalid_events"]) >= 5, "missing session constraints")
for event in local["invalid_events"]:
    try:
        db.execute(insert, event)
    except sqlite3.IntegrityError:
        continue
    raise ValueError("accepted invalid session event")

db.execute("INSERT INTO episodes VALUES('ep','T',?,?,'1')", (digest, digest))
db.execute("INSERT INTO session_refs VALUES('episode','ep','part1',1,1,?)", (digest,))
db.executescript(extension)
require(db.execute("PRAGMA user_version").fetchone() == (1,), "legacy version")
window = local["window"]
rows = db.execute("""SELECT segment_id,byte_start,byte_length FROM session_events
                     WHERE host=:host AND session_key=:session AND seq>=:from
                     ORDER BY seq LIMIT :limit""", window)
require([list(row) for row in rows] == window["expected"], "bounded segment lookup")
require(db.execute("SELECT count(*) FROM session_events WHERE task_id IS NULL").fetchone()
        == (2,), "unknown tasks")
require(find("wiki", "캐시") == ["2"] and find("evidence", "캐시") == ["1"],
        "v1 search after extension")
require(db.execute("SELECT count(*) FROM search").fetchone() == (4,), "separate FTS")
db.execute("DELETE FROM session_segments WHERE segment_id='part1'")
require(db.execute("SELECT count(*) FROM session_events").fetchone() == (2,),
        "remove only selected segment locations")
require(db.execute("SELECT owner_id FROM session_refs WHERE segment_id='part1'").fetchall()
        == [("ep",)], "missing source remains traceable")
db.close()
print(f"PASS schemas={2*len(tools)} cases={len(cases['routing'])} "
      f"outputs={outputs} invalid={len(cases['invalid'])} links DDL FTS5 local_session "
      "session_acceptance_design_only")
