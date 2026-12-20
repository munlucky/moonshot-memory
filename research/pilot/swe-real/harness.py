# Bridge to the grading harnesses Codex verified under functional-eval/repair.
#   python -I harness.py extract <repair> <instance> <workspace>
#   python -I harness.py grade   <repair> <instance> <workspace> <label> <out.json>
# extract writes the pinned base tree (no history, no symlinks) for the model.
# grade compares the workspace with that base tree, overlays the changed source files
# on the harness tree that already holds the test patch, and runs the harness's own
# isolated container once. Changes to files the test patch owns are not applied.
import json, os, pathlib, runpy, shutil, sys

HARNESS = {
    'sympy__sympy-16342': ('.', 'order.py', "run('ordered-base')"),
    'django__django-29129': ('django', 'run.py', "run('base')"),
    'pylint-dev__pylint-6964': ('pylint', 'isolated.py', "if __name__=='__main__':"),
}
IGNORED = ('.claude/', '.git/')

def base(folder):
    os.chdir(folder)
    return {k: v for k, v in runpy.run_path('tree.py')['files'].items() if v[0] != '120000'}

def walk(root):
    root = pathlib.Path(root)
    for p in root.rglob('*'):
        if p.is_file() and not p.is_symlink():
            rel = p.relative_to(root).as_posix()
            if not rel.startswith(IGNORED):
                yield rel, p.read_bytes()

def main(cmd, repair, instance, workspace, *rest):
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
    label, out = rest
    found = dict(walk(workspace))
    changed = sorted(k for k, v in found.items() if pristine.get(k, (None, None))[1] != v)
    removed = sorted(k for k in pristine if k not in found)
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
        try:
            g['run'](label)
        except Exception as e:  # collection or environment failure of the generated tree
            result.update(status='error', resolved=False, error=type(e).__name__ + ': ' + str(e)[:200])
        else:
            report = json.loads(pathlib.Path(label + '.json').read_text())
            pathlib.Path(label + '.json').unlink()
            s = report['summary']
            resolved = (s['change']['pass'] == sum(s['change'].values()) and
                        s['preserve']['pass'] == sum(s['preserve'].values()))
            result.update(status='graded', resolved=resolved, summary=s)
    pathlib.Path(out).write_text(json.dumps(result, indent=1))
    print(json.dumps({k: result[k] for k in ('status', 'resolved', 'changed', 'skipped')}))

if __name__ == '__main__':
    main(*sys.argv[1:])
