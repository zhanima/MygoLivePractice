"""Export the two extra techniques for the fork preview (feat/oad-grab).

Reuses the exact normalisation from scripts/export-local-wotagei.py:
  * keypoints 5:17 (12 body joints), valkyrie confidence threshold 2.0
  * subtract the per-frame hip centre, divide by the median torso length
  * bridge short low-confidence runs, raise on gaps longer than 5 frames

Source: wotagei/out_play/daylight_pose_review/valkyrie_polished_rtmw_tracks.npz (12 fps)

OAD (帧 323–367, 45 帧; 331–339 is the repaired section) is exported once and
split into four 2-beat slices so the UI button can advance one slice per press:
  A 左 = 0–8, B 右 = 8–16, C 左 = 16–25, D 右 = 25–35 (relative frames)
草拟马我抢不到包 = 帧 655–661 (7 帧, B 段), one 2-beat hit per press.

Usage:
  python scripts/export-fork-oad.py            # merge into assets/wotagei-extra-poses.json
  python scripts/export-fork-oad.py --dry-run  # only print frame counts
"""
import argparse
import json
from pathlib import Path

import numpy as np

SCORE = 2.0  # valkyrie
TRACK = 'valkyrie_polished_rtmw_tracks.npz'
OAD = (323, 367)
OAD_SLICES = [
    ('extra-oad-l1', 'OAD 左', 0, 8),
    ('extra-oad-r1', 'OAD 右', 8, 16),
    ('extra-oad-l2', 'OAD 左', 16, 25),
    ('extra-oad-r2', 'OAD 右', 25, 35),
]
GRAB = ('extra-抢不到包', '草拟马我抢不到包', 655, 661)


def export_one(pose, first, last, name):
    """Same maths as export-local-wotagei.py, inclusive frame range."""
    if not 0 <= first < last < len(pose):
        raise ValueError(f'Invalid range for {name}')
    xy = pose[first:last + 1, 5:17, :2].astype(float)
    score = pose[first:last + 1, 5:17, 2]
    valid = np.isfinite(xy).all(axis=-1) & (score >= SCORE)
    anchors = valid[:, [0, 1, 6, 7]].all(axis=1)
    shoulders, hips = xy[:, :2].mean(axis=1), xy[:, 6:8].mean(axis=1)
    torso = np.linalg.norm(shoulders - hips, axis=1)
    anchors &= (torso > 1)
    if anchors.mean() < .75:
        raise ValueError(f'Insufficient torso anchors for {name}')
    t = np.arange(len(xy))
    center = np.column_stack([np.interp(t, t[anchors], hips[anchors, axis]) for axis in range(2)])
    normalized = (xy - center[:, None, :]) / np.median(torso[anchors])
    max_gap = 0
    filled = 0
    for joint in range(12):
        seen = t[valid[:, joint]]
        if not len(seen):
            raise ValueError(f'Missing joint {joint} in {name}')
        for a, b in np.flatnonzero(np.diff(np.r_[False, ~valid[:, joint], False])).reshape(-1, 2):
            max_gap = max(max_gap, b - a)
            if b - a > 5:
                raise ValueError(f'Long gap ({b-a}) in {name}, joint {joint}, source frame {first+a}')
        filled += int((~valid[:, joint]).sum())
        for axis in range(2):
            missing = ~valid[:, joint]
            normalized[missing, joint, axis] = np.interp(
                t[missing], seen, normalized[seen, joint, axis])
    return normalized.round(4).tolist(), (len(xy), filled, int(max_gap))


def motion(label, beats, frames):
    return {'label': label, 'beats': beats, 'reviewed': True, 'frames': frames}


def main():
    site = Path(__file__).resolve().parents[1]
    track_path = site.parent / 'wotagei' / 'out_play' / 'daylight_pose_review' / TRACK
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=site / 'assets' / 'wotagei-extra-poses.json')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()

    with np.load(track_path) as track:
        pose, fps = track['kp'], int(track['fps'])
        if pose.ndim == 4:
            pose = pose[0]
    if fps != 12:
        raise ValueError(f'Unexpected fps {fps}')

    oad, details = export_one(pose, *OAD, 'OAD')
    print('OAD full', OAD, details, 'frames', len(oad))
    techniques = {}
    for key, label, first, last in OAD_SLICES:
        techniques[key] = motion(label, 2, oad[first:last + 1])
        print(key, label, 'relative', first, last, 'frames', len(techniques[key]['frames']))
    grab, details = export_one(pose, *GRAB[2:], GRAB[0])
    techniques[GRAB[0]] = motion(GRAB[1], 2, grab)
    print(GRAB[0], GRAB[1], 'frames', len(grab), details)

    if args.dry_run:
        return
    data = json.loads(args.output.read_text(encoding='utf-8'))
    existing = data['techniques']
    for key, value in techniques.items():
        if key in existing:
            raise SystemExit(f'{key} already exists in {args.output}')
        existing[key] = value
    args.output.write_text(
        json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n',
        encoding='utf-8')
    print('wrote', args.output, 'techniques', len(existing))


if __name__ == '__main__':
    main()
