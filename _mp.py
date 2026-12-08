from pathlib import Path

path = Path('index.html')
text = path.read_text(encoding='utf-8')

old_pose = 'const artPose=a===ie?window.mygoWotagei?.pose(t*1000,e.x,g,y):null;'
new_pose = ('const artPose=a===ie?window.mygoWotagei?.pose(t*1000,e.x,g,y):'
            '(a.userData&&a.userData.wotPid?window.mygoWotagei?.peerPose?.(a.userData.wotPid,e.x,g,y,t*1000):null);')
print('pose', text.count(old_pose))
text = text.replace(old_pose, new_pose, 1)

old_zi = 'ea(t,s,c.rig)'
new_zi = '(c.rig.userData.wotPid=c.pid,ea(t,s,c.rig))'
print('zi', text.count(old_zi))
text = text.replace(old_zi, new_zi, 1)

old_peer = 'const peer=u.peers.get(act.f);'
new_peer = 'const peer=u.peers.get(act.f);window.mygoWotagei?.peerAct?.(act.f,act.k,act);'
print('peer', text.count(old_peer))
text = text.replace(old_peer, new_peer, 1)

path.write_text(text, encoding='utf-8')
print('ok')
