"""Count successful Read results before the first edit, never printing raw content."""
from collections import Counter
import json
from pathlib import Path
import sys

# Retrospective diagnostic pairs only. These paths are never model inputs.
pairs = {
    'caddyserver__caddy-5930': ('caddyconfig/caddyfile/lexer.go', 'caddyconfig/caddyfile/formatter.go'),
    'matplotlib__matplotlib-22482': ('lib/matplotlib/cbook.py', 'lib/matplotlib/widgets.py'),
    'pylint-dev__pylint-6964': ('pylint/lint/pylinter.py', 'pylint/lint/expand_modules.py'),
    'sphinx-doc__sphinx-11643': ('sphinx/directives/other.py', 'sphinx/events.py'),
    'sympy__sympy-16342': ('sympy/sets/sets.py', 'sympy/sets/fancysets.py'),
}


def reads(workspace):
    pending, seen = {}, set()
    with Path(str(workspace) + '-claude.jsonl').open(encoding='utf8') as stream:
        for line in stream:
            event = json.loads(line)
            role = event.get('type')
            if role not in ('assistant', 'user'):
                continue
            for item in event['message']['content']:
                if not isinstance(item, dict):
                    continue
                if role == 'assistant' and item.get('type') == 'tool_use':
                    if item['name'] in ('Edit', 'Write'):
                        return seen
                    if item['name'] == 'Read':
                        pending[item['id']] = (workspace / item['input']['file_path']).resolve()
                if role == 'user' and item.get('type') == 'tool_result' and not item.get('is_error'):
                    path = pending.pop(item['tool_use_id'], None)
                    if path and path.is_relative_to(workspace):
                        seen.add(path.relative_to(workspace).as_posix())
    raise ValueError('missing first edit')


counts = Counter()
trials = set()
for arg in sys.argv[1:]:
    folder = Path(arg).resolve()
    for line in (folder / 'results.jsonl').read_bytes().splitlines():
        row = json.loads(line)
        name = row['instance']
        if name not in pairs or row['grade'] != 'graded':
            continue
        trial = f"r{row['repeat']}-{name}-{row['arm']}"
        if trial in trials:
            continue  # A continuation folder also lists the earlier trials.
        paths = reads(folder / trial)
        mask = ''.join('1' if p in paths else '0' for p in pairs[name])
        counts[name, mask, row['resolved']] += 1
        trials.add(trial)
for key, n in sorted(counts.items()):
    print(*key, n)
