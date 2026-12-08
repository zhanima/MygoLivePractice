import re
from pathlib import Path

text = Path('index.html').read_text(encoding='utf-8')
for key in ['sp=.78', 'Li=.78', 'row1Max', 'zPos=Ft+.96', 'seatX']:
    print(key, text.count(key))
i = text.find('row1Max')
print(repr(text[i - 600:i + 400]))
