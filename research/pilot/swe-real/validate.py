# Grader self-check before any model run: an untouched workspace is no_edit and the
# gold source patch applied to a fresh workspace resolves the task.
#   venv/Scripts/python.exe -I validate.py <functional-eval> <scratch> [instance...]
#   venv/Scripts/python.exe -I validate.py <functional-eval> --audit [expanded instance...]
import ast, duckdb as d, hashlib, json, pathlib, runpy, subprocess, sys

def verify_pair(folder, fail, keep):
    # Inspect individual test outcomes, never just the two pass counts.
    if not fail or not keep or len(set(fail + keep)) != len(fail + keep):
        raise ValueError('invalid test partition')
    for stage in ('tests', 'source'):
        report = json.loads((folder / ('probe-' + stage + '.json')).read_bytes())
        expected = {hashlib.sha256(n.encode()).hexdigest():
                    'failure' if stage == 'tests' and n in fail else 'pass' for n in fail + keep}
        if report['records'] != expected:
            raise ValueError(folder.name + ': failed control ' + stage)

fe, scratch, *only = sys.argv[1:]
here = pathlib.Path(__file__).resolve().parent
py = sys.executable
dataset = pathlib.Path(fe, 'SWEContextBench_Related.parquet')
if hashlib.sha256(dataset.read_bytes()).hexdigest() != '394ce86dbf8e5b7471264625ad4879d70c676a5b43dd16e4d7416592547c8892':
    raise ValueError('unexpected Related dataset')
harness = runpy.run_path(str(here / 'harness.py'))
expanded = harness['EXPANDED']
if set(expanded) != set(json.loads(harness['LOCK'].read_text())):
    raise ValueError('registry and lock disagree')
original = [i for i in harness['HARNESS'] if i not in expanded]
names = only or (list(expanded) if scratch == '--audit' else original)
for i in names:
    [(patch, fail, keep)] = d.execute(
        'select patch, FAIL_TO_PASS, PASS_TO_PASS from read_parquet(?) where instance_id=?', [str(dataset), i]).fetchall()
    fail, keep = ast.literal_eval(fail), ast.literal_eval(keep)
    counts = dict(change=len(fail), preserve=len(keep))
    if i in expanded:
        folder = pathlib.Path(fe, 'repair', 'swe17', i)
        harness['verify_inputs'](folder, i)
        verify_pair(folder, fail, keep)
        if scratch == '--audit':
            print(i, 'saved controls matched', counts)
            continue
    elif scratch == '--audit':
        raise ValueError('no expanded controls for ' + i)
    for case in ('untouched', 'gold'):
        ws = pathlib.Path(scratch, i + '-' + case).resolve()
        h = [py, '-I', str(here / 'harness.py')]
        subprocess.run(h + ['extract', str(pathlib.Path(fe, 'repair')), i, str(ws)], check=True)
        if case == 'gold':
            subprocess.run(['git', '-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', '-'],
                           input=patch.encode(), cwd=ws, check=True)
        out = pathlib.Path(str(ws) + '.json')
        subprocess.run(h + ['grade', str(pathlib.Path(fe, 'repair')), i, str(ws), 'swe-real-validate', str(out)], check=True)
        r = json.loads(out.read_text())
        print(i, case, r['status'], r['resolved'], r.get('summary'), flush=True)

        if case == 'untouched':
            if r['status'] != 'no_edit' or r['resolved']:
                raise RuntimeError(i + ' failed untouched control')
        elif (r['status'] != 'graded' or not r['resolved'] or r['skipped'] or
              any(not n or r['summary'][group]['pass'] != n for group, n in counts.items())):
            raise RuntimeError(i + ' failed gold control')
