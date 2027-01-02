"""Strict content-only screenshot evidence, shared by collection and offline comparison."""
import hashlib
import json
import re
import tempfile
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

SIZE = (1448, 960)
THEMES = ("light", "dark")
# Appearance is new in the preview; there is NO corresponding legacy full-page capture.
PAGES = {
    "kernels": ("/kernels", ("内核管理",), "尚无可用内核。请下载内核，或选择本地可执行文件。"),
    "profiles": ("/browser/list", ("窗口管理", "环境管理"), "暂无窗口"),
    "groups": ("/projects/list", ("项目管理", "分组管理"), "暂无项目"),
    "appearance": (None, ("外观设置",), "重新读取"),
}
OPTIONAL_PAGES = {
    "proxies": ("/agent", ("代理 IP",), "暂无代理 IP"),
    "extensions": ("/extensions", ("扩展中心",), "尚未导入本地扩展。"),
    "migration": (None, ("迁移预演",), "旧版数据迁移预检"),
    "accounts": ("/account/list", ("平台账号",), "暂无平台账号"),
    "windowtemplates": ("/templates", ("窗口模板",), "暂无模板"),
    # Read-only loopback preview intentionally has different semantics than legacy /api-keys.
    "localapi": (None, ("API & AI MCP",), "已关闭"),
    "sync": (None, ("窗口同步",), "开始同步"),
    "agent": (None, ("AI Agent",), "AI"),
    "templates": (None, ("模板商城",), "模板商城"),
    "tasks": (None, ("任务管理",), "任务管理"),
    "myTemplates": (None, ("我的模板",), "我的模板"),
    "skills": (None, ("Skill 管理",), "Skill"),
}


def capture_pages(include_proxies=False, include_extension_migration=False, include_catalogs=False, include_local_api=False, include_automation=False):
    pages = dict(PAGES)
    if include_proxies:
        pages["proxies"] = OPTIONAL_PAGES["proxies"]
    if include_extension_migration:
        pages.update((name, OPTIONAL_PAGES[name]) for name in ("extensions", "migration"))
    if include_catalogs:
        pages.update((name, OPTIONAL_PAGES[name]) for name in ("accounts", "windowtemplates"))
    if include_local_api:
        pages["localapi"] = OPTIONAL_PAGES["localapi"]
    if include_automation:
        pages.update((name, OPTIONAL_PAGES[name]) for name in ("sync", "agent", "templates", "tasks", "myTemplates", "skills"))
    return pages


SCHEMA = "ob-native-content-v1"
BASE_COMMIT = "229d6b4c08a5bb81076f5db9eed0b0a7a3cd207d"


BASE_MANIFEST_SHA256 = {
    "linux":"6e6d589eb03d8168661a327a90d756dcf4c238c2cf1ee511b368f019e0a4424f",
    "win32":"1a51f1cc749b825ba437b86b076dd1652d1c2e87c1a0122720aa5a0b9e148393",
}


def digest(path):
    # Python 3.10 (Ubuntu 22.04's native interpreter) lacks file_digest.
    # Stream the same standard SHA-256 in bounded chunks on every platform.
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def write_report(path, report):
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, prefix=".report-", delete=False) as f:
        json.dump(report, f, indent=2, ensure_ascii=False)
        f.write("\n")
    Path(f.name).replace(path)


def parse_viewport(value):
    if not re.fullmatch(r"[0-9]{3,4}x[0-9]{3,4}", value):
        raise ValueError("viewport must be WIDTHxHEIGHT")
    w,h = map(int, value.split("x"))
    if not (960 <= w <= 4096 and 640 <= h <= 2160):
        raise ValueError("viewport outside supported native size range")
    return (w,h)


def check_image(img, theme, size=SIZE):
    if img.size != size:
        raise ValueError(f"expected {size} content, received {img.size}")
    gray = img.convert("L")
    stat = ImageStat.Stat(gray)
    median = stat.median[0]
    if stat.stddev[0] < 4 or sum(n > 0 for n in gray.histogram()) < 24:
        raise ValueError("blank or near-blank native surface")
    if (theme == "light" and median < 155) or (theme == "dark" and median > 110):
        raise ValueError(f"observed median luma {median} inconsistent with seeded {theme} preference")
    return {"medianLuma": median, "stdDevLuma": round(stat.stddev[0], 3)}


def verified_image(root, row, size=SIZE):
    name = row.get("file", "")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9-]+\.png", name):
        raise ValueError("unsafe evidence filename")
    p = root / name
    if p.is_symlink() or digest(p) != row.get("sha256"):
        raise ValueError(f"invalid image hash/link: {name}")
    with Image.open(p) as img:
        if img.format != "PNG" or img.size != size:
            raise ValueError(f"not an unscaled {size} PNG: {name}")
        return img.convert("RGB")


def unique(rows, key):
    items = {}
    for row in rows:
        k = (row[key], row["theme"])
        if k in items:
            raise ValueError(f"duplicate page: {k}")
        items[k] = row
    return items


def compare(base_dir, new_dir, *, trusted_baselines=BASE_MANIFEST_SHA256, legacy_manifest_sha256=None):
    old, new = [json.loads((p / "manifest.json").read_text(encoding="utf-8")) for p in (base_dir, new_dir)]
    size = parse_viewport(f"{old['viewport']['width']}x{old['viewport']['height']}")
    # The canonical evidence cannot be replaced by the caller. Other viewports
    # require a separately produced artifact and explicit verified byte hash.
    trusted_hash = trusted_baselines.get(old.get("platform")) if size == SIZE else legacy_manifest_sha256
    if digest(base_dir/"manifest.json") != trusted_hash:
        raise ValueError("legacy manifest is not the verified capture for this platform")
    if (new.get("schema") != SCHEMA or old.get("commit") != BASE_COMMIT
            or old.get("platform") not in ("linux", "win32") or old["platform"] != new.get("platform")
            or old.get("arch") != new.get("arch") or old.get("locale") != "zh-CN" or new.get("locale") != "zh-CN"
            or new.get("contentPixels") != list(size) or new.get("scale") != 1):
        raise ValueError("baseline revision, native platform, architecture, locale, scale or viewport mismatch")
    if old.get("error") or any("error" in r for r in old["pages"]):
        raise ValueError("legacy baseline recorded failures")
    legacy, preview = unique(old["pages"], "route"), unique(new["pages"], "section")
    sections = new.get("sections", list(PAGES))
    if sections not in [list(capture_pages(p,e,c,l)) for p in (False,True) for e in (False,True) for c in (False,True) for l in (False,True)]:
        raise ValueError("unknown or ambiguous requested section set")
    pages = capture_pages("proxies" in sections, "extensions" in sections, "accounts" in sections, "localapi" in sections)
    if any(s not in pages or t not in THEMES for s,t in preview):
        raise ValueError("unexpected native page entry outside requested section set")
    results = []
    for name, (route, _, _) in pages.items():
        for theme in THEMES:
            row = preview.get((name, theme), {})
            result = {"section": name, "theme": theme}
            try:
                if row.get("error") or row.get("marker") != pages[name][2]:
                    raise ValueError("native run failed or visible page marker was not confirmed")
                geom = row.get("geometry", {})
                rect, client = geom.get("contentInClient", []), geom.get("client", [])
                if (len(rect)!=4 or len(client)!=2 or rect[2:]!=list(size)
                        or not all(type(i) is int and i>=0 for i in [*rect,*client])
                        or rect[0]+rect[2]>client[0] or rect[1]+rect[3]>client[1]
                        or (new["platform"]=="win32" and geom.get("dpi")!=96)
                        or (new["platform"]=="linux" and geom.get("gdkScale")!=1)):
                    raise ValueError("content geometry or native scale not verified")
                b = verified_image(new_dir, row, size)
                check_image(b, theme, size)
                if route is None:
                    result.update(status="no-legacy-counterpart")
                else:
                    a = verified_image(base_dir, legacy[(route, theme)], size)
                    delta = ImageChops.difference(a, b)
                    mean = ImageStat.Stat(delta).mean
                    mx = ImageChops.lighter(ImageChops.lighter(*delta.split()[:2]), delta.split()[2])
                    n = size[0] * size[1]
                    result.update(status="measured", legacyRoute=route,
                                  meanAbsoluteChannelDifference=round(sum(mean)/3, 4),
                                  fractionMaxChannelDifferenceAbove16=round(sum(mx.histogram()[17:])/n, 6))
            except (KeyError, OSError, ValueError) as e:
                result.update(status="unverified", error=str(e))
            results.append(result)
    return {"baselineCommit": old["commit"], "baselineManifestSha256": digest(base_dir/"manifest.json"), "previewCommit": new.get("commit"),
            "platform": new["platform"], "contentPixels":list(size), "method": "unnormalized exact-size native content; diagnostics only",
            "captureErrors":new.get("errors", []), "cleanupErrors":new.get("cleanupErrors", []),
            "visualParity": "not assessed; requires human review", "pages": results}
