"""Audit completed grade files against per-test reports, without executing patches."""
import ast
from functools import cache
import hashlib
import json
from pathlib import Path
import re
import runpy
import sys

import duckdb

fe, *folders = (Path(arg).resolve() for arg in sys.argv[1:])
data = fe / 'SWEContextBench_Related.parquet'
if hashlib.sha256(data.read_bytes()).hexdigest() != '394ce86dbf8e5b7471264625ad4879d70c676a5b43dd16e4d7416592547c8892':
    raise ValueError('unexpected Related dataset')
registry = runpy.run_path(str(Path(__file__).with_name('harness.py')))


@cache
def partition(instance):
    [(fail, keep)] = duckdb.execute(
        'select FAIL_TO_PASS, PASS_TO_PASS from read_parquet(?) where instance_id=?',
        [str(data), instance]).fetchall()
    fail, keep = map(ast.literal_eval, (fail, keep))
    if instance == 'pylint-dev__pylint-6964':
        # Match isolated.py's one checkout-dependent pytest parameter.
        keep = [re.sub(r'/private/[^[]+?/repo/tests/mymodule\.py', '/tmp/repo/tests/mymodule.py', n)
                if '::test_stdin[' in n else n for n in keep]
    if not fail or not keep or len(fail + keep) != len(set(fail + keep)):
        raise ValueError('invalid partition')
    return {group: {hashlib.sha256(n.encode()).hexdigest() for n in names}
            for group, names in [('change', fail), ('preserve', keep)]}


def audit(grade):
    instance, label = grade['instance'], grade['report']
    sub = registry['HARNESS'][instance][0]
    if instance in registry['EXPANDED']:
        sub = 'swe17/' + instance
    if not re.fullmatch('grade-[0-9a-f]{32}', label):
        raise ValueError('unexpected report label')
    records = json.loads((fe / 'repair' / sub / (label + '.json')).read_bytes())['records']
    groups = partition(instance)
    if set(records) != groups['change'] | groups['preserve']:
        raise ValueError(instance + ' test ID mismatch')
    states = ['pass', 'failure', 'error', 'skipped']
    if not set(records.values()).issubset(states):
        raise ValueError('unknown outcome')
    summary = {g: {s: sum(records[k] == s for k in keys) for s in states} for g, keys in groups.items()}
    if grade['summary'] != summary or grade['resolved'] != all(v == 'pass' for v in records.values()):
        raise ValueError(instance + ' outcome mismatch')
    return len(records)


seen = set()
for folder in folders:
    files = sorted(folder.glob('*-grade.json')) if (folder / 'results.jsonl').exists() else sorted(folder.glob('*.json'))
    if not files:
        raise ValueError('no grade files')
    count = 0
    for file in files:
        grade = json.loads(file.read_bytes())
        if grade['status'] != 'graded' or grade['report'] in seen:
            raise ValueError('missing or repeated report: ' + file.name)
        count += audit(grade)
        seen.add(grade['report'])
    print(folder.name, len(files), 'reports', count, 'test observations')
