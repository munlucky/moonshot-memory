"""Post-hoc source file controls. Never pass reference changes to the model."""
import ast, hashlib, json, subprocess, sys
from pathlib import Path
import duckdb

if sys.argv[3:] not in ([], ['--sphinx-pair']):
    raise SystemExit('usage: file-controls.py <functional-eval> <new scratch> [--sphinx-pair]')
pair = bool(sys.argv[3:])
fe, scratch = (Path(arg).resolve() for arg in sys.argv[1:3])
data = fe / 'SWEContextBench_Related.parquet'
if hashlib.sha256(data.read_bytes()).hexdigest() != '394ce86dbf8e5b7471264625ad4879d70c676a5b43dd16e4d7416592547c8892':
    raise ValueError('unexpected Related dataset')
h = [sys.executable, '-I', str(Path(__file__).with_name('harness.py'))]
repair = str(fe / 'repair')
for name in ('caddyserver__caddy-5930', 'sphinx-doc__sphinx-11643',
             'pylint-dev__pylint-6964', 'sympy__sympy-16342'):
    if pair and name != 'sphinx-doc__sphinx-11643':
        continue
    [(patch, fail, keep)] = duckdb.execute(
        'select patch, FAIL_TO_PASS, PASS_TO_PASS from read_parquet(?) where instance_id=?',
        [str(data), name]).fetchall()
    expected = {'change': len(ast.literal_eval(fail)), 'preserve': len(ast.literal_eval(keep))}
    paths = [line[6:] for line in patch.splitlines()
             if line.startswith('+++ b/') and line.endswith(('.go', '.py'))]
    if len(paths) != (1 if name == 'pylint-dev__pylint-6964' else 2):
        raise ValueError('unexpected reference paths')
    # Only Sphinx has both a second source file and documentation in the patch.
    for i, selected in enumerate([paths] if pair else [[path] for path in paths]):
        ws = scratch / f'{name}-{i}'
        output = ws.with_suffix('.json')
        if ws.exists() or output.exists():
            raise FileExistsError(ws)
        subprocess.run(h + ['extract', repair, name, str(ws)], check=True)
        subprocess.run(['git', '-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn',
                        *('--include=' + path for path in selected), '-'], input=patch.encode(), cwd=ws, check=True)
        subprocess.run(h + ['grade', repair, name, str(ws), 'file-control', str(output)], check=True)
        r = json.loads(output.read_bytes())
        if (r['status'] != 'graded' or r['changed'] != sorted(selected) or r['removed'] or r['skipped'] or
                any(sum(r['summary'][k].values()) != n for k, n in expected.items())):
            raise ValueError(f'incomplete control: {name} {selected}')
        print(name, selected, r['summary'], flush=True)
