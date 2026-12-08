"""Promote the loopback preview poses into the committed extra-technique asset.

The page loads assets/wotagei-extra-poses.json on every host and overlays the
gitignored assets/wotagei-local-poses.json only on localhost, so a promotion is
an explicit copy step instead of publishing every local experiment.
"""
import json
from pathlib import Path

site = Path(__file__).resolve().parents[1]
source = site / 'assets' / 'wotagei-local-poses.json'
target = site / 'assets' / 'wotagei-extra-poses.json'

data = json.loads(source.read_text(encoding='utf-8'))
techniques = data['techniques']
for name, motion in techniques.items():
    frames = motion['frames']
    assert frames and all(len(frame) == 12 for frame in frames), name
    assert motion['beats'] > 0, name
target.write_text(json.dumps({'techniques': techniques}, ensure_ascii=False,
                             separators=(',', ':'), allow_nan=False) + '\n', encoding='utf-8')
print(len(techniques), 'techniques ->', target, target.stat().st_size, 'bytes')
