"""Inline core.js, dreem.js and ui.js into shell.html -> ../docs/index.html (one self-contained file)."""
import os
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'docs', 'index.html')

def read(name):
    with open(os.path.join(HERE, name), encoding='utf-8') as f:
        return f.read()

shell, core, dreem, ui = read('shell.html'), read('core.js'), read('dreem.js'), read('ui.js')
for name, code in (('core.js', core), ('dreem.js', dreem), ('ui.js', ui)):
    if '</script' in code.lower():
        raise SystemExit(f'{name} contains </script> and cannot be inlined')
for ph in ('/*__CORE__*/', '/*__DREEM__*/', '/*__UI__*/'):
    if shell.count(ph) != 1:
        raise SystemExit(f'placeholder {ph} must appear exactly once in shell.html')
# str.replace with a function-free literal: code may contain backslashes or $ that must stay untouched
html = shell.replace('/*__CORE__*/', core).replace('/*__DREEM__*/', dreem).replace('/*__UI__*/', ui)
os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, 'w', encoding='utf-8', newline='') as f:
    f.write(html)
print(f'wrote {os.path.normpath(OUT)} ({len(html):,} bytes)')
