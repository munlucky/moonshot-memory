# Bridge to the grading harnesses Codex verified under functional-eval/repair.
#   python -I harness.py extract <repair> <instance> <workspace>
#   python -I harness.py grade   <repair> <instance> <workspace> <label> <out.json>
# extract writes the pinned base tree (no history, no symlinks) for the model.
# grade compares the workspace with that base tree, overlays the changed source files
# on the harness tree that already holds the test patch, and runs the harness's own
# isolated container once. Changes to files the test patch owns are not applied.
import json, os, pathlib, runpy, sys, uuid, hashlib

HARNESS = {
    'sympy__sympy-16342': ('.', 'order.py', "run('ordered-base')"),
    'django__django-29129': ('django', 'run.py', "run('base')"),
    'pylint-dev__pylint-6964': ('pylint', 'isolated.py', "if __name__=='__main__':"),
}
# Only tasks that passed the paired controls are enabled. External engines and
# staged trees are checked against the reviewed digests before loading any code.
EXPANDED = {
    'matplotlib__matplotlib-22482': ('mpl', 'python', 'matplotlib'),
    'scikit-learn__scikit-learn-12622': ('sk', 'python', 'scikit'),
    'google__gson-904': ('java', 'java', 'google'),
    'sphinx-doc__sphinx-11643': ('runner', 'python', 'sphinx'),
    'pydata__xarray-7220': ('runner', 'python', 'pydata'),
    'astropy__astropy-15082': ('runner', 'python', 'astropy'),
    'caddyserver__caddy-5930': ('caddy', 'go', 'caddy'),
    'astral-sh__ruff-15997': ('rust', 'rust', 'astral'),
}
HARNESS.update(EXPANDED)
LOCK = pathlib.Path(__file__).resolve().with_name('swe17.lock.json')
IGNORED = ('.claude/', '.git/')

def base(folder):
    os.chdir(folder)
    return {k: v for k, v in runpy.run_path('tree.py')['files'].items() if v[0] != '120000'}

def verify_inputs(folder, instance):
    parent = folder.parent
    pins = json.loads(LOCK.read_text())[instance]
    for rel, digest in pins.items():
        if hashlib.sha256((parent / rel).read_bytes()).hexdigest() != digest:
            raise ValueError('grading input changed: ' + rel)

def expanded(folder, instance):
    verify_inputs(folder, instance)
    engine, method, key = EXPANDED[instance]
    parent = folder.parent
    api = runpy.run_path(str(parent / (engine + '.py')))
    source = api['g']
    meta, _, _, fail, passed = source['task'](folder)
    if meta['instance'] != instance or not fail or not passed:
        raise ValueError('invalid task')
    fs = source['load'](folder, 'tests')

    def run(label):
        if not api[method](folder, key, fs, label, fail, passed):
            raise RuntimeError('incomplete test collection or invalid exit status')

    pristine = {k: v for k, v in source['load'](folder, 'base').items() if v[0] != '120000'}
    files = json.loads((folder / 'patches.json').read_bytes())
    return pristine, dict(fs=fs, files=files, run=run, fail=fail, passed=passed)

def walk(root):
    root = pathlib.Path(root)
    for p in root.rglob('*'):
        if p.is_file() and not p.is_symlink():
            rel = p.relative_to(root).as_posix()
            if not rel.startswith(IGNORED):
                yield rel, p.read_bytes()

def main(cmd, repair, instance, workspace, *rest):
    if not __debug__:
        raise RuntimeError('grading requires Python assertions')
    workspace = pathlib.Path(workspace).resolve()
    if instance in EXPANDED:
        folder = pathlib.Path(repair, 'swe17', instance).resolve()
        pristine, g = expanded(folder, instance)
    else:
        sub, script, marker = HARNESS[instance]
        folder = pathlib.Path(repair, sub).resolve()
        pristine = base(folder)
    if cmd == 'extract':
        root = pathlib.Path(workspace)
        assert not root.exists() or not any(root.iterdir()), 'workspace must be new'
        for rel, (mode, data) in pristine.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        print(json.dumps({'files': len(pristine)}))
        return
    _, out = rest
    found = dict(walk(workspace))
    changed = sorted(k for k, v in found.items() if pristine.get(k, (None, None))[1] != v)
    removed = sorted(k for k in pristine if k not in found)
    if instance not in EXPANDED:
        g = {'__name__': 'harness', '__file__': str(folder / script)}
        text = (folder / script).read_text(encoding='utf-8')
        assert text.count(marker) == 1, marker
        exec(compile(text.split(marker)[0], script, 'exec'), g)
    owned = {x['path'] for x in g['files'] if x['kind'] == 'tests'}
    skipped = [k for k in changed + removed if k in owned]
    applied = [k for k in changed if k not in owned]
    result = dict(instance=instance, changed=applied, removed=[k for k in removed if k not in owned], skipped=skipped)
    if not applied and not result['removed']:
        result.update(status='no_edit', resolved=False)
    else:
        for k in applied:
            g['fs'][k] = (g['fs'].get(k, ('100644',))[0], found[k])
        for k in result['removed']:
            g['fs'].pop(k, None)
        # A fresh report name prevents reusing evidence from an earlier run.
        label = 'grade-' + uuid.uuid4().hex
        try:
            g['run'](label)
            report = json.loads((folder / (label + '.json')).read_text())
            s = report['summary']
            for group, names in [('change', g['fail']), ('preserve', g['passed'])]:
                if not names or sum(s[group].values()) != len(names):
                    raise ValueError('incomplete summary for ' + group)
            if len(report['records']) != len(g['fail']) + len(g['passed']):
                raise ValueError('incomplete records')
            result['report'] = label
        except Exception as e:  # collection or environment failure of the generated tree
            result.update(status='error', resolved=False, error=type(e).__name__ + ': ' + str(e)[:200])
        else:
            resolved = (s['change']['pass'] == sum(s['change'].values()) and
                        s['preserve']['pass'] == sum(s['preserve'].values()))
            result.update(status='graded', resolved=resolved, summary=s)
    pathlib.Path(out).write_text(json.dumps(result, indent=1))
    print(json.dumps({k: result[k] for k in ('status', 'resolved', 'changed', 'skipped')}))

if __name__ == '__main__':
    if sys.argv[1] == 'preflight':
        repair = pathlib.Path(sys.argv[2]).resolve()
        rows = json.load(sys.stdin)
        if not rows or len({r['instance'] for r in rows}) != len(rows):
            raise ValueError('missing or repeated task')
        for row in rows:
            name = row['instance']
            if name not in HARNESS:
                raise ValueError('unvalidated task: ' + name)
            if name in EXPANDED:
                folder = repair / 'swe17' / name
                verify_inputs(folder, name)
                if json.loads((folder / 'source.json').read_bytes())['base'] != row['base']:
                    raise ValueError('base mismatch: ' + name)
        print(len(rows))
    else:
        main(*sys.argv[1:])
