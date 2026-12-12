"""Check design artifacts only. Does not start an agent or touch live data."""
import json
import re
import sqlite3
from pathlib import Path

from jsonschema import Draft202012Validator as Validator

root = Path(__file__).resolve().parent


def load(name):
    return json.loads((root / name).read_text(encoding="utf-8"))


def require(ok, label):
    if not ok:
        raise ValueError(label)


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
db.executescript((root / "index.sql").read_text(encoding="utf-8"))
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
db.close()
print(f"PASS schemas={2*len(tools)} cases={len(cases['routing'])} "
      f"outputs={outputs} invalid={len(cases['invalid'])} links DDL FTS5")
