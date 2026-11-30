"""Assertions over the request bodies the mock recorded. Usage: check.py <reqdir> <model> <expect: edit|patch>."""
import json, sys
from pathlib import Path
reqdir, model, expect = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
bodies = [json.loads(p.read_text())['json'] for p in sorted(reqdir.glob('req_*.json'))]
bodies = [b for b in bodies if b.get('model') == model and b.get('tools')]
assert bodies, f'no tool-bearing request for {model}'
fails = []
for b in bodies:
    tools = {t['function']['name']: t['function'] for t in b['tools']}
    system = ' '.join(m['content'] if isinstance(m['content'], str) else json.dumps(m['content'])
                      for m in b['messages'] if m['role'] == 'system')
    if expect == 'edit':
        edit = tools.get('edit')
        if not edit: fails.append('edit missing')
        elif sorted(edit['parameters']['properties']) != ['edits', 'path']: fails.append(f'edit schema {edit["parameters"]}')
        if 'patch' in tools: fails.append('patch offered to a non-GPT model')
        if 'oldString' in system: fails.append('stock oldString guidance still in system prompt')
        if 'edits[].oldText must exactly' not in system: fails.append('multi-edit guidance missing')
    else:
        if 'edit' in tools: fails.append('edit offered to a GPT model')
        if 'patch' not in tools: fails.append('patch missing for a GPT model')
print(f'{model}: {len(bodies)} request(s), tools of last: {sorted(tools)}')
if fails: sys.exit('FAIL ' + '; '.join(sorted(set(fails))))
print(f'{model}: OK ({expect})')
