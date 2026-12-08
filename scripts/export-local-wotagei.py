"""Export manually selected, individual takes for the loopback-only web preview."""
import argparse
import json
from pathlib import Path

import numpy as np

def export_one(entry, sources):
    with np.load(sources / entry['track_file']) as track:
        pose, fps = track['kp'], int(track['fps'])
        if pose.ndim == 4:
            pose = pose[entry['track_index']]
        else:
            assert entry['track_index'] == 0
        first, last = entry['start_frame'], entry['end_frame_inclusive']
        if fps != entry['pose_fps'] or not 0 <= first < last < len(pose):
            raise ValueError(f'Invalid manual range for {entry["technique"]}')
        pose = pose[first:last+1, 5:17].copy()
    score = 2.0 if entry['candidate_id'] in ('valkyrie', 'shuriken') else .35
    xy = pose[..., :2].astype(float)
    valid = np.isfinite(xy).all(axis=-1) & (pose[..., 2] >= score)
    anchors = valid[:, [0, 1, 6, 7]].all(axis=1)
    shoulders, hips = xy[:, :2].mean(axis=1), xy[:, 6:8].mean(axis=1)
    torso = np.linalg.norm(shoulders-hips, axis=1)
    anchors &= (torso > 1)
    if anchors.mean() < .75:
        raise ValueError(f'Insufficient torso anchors for {entry["technique"]}')
    t = np.arange(len(xy))
    center = np.column_stack([np.interp(t, t[anchors], hips[anchors,axis]) for axis in range(2)])
    normalized = (xy - center[:, None, :]) / np.median(torso[anchors])
    max_gap = 0
    filled = 0
    for joint in range(12):
        seen = t[valid[:,joint]]
        if not len(seen):
            raise ValueError(f'Missing joint {joint} in {entry["technique"]}')
        for a,b in np.flatnonzero(np.diff(np.r_[False,~valid[:,joint],False])).reshape(-1,2):
            max_gap = max(max_gap,b-a)
            if b-a > 5:
                raise ValueError(f'Long gap ({b-a}) in {entry["technique"]}, joint {joint}, source frame {first+a}')
        filled += int((~valid[:,joint]).sum())
        for axis in range(2):
            # Keep every observed sample. Bridge only short low-confidence runs.
            missing = ~valid[:,joint]
            normalized[missing,joint,axis] = np.interp(t[missing],seen,normalized[seen,joint,axis])
    motion = {'label':entry['technique'],'beats':entry['beats'],'reviewed':True,
              'frames':normalized.round(4).tolist()}
    if entry.get('root'):
        motion['root'] = entry['root']
    return motion, (len(xy),filled,int(max_gap))

def main():
    site=Path(__file__).resolve().parents[1]
    base=site.parent/'wotagei'/'out_play'/'daylight_pose_review'
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--selection',type=Path,default=base/'mygo_local_selection.json')
    parser.add_argument('--output',type=Path,default=site/'assets'/'wotagei-local-poses.json')
    parser.add_argument('--carry',nargs='*',default=['近藤天音蛇','魔境之舞'],
                        help='Reuse these already-exported skeletons from the public asset.')
    parser.add_argument('--carry-source',type=Path,default=site/'assets'/'wotagei-poses.json')
    args=parser.parse_args()
    techniques={}
    for entry in json.loads(args.selection.read_text(encoding='utf-8-sig')):
        motion,details=export_one(entry,args.selection.parent)
        techniques['extra-'+entry['technique']]=motion
        print(entry['technique'],entry['beats'],details)
    if args.carry:
        source=json.loads(args.carry_source.read_text(encoding='utf-8'))['techniques']
        for name in args.carry:
            key='extra-'+name
            if key not in source:
                raise KeyError(f'{name} not found in {args.carry_source}')
            entry=source[key]
            if key in techniques:
                continue
            techniques[key]={'label':name,'beats':entry['beats'],'reviewed':True,'frames':entry['frames']}
            print(name,entry['beats'],'carried over')
    args.output.write_text(json.dumps({'techniques':techniques},ensure_ascii=False,separators=(',',':'),allow_nan=False)+'\n',encoding='utf-8')


if __name__=='__main__':
    main()
