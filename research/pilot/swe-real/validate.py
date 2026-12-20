# Grader self-check before any model run: an untouched workspace is no_edit and the
# gold source patch applied to a fresh workspace resolves the task.
#   venv/Scripts/python.exe -I validate.py <functional-eval> <scratch> [instance...]
import duckdb as d, json, pathlib, subprocess, sys

fe, scratch, *only = sys.argv[1:]
here = pathlib.Path(__file__).resolve().parent
py = sys.executable
d.execute(f"create view Related as select * from '{pathlib.Path(fe, 'SWEContextBench_Related.parquet').as_posix()}'")
names = only or ['sympy__sympy-16342', 'django__django-29129', 'pylint-dev__pylint-6964']
for i in names:
    (patch,) = d.execute('select patch from Related where instance_id=?', [i]).fetchone()
    for case in ('untouched', 'gold'):
        ws = pathlib.Path(scratch, i + '-' + case).resolve()
        h = [py, '-I', str(here / 'harness.py')]
        subprocess.run(h + ['extract', str(pathlib.Path(fe, 'repair')), i, str(ws)], check=True)
        if case == 'gold':
            subprocess.run(['git', '-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', '-'],
                           input=patch.encode(), cwd=ws, check=True)
        out = ws.with_suffix('.json')
        subprocess.run(h + ['grade', str(pathlib.Path(fe, 'repair')), i, str(ws), 'swe-real-validate', str(out)], check=True)
        r = json.loads(out.read_text())
        print(i, case, r['status'], r['resolved'], r.get('summary'), flush=True)
