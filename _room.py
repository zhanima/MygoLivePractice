import re
from pathlib import Path

text = Path('index.html').read_text(encoding='utf-8')
for key in ['roomCode', 'roomJoin', 'joinRoom', '__SUPA_CFG', 'room=','roomIn','roomBtn']:
    print(key, text.count(key))
i = text.find('roomCode')
print(repr(text[i - 300:i + 300]) if i >= 0 else 'none')
