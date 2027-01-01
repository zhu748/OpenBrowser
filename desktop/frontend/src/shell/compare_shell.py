#!/usr/bin/env python3
"""Compare same-size authorized legacy and candidate PNG captures.

Reports raw region statistics, including intentional preview differences.
Never resizes input, hides mismatched pixels, or declares a pass.
The 1448x960 boxes are the measured legacy workbench content viewport.
"""
from argparse import ArgumentParser
from hashlib import sha256
from json import dumps
from pathlib import Path
from PIL import Image, ImageChops
import math

REGIONS = {
    "full": (0, 0, 1448, 960),
    "sidebar": (0, 0, 220, 960),
    "brand_create": (0, 0, 220, 102),
    "nav": (0, 102, 220, 810),
    "usage": (0, 810, 220, 960),
    "header": (220, 0, 1448, 54),
    "content": (220, 54, 1432, 944),
}
ANCHORS = [(0, 0), (50, 56), (190, 310), (230, 60), (220, 100), (1431, 943), (1447, 959)]

def metrics(a, b):
    diff = ImageChops.difference(a, b)
    histogram = diff.histogram()
    pixels = a.width * a.height
    absolute = sum((i % 256) * n for i, n in enumerate(histogram))
    squared = sum((i % 256) ** 2 * n for i, n in enumerate(histogram))
    r, g, b = diff.split()
    high = ImageChops.lighter(ImageChops.lighter(r, g), b)
    changed = high.point(lambda value: 255 if value > 8 else 0).histogram()[255]
    return {
        "pixels": pixels,
        "mean_abs_rgb_0_255": round(absolute / (pixels * 3), 4),
        "rmse_rgb_0_255": round(math.sqrt(squared / (pixels * 3)), 4),
        "fraction_any_channel_over_8": round(changed / pixels, 6),
    }

def main():
    p = ArgumentParser()
    p.add_argument("legacy", type=Path)
    p.add_argument("candidate", type=Path)
    args = p.parse_args()
    with Image.open(args.legacy) as before, Image.open(args.candidate) as after:
        if before.format != "PNG" or after.format != "PNG":
            p.error("Both inputs must be PNG screenshots")
        if before.size != (1448, 960) or after.size != before.size:
            p.error("Capture the same 1448x960 content viewport; no implicit resizing")
        a, b = before.convert("RGB"), after.convert("RGB")
        report = {
            "legacy_sha256": sha256(args.legacy.read_bytes()).hexdigest(),
            "candidate_sha256": sha256(args.candidate.read_bytes()).hexdigest(),
            "size": list(a.size),
            "regions": {name: metrics(a.crop(box), b.crop(box)) for name, box in REGIONS.items()},
            "anchors": [{"xy": list(xy), "legacy": a.getpixel(xy), "candidate": b.getpixel(xy)} for xy in ANCHORS],
            "note": "Raw differences include unavailable preview functions, live-location exclusion, fonts and native rendering. No automatic visual acceptance is asserted.",
        }
        print(dumps(report, indent=2))

if __name__ == "__main__":
    main()
