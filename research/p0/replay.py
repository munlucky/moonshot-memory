"""P0 component replay. Only a verified EXE or ZIP starts isolated product servers."""
import argparse
from contextlib import contextmanager, ExitStack
import hashlib
import json
import os
from pathlib import Path
import shutil
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import time
import zipfile


def require(condition, label):
    if not condition:
        raise RuntimeError(label)


def exercise_git(root, observe=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, HOME=str(root),
               GIT_AUTHOR_DATE="2026-12-12T00:00:00Z", GIT_COMMITTER_DATE="2026-12-12T00:00:00Z")

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, env=env, text=True).strip()

    git("init", "-q", "--template=", "-b", "main")
    src = root / "cache.cjs"
    test = root / "test.cjs"
    src.write_bytes(b"module.exports = (now, ttl) => now > ttl;\n")
    test.write_bytes(b"process.exit(require('./cache.cjs')(10, 10) ? 0 : 1);\n")
    git("add", "cache.cjs", "test.cjs")
    message = root / "message"
    message.write_text(
        "test(p0): 캐시 만료 경계 재현\n\n[배경 및 목적]\n동일 HEAD 비교\n"
        "[주요 변경 내역]\n만료 시각과 같은 입력을 검사한다.\n"
        "[검증 상태]\nnode test.cjs NOT_RUN (커밋 후 실행)\n", encoding="utf-8")
    git("-c", "user.name=P0", "-c", "user.email=p0@example.invalid", "commit", "-q", "-F", "message")
    head = git("rev-parse", "HEAD")

    def check():
        before = hashlib.sha256(src.read_bytes()).hexdigest()
        result = subprocess.run(["node", "test.cjs"], cwd=root, capture_output=True)
        require(not result.stderr and before == hashlib.sha256(src.read_bytes()).hexdigest(),
                "invalid test execution")
        if observe:
            observe(result.returncode, before)
        return result.returncode, before

    e1 = check()
    src.write_bytes(src.read_bytes().replace(b" > ", b" >= "))
    e2 = check()
    require(head == git("rev-parse", "HEAD") and git("diff", "--name-only", head) == "cache.cjs",
            "expected one tracked change")
    require(e1[0] == 1 and e2[0] == 0 and e1[1] != e2[1], "boundary transition")
    print("Git", head, "diff=cache.cjs")
    print("Node E1", *e1, "E2", *e2)
    return f"T1 E1 exit={e1[0]} E2 exit={e2[0]}"


def exercise_moonmem(base):
    """Repeat the Git fixture through the built CLI. No packet or second PC."""
    cli = Path(__file__).resolve().parents[2] / "dist/cli/main.js"
    require(cli.is_file(), "run npm run build first")
    sender, receiver = base / "A", base / "B"
    for checkout in (sender, receiver):
        checkout.mkdir()

    def home(checkout):
        return base / ("home-" + checkout.name)

    def run(*args, cwd=sender, body=None, exit_code=0):
        env = dict(os.environ, MOONSHOT_MEMORY_HOME=str(home(cwd)))
        result = subprocess.run(
            ["node", str(cli), args[0], "--json", *args[1:]], cwd=cwd, env=env,
            input=json.dumps(body).encode() if body else b"", capture_output=True, timeout=15)
        require(result.returncode == exit_code, f"moonmem {args[0]} exit mismatch")
        return json.loads(result.stdout)

    project = run("bind", "--root", ".")["project_id"]
    ids = []

    def observe(code, digest):
        check = run("check", "--task", "T1", "--watch", "cache.cjs", "--watch", "test.cjs",
                    "--", "node", "test.cjs", exit_code=code)
        require(check["exit_code"] == code and check["comparison"] == "matched", "check result")
        evidence = check["evidence_id"]
        path = home(sender) / "projects" / project / "evidence" / (evidence + ".json")
        watched = json.loads(path.read_bytes())["watched"]
        require({w["path"]: w["sha256"] for w in watched} == {
            "cache.cjs": digest,
            "test.cjs": hashlib.sha256((sender / "test.cjs").read_bytes()).hexdigest()
        }, "watched hashes")
        ids.append(evidence)

    summary = exercise_git(sender, observe)
    require(len(set(ids)) == 2, "independent checks")

    def save(task, progress, evidence):
        return run("handoff", body={"task_id": task, "request_id": "save-" + task,
                   "progress": progress, "next_action": "review", "evidence_ids": evidence})["handoff_id"]

    h1 = save("T1", summary, ids)
    h2 = save("T2", "T2 update docs", [])
    choice = run("resume")
    require(choice == run("resume") and choice["status"] == "choose_task"
            and choice["task_ids"] == ["T1", "T2"], "task selection")
    t1 = run("resume", "--task", "T1")
    require([(c["id"], c["observed"], c["comparison"]) for c in t1["checks"]] ==
            [(ids[0], "failed", "changed"), (ids[1], "passed", "matched")], "history")
    run("close", "--task", "T2", "--head", h2)
    run("reindex")
    require(run("resume") == t1 and t1["handoffs"][0]["id"] == h1, "close isolation")
    print("moonmem tasks=T1,T2 twice close=T2 remaining=T1 E1=failed/changed E2=passed/matched")

    # Synthetic missing-source fixture only. Do not use this as a sharing protocol.
    run("bind", "--root", ".", "--project", project, cwd=receiver)
    require(run("resume", cwd=receiver)["status"] == "none", "receiver isolation")
    relative = Path("projects") / project / "handoffs" / (h1 + ".json")
    shutil.copyfile(home(sender) / relative, home(receiver) / relative)
    run("reindex", cwd=receiver)
    received = run("resume", cwd=receiver)
    item = received["handoffs"][0]
    require(received["status"] == "ready" and not received["checks"] and item["id"] == h1
            and item["comparison"] == "unknown" and item["source_ids"] == ids, "missing checks")
    print("moonmem isolated home B H1=unknown missing=E1,E2 checks=0")


def exercise_sql(summary):
    sql = Path(__file__).with_name("handoffs.sql").read_text(encoding="utf-8")
    insert, listing, cancel, _ = "\n".join(
        line for line in sql.splitlines() if not line.startswith("--")).split(";")
    db = sqlite3.connect(":memory:")
    # Only columns used by the three statements. No upstream migrations or triggers.
    db.execute("""CREATE TABLE handoffs(
        id PRIMARY KEY, workspace_id, project_id, from_session_id, from_agent, to_agent,
        cwd, summary, open_questions, next_steps, files_touched, state, created_at,
        accepted_by, accepted_at, accepted_by_session, owner_user, accepted_by_user, manual)""")
    scope = ("W", "P")
    for n, body in enumerate([summary, "T2 update docs"], 1):
        db.execute(insert, (f"H{n}", *scope, None, "codex", None, None, body, "[]",
                            "[]", '["cache.cjs"]' if n == 1 else "[]", n, None, 1))

    def opened():
        return [(r[0], r[7]) for r in db.execute(listing, (*scope, "open"))]

    first = opened()
    require(first == opened() == [("H2", "T2 update docs"), ("H1", summary)], "list twice")
    require(db.execute(cancel, ("H2", *scope)).rowcount == 1, "cancel")
    require(db.execute(cancel, ("H2", *scope)).rowcount == 0, "repeat cancel")
    require(opened() == [("H1", summary)], "sibling")
    require(db.execute(listing, (*scope, "expired")).fetchone()[0] == "H2", "expired")
    print("SQL open=H2,H1 twice, cancel=1,0 expired=H2 remaining=", opened())
    db.close()


def missing_evidence():
    # Independent receiver projection using the v1 DDL. Only the claim travelled.
    db = sqlite3.connect(":memory:")
    ddl = Path(__file__).resolve().parents[2] / "docs/sot/index.sql"
    db.executescript(ddl.read_text(encoding="utf-8"))
    db.execute("INSERT INTO docs(id,kind,recorded_at,digest,relative_path,review) "
               "VALUES('D1','wiki','2026-12-12T00:00:00.000Z','sample','wiki/D1.md','unreviewed')")
    db.execute("INSERT INTO refs VALUES('D1','evidence','E2',NULL)")
    missing = db.execute("SELECT dst FROM refs LEFT JOIN docs ON docs.id=refs.dst "
                         "WHERE src='D1' AND docs.id IS NULL").fetchall()
    require(missing == [("E2",)], "missing evidence")
    print("v1 receiver missing=E2")
    db.close()


@contextmanager
def server(binary, base, cwd):
    """One isolated loopback server. Never inherit a configured endpoint or key."""
    home = base / (cwd.name + "-home")
    home.mkdir()
    env = {k: v for k, v in os.environ.items()
           if k.upper() in {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC"}}
    for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "TMPDIR",
                "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "AI_MEMORY_HOME"):
        env[key] = str(home)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        addr = sock.getsockname()
    bind = f"{addr[0]}:{addr[1]}"
    env.update(AI_MEMORY_DATA_DIR=str(home / "data"), AI_MEMORY_AUTH_TOKEN=secrets.token_hex(32),
               AI_MEMORY_SERVER_URL="http://" + bind, GIT_CEILING_DIRECTORIES=str(base))
    cmd = [binary, "serve", "--transport", "http", "--bind", bind, "--enable-api", "--no-watcher",
           "--workspace", "default", "--project", "p0", "--mcp-tool-profile", "full"]
    version = subprocess.check_output([binary, "--version"], cwd=cwd, env=env,
                                      stderr=subprocess.DEVNULL, timeout=10, text=True)
    require("3.7.4" in version.split(), "expected ai-memory 3.7.4")
    print(cwd.name, "ai-memory version=3.7.4")
    with subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as child:
        try:
            deadline = time.monotonic() + 20
            while True:
                require(child.poll() is None, "ai-memory serve exited during startup")
                try:
                    with socket.create_connection(addr, timeout=0.25):
                        break
                except OSError:
                    require(time.monotonic() < deadline, "ai-memory startup timeout")
                    time.sleep(0.1)
            yield env
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()


def verified_windows_binary(base, archive, expected):
    """The upstream Windows release publishes a digest for the ZIP, not the EXE."""
    with archive.open("rb") as raw:
        digest = hashlib.file_digest(raw, "sha256").hexdigest()
        require(secrets.compare_digest(digest, expected.lower()), "ai-memory ZIP SHA-256 mismatch")
        raw.seek(0)
        with zipfile.ZipFile(raw) as release:
            members = [m for m in release.infolist() if m.filename == "ai-memory.exe"]
            require(len(members) == 1, "expected one root ai-memory.exe")
            binary = base / "ai-memory.exe"
            with release.open(members[0]) as source, binary.open("xb") as target:
                shutil.copyfileobj(source, target)
    print("ai-memory ZIP sha256", digest)
    return binary


def exercise_product(base, binary, expected, *, archive=False):
    if archive:
        binary = verified_windows_binary(base, binary, expected)
    binary = binary.resolve(strict=True)
    require(binary.is_file(), "expected an executable file")
    with binary.open("rb") as source:
        actual = hashlib.file_digest(source, "sha256").hexdigest()
    if not archive:
        require(secrets.compare_digest(actual, expected.lower()), "ai-memory binary SHA-256 mismatch")
    print("ai-memory sha256", actual)
    a, b = base / "A", base / "B"
    a.mkdir()
    b.mkdir()
    driver = Path(__file__).with_name("product.mjs").resolve()
    interrupted = []

    def observe_phase(label, action):
        try:
            result = action()
        except (RuntimeError, subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError):
            interrupted.append(label)
            print(label, "INTERRUPTED", flush=True)
            return None
        observations = {k: v for k, v in result.items() if k != "ids"}
        print(label, json.dumps(observations, sort_keys=True), flush=True)
        return result

    def call(cwd, env, phase, payload):
        result = subprocess.run(["node", driver, phase], cwd=cwd, env=env,
                                input=json.dumps(payload).encode(), capture_output=True, timeout=45)
        require(result.returncode == 0, "ai-memory MCP interrupted at " + phase)
        return json.loads(result.stdout)

    def check_diff(env):
        diff = subprocess.run([binary, "check-diff", "--base", "HEAD", "--json",
                               "--workspace", "default", "--project", "p0"],
                              cwd=a, env=env, capture_output=True, timeout=20)
        require(diff.returncode == 0, "check-diff interrupted")
        data = json.loads(diff.stdout)
        pages = [m for m in data["matches"] if m["path"] == "notes/p0.md"]
        return {"cache_changed": "cache.cjs" in data["changed_files"],
                "page_matched": bool(pages),
                "source_matched": any("cache.cjs" in m["matched_source_files"] for m in pages)}

    with ExitStack() as stack:
        env = None

        def observe(code, _digest):
            nonlocal env
            if env is None:
                env = stack.enter_context(server(binary, base, a))
                head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=a, env=env,
                                               text=True).strip()
                observe_phase("A page", lambda: call(a, env, "write", {"head": head}))
            observe_phase("check-diff E1" if code else "check-diff E2", lambda: check_diff(env))

        summary = exercise_git(a, observe)
        result = observe_phase("handoffs", lambda: call(a, env, "handoffs", {"summary": summary}))
        if result:
            payload = {"ids": result["ids"], "summary": summary}
            cancel = observe_phase("cancel", lambda: call(a, env, "cancel", payload))
            if cancel and cancel["cancelled"]:
                observe_phase("repeat cancel", lambda: call(a, env, "cancel", payload))
            else:
                print("repeat cancel NOT_RUN")
            observe_phase("reopen", lambda: call(a, env, "reopen", payload))
        else:
            print("cancel, repeat cancel, reopen NOT_RUN")
    with server(binary, base, b) as env:
        observe_phase("B manual claim only", lambda: call(b, env, "receiver", {}))
    require(not interrupted, "ai-memory interrupted: " + ", ".join(interrupted))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--moonmem", action="store_true", help="also run built Moonshot Memory CLI")
    product = parser.add_mutually_exclusive_group()
    product.add_argument("--ai-memory", type=Path, help="ai-memory 3.7.4 executable")
    product.add_argument("--ai-memory-zip", type=Path, help="official Windows x86_64 ZIP for 3.7.4")
    parser.add_argument("--sha256", help="trusted SHA-256 of the specified EXE or ZIP")
    args = parser.parse_args()
    artifact = args.ai_memory or args.ai_memory_zip
    if (artifact is None) != (args.sha256 is None) or args.sha256 == "":
        parser.error("provide one ai-memory artifact and its trusted --sha256 together")
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
        exercise_sql(exercise_git(Path(temp)))
    missing_evidence()
    if args.moonmem:
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            exercise_moonmem(Path(temp))
    if artifact:
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            exercise_product(Path(temp), artifact, args.sha256, archive=bool(args.ai_memory_zip))
    else:
        print("ai-memory product cases=NOT_RUN (0/5 executed)")
