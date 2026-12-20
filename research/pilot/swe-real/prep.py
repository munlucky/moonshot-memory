# Prepare model inputs for the real-repository paired pilot (A memory-off vs C Moonshot).
# Reads the hash-checked SWE-ContextBench parquet files from the functional-eval folder
# (argv[1]) and writes one task file per instance into argv[2]. Task files hold public
# dataset text and stay outside the repository.
#   venv/Scripts/python.exe -I prep.py <functional-eval> <out>
import duckdb as d, hashlib, json, pathlib, re, sys, ast

SHA = {'Experience': 'e10d452123257fabc604e77985e34184ad7504788106ee3ac3e7e8f621303610',
       'Related': '394ce86dbf8e5b7471264625ad4879d70c676a5b43dd16e4d7416592547c8892',
       'Relationship': 'f59b1a0fd021c6608bd185f15113cbbd26f804c20494da6d4827adb9ea70edb5'}
# Fixed before any model run: the three tasks whose grading environment Codex verified.
TASKS = ['sympy__sympy-16342', 'django__django-29129', 'pylint-dev__pylint-6964']
LIMIT = 1600

src, out = map(pathlib.Path, sys.argv[1:3])
for k, h in SHA.items():
    f = src / f'SWEContextBench_{k}.parquet'
    assert hashlib.sha256(f.read_bytes()).hexdigest() == h, k
    d.execute(f"create view {k} as select * from '{f.as_posix()}'")

def changed(patch):
    """Files and enclosing definitions touched by a unified diff (no code lines)."""
    files, where = [], []
    for line in patch.splitlines():
        if line.startswith('+++ b/'):
            files.append(line[6:])
        m = re.match(r'^@@ [^@]+ @@\s*(?:async\s+)?(?:def|class)\s+(\w+)', line)
        if m and m.group(1) not in where:
            where.append(m.group(1))
    return files, where

def memory(statement, patch, pr):
    # Prose of the past issue only: fenced and indented code is dropped, as in the
    # earlier retrieval replays. The fix is described by files and definitions only.
    text = re.sub(r'```.*?```', ' ', statement, flags=re.S)
    text = '\n'.join(l for l in text.splitlines() if not l.startswith(('    ', '\t', '>>>')))
    text = re.sub(r'\n{3,}', '\n\n', text).strip()[:LIMIT]
    files, where = changed(patch)
    return (f'Past issue fixed in {pr}.\n\n{text}\n\nThe merged fix changed: ' + ', '.join(files) +
            ('. Touched definitions: ' + ', '.join(where) if where else '') + '.')

def leaks(text, patch, test_patch, fail):
    added = {l[1:].strip() for p in (patch, test_patch) for l in p.splitlines()
             if l[:1] in '+-' and not l.startswith(('+++', '---')) and len(l[1:].strip()) > 12}
    names = {n.split('::')[-1].split('[')[0] for n in fail}
    return sorted([l for l in added if l in text] + [n for n in names if len(n) > 6 and n in text])

out.mkdir(parents=True, exist_ok=True)
for i in TASKS:
    repo, base, statement, patch, test_patch, fail, keep, created = d.execute(
        'select repo, base_commit, problem_statement, patch, test_patch, FAIL_TO_PASS, PASS_TO_PASS, created_at '
        'from Related where instance_id=?', [i]).fetchone()
    [(j, pr)] = d.execute('select experience_instance_id, experience_pr_url from Relationship where related_instance_id=?', [i]).fetchall()
    e_statement, e_patch, e_created = d.execute(
        'select problem_statement, patch, created_at from Experience where instance_id=?', [j]).fetchone()
    fail, keep = ast.literal_eval(fail), ast.literal_eval(keep)
    text = memory(e_statement, e_patch, pr)
    task = dict(instance=i, repo=repo, base=base, created=str(created), problem=statement,
                experience=dict(instance=j, pr=pr, created=str(e_created), memory=text),
                tests=dict(fail=len(fail), keep=len(keep)), leaks=leaks(text, patch, test_patch, fail))
    (out / f'{i}.json').write_text(json.dumps(task, ensure_ascii=False, indent=1), encoding='utf-8')
    print(i, 'memory', len(text), 'leaks', len(task['leaks']), 'past', j, str(e_created)[:10], 'target', str(created)[:10])
