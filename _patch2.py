from pathlib import Path

path = Path('index.html')
text = path.read_text(encoding='utf-8')

arm_before = 'Jn.set(w*(.7-.3*_kg),-1+.6*_kg,.25+.55*_kg),Kn(l.S,l.idle,.35,.34,Jn,l.E,l.W),'
arm_after = ('Jn.set(w*(.7-.3*_kg),-1+.6*_kg,.25+.55*_kg),artPose?(l.S.set(...artPose.points[w<0?0:1]),'
             'l.E.set(...artPose.points[w<0?2:3]),l.W.set(...artPose.points[w<0?4:5])):Kn(l.S,l.idle,.35,.34,Jn,l.E,l.W),')
print('arm anchor', text.count(arm_before))
text = text.replace(arm_before, arm_after, 1)

for before, after in [
    ('hiShow=!R&&', 'hiShow=!artPose&&!R&&'),
    ('swShow=!R&&', 'swShow=!artPose&&!R&&'),
    ('fShow=w>0&&!R&&', 'fShow=!artPose&&w>0&&!R&&'),
    ('uShow=!R&&', 'uShow=!artPose&&!R&&'),
]:
    print(before, text.count(before))
    text = text.replace(before, after, 1)

path.write_text(text, encoding='utf-8')
print('done')
