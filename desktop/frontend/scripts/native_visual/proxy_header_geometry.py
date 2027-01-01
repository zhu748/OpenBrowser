"""Measure only the proxy table header band in two verified native ZIPs.

Usage: python proxy_header_geometry.py LEGACY.zip PREVIEW.zip
Requires Pillow, matching the native visual harness. No screenshots written.
"""
import argparse
from collections import Counter
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from zipfile import ZipFile

from PIL import Image


def measure(path, legacy):
    with ZipFile(path) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        viewport = ([manifest["viewport"]["width"], manifest["viewport"]["height"]] if legacy
                    else manifest["contentPixels"])
        if viewport != [1448, 960] or manifest["locale"] != "zh-CN":
            raise ValueError("Expected matching 1448x960, zh-CN native captures")
        if not legacy and (manifest["scale"] != 1 or manifest["dirtyCheckout"] or
                           manifest["errors"] or manifest["cleanupErrors"]):
            raise ValueError("Preview capture must be clean and error-free")
        result = {}
        for theme in ("light", "dark"):
            page = next(p for p in manifest["pages"] if p["theme"] == theme and
                        p.get("route" if legacy else "section") == ("/agent" if legacy else "proxies"))
            data = archive.read(page["file"])
            if sha256(data).hexdigest() != page["sha256"]:
                raise ValueError("Screenshot digest mismatch")
            image = Image.open(BytesIO(data)).convert("RGB")
            if image.size != (1448, 960):
                raise ValueError("Unexpected screenshot dimensions")
            if theme == "dark":
                color = (41, 48, 56)
            else:
                color = (241, 245, 248) if legacy else (239, 244, 247)
            # Measure a solid band over 70% of a broad interior row, tolerant
            # of glyphs/antialiasing. Exclude sidebar, scrollbars, illustration.
            ys = []
            for y in range(95, 150):
                counts = Counter(image.getpixel((x, y)) for x in range(230, 1421))
                if counts[color] >= 840:
                    ys.append(y)
            if not ys or ys != list(range(ys[0], ys[-1] + 1)):
                raise ValueError("Header band missing or discontinuous")
            result[theme] = {
                "pngSha256": page["sha256"],
                "firstY": ys[0], "lastY": ys[-1], "height": len(ys),
            }
        return {"commit": manifest["commit"], "platform": manifest["platform"], "headers": result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("legacy", type=Path)
    parser.add_argument("preview", type=Path)
    args = parser.parse_args()
    old, new = measure(args.legacy, True), measure(args.preview, False)
    if old["platform"] != new["platform"]:
        raise ValueError("Compare same-platform captures only")
    print(json.dumps({"legacy": old, "preview": new, "deltaPx": {
        theme: new["headers"][theme]["height"] - old["headers"][theme]["height"]
        for theme in ("light", "dark")
    }}, indent=2))


if __name__ == "__main__":
    main()
