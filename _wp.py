from pathlib import Path

text = Path('index.html').read_text(encoding='utf-8')
i = text.find('wotPid')
while i >= 0:
    print('---', repr(text[i - 220:i + 120]))
    i = text.find('wotPid', i + 1)
