import re
from pathlib import Path

text = Path('index.html').read_text(encoding='utf-8')
for key in ['roomCodeIn', '__join', '__room', 'window.__']:
    print(key, text.count(key))
for m in re.finditer(r'roomCodeIn', text):
    print('---', repr(text[m.start() - 200:m.start() + 220]))
