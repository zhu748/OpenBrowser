"""Capture the real production-tagged preview on an isolated CI desktop (no Vite/DOM mocks)."""
import argparse
import os
import platform
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from PIL import ImageChops
from evidence import PAGES, SCHEMA, SIZE, THEMES, check_image, digest, write_report

REPO = Path(__file__).resolve().parents[4]


def git(*args):
    return subprocess.check_output(["git", "-C", str(REPO), *args], text=True, timeout=10).strip()


def binary_arch(app):
    info = subprocess.check_output(["go", "version", "-m", str(app)], text=True, timeout=10)
    match = re.search(r"^\s*build\s+GOARCH=(\w+)\s*$", info, re.M)
    if not match:
        raise RuntimeError("cannot verify architecture of preview binary")
    return {"amd64":"x64","386":"ia32"}.get(match[1], match[1])


def child_env(tmp):
    env = dict(os.environ)
    # Preserve the private test display's authentication after HOME changes on X11.
    auth = os.environ.get("XAUTHORITY", str(Path.home()/".Xauthority"))
    for name in ("home", "local", "data", "cache", "state", "work", "tmp"):
        (tmp / name).mkdir(mode=0o700)
    p = lambda name: str(tmp / name)
    env.update(HOME=p("home"), USERPROFILE=p("home"), TMP=p("tmp"), TEMP=p("tmp"), TMPDIR=p("tmp"),
               APPDATA=p("config"), LOCALAPPDATA=p("local"), XDG_CONFIG_HOME=p("config"),
               XDG_DATA_HOME=p("data"), XDG_CACHE_HOME=p("cache"), XDG_STATE_HOME=p("state"),
               WEBVIEW2_USER_DATA_FOLDER=p("webview2"), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=(
                   "--force-renderer-accessibility --disable-background-networking --disable-component-update"),
               XAUTHORITY=auth, GDK_BACKEND="x11", GDK_SCALE="1", GDK_DPI_SCALE="1", NO_AT_BRIDGE="0",
               GTK_A11Y="1", LIBGL_ALWAYS_SOFTWARE="1")
    # No inherited debugging/DevTools listeners; no URL/command accepted as a route.
    for k in ("WEBKIT_INSPECTOR_SERVER", "WEBKIT_INSPECTOR_HTTP_SERVER", "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER"):
        env.pop(k, None)
    return env


def expect(fn, description, seconds=18):
    until = time.monotonic() + seconds
    last = None
    while time.monotonic() < until:
        try:
            result = fn()
            if result:
                return result
        except Exception as e:
            last = e
        time.sleep(.35)
    raise RuntimeError(description + (": " + str(last) if last else ""))


def fit(ui):
    geom = expect(ui.geometry, "document bounds unavailable")
    for _ in range(5):
        x,y,w,h = geom["contentInClient"]
        cw,ch = geom["client"]
        if (w,h) == SIZE and x>=0 and y>=0 and x+w<=cw and y+h<=ch and geom.get("gdkScale", 1)==1:
            return geom
        if min(w,h) <= 0 or max(w,h,cw,ch)>8192:
            break
        ui.resize(SIZE[0]-w, SIZE[1]-h)
        time.sleep(.45)
        geom = ui.geometry()
    raise RuntimeError(f"cannot prove a complete unscaled document of size {SIZE}: {geom}")


def snap(ui, geom, theme):
    img = ui.image(geom)
    if list(img.size) != geom["client"]:
        raise RuntimeError("window drawable and client geometry disagree")
    x,y,w,h = geom["contentInClient"]
    frame = img.crop((x,y,x+w,y+h)).convert("RGB")
    check_image(frame, theme)
    return frame


def capture_one(ui, name, theme, out):
    _, buttons, marker = PAGES[name]
    if name == "appearance" and not ui.button(buttons):
        expect(lambda: ui.button(("本地工作区菜单",)), "workspace menu not accessible")
        expect(lambda: ui.button(("设置",)), "appearance settings menu item not accessible")
    elif name != "appearance":
        expect(lambda: ui.button(buttons), f"navigation for {name} not accessible")
    expect(lambda: ui.marker(marker), f"visible page marker not confirmed: {marker}")
    geom = fit(ui)
    # Only save stable window-owned pixels. No desktop screenshot fallback, letterboxing or resampling.
    previous = snap(ui, geom, theme)
    for _ in range(10):
        time.sleep(.35)
        if ui.geometry() != geom:
            raise RuntimeError("document moved during capture")
        frame = snap(ui, geom, theme)
        if ImageChops.difference(previous,frame).getbbox() is None:
            if not ui.marker(marker):
                raise RuntimeError("page marker disappeared")
            path = out / f"{name}-{theme}.png"
            with path.open("xb") as f:
                frame.save(f, format="PNG")
            return {"file":path.name, "sha256":digest(path), "geometry":geom,
                    "marker":marker, **check_image(frame,theme)}
        previous = frame
    raise RuntimeError("native content did not stabilize across consecutive frames")


def capture(args):
    out, app, fixture = [p.resolve() for p in (args.out, args.app, args.fixture)]
    out.mkdir(mode=0o700)  # Never overwrite or reuse an output directory.
    report = {"schema": SCHEMA, "platform":sys.platform,
              "hostMachine":platform.machine(),
              "osVersion":platform.platform(), "locale":"zh-CN","contentPixels":list(SIZE), "scale":1,
              "data":"distinct disposable empty preview for each theme; explicit preferences",
              "method":"native accessibility navigation and document bounds, owned client pixels only",
              "visualParity":"not assessed", "errors":[], "pages":[]}
    manifest = out/"manifest.json"
    write_report(manifest, report)
    try:
        if sys.platform == "linux":
            if not os.environ.get("DISPLAY") or not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
                raise RuntimeError("requires isolated Xvfb + session DBus")
            from linux_native import Native
        elif sys.platform == "win32":
            from win_native import Native
        else:
            raise RuntimeError("only Windows and Linux/X11 are supported")
        report.update(arch=binary_arch(app), commit=git("rev-parse", "HEAD"), dirtyCheckout=bool(git("status", "--porcelain")),
                      executableSha256=digest(app), fixtureSha256=digest(fixture))
        for theme in THEMES:
            try:
                with tempfile.TemporaryDirectory(prefix="ob-native-visual-") as d:
                    tmp = Path(d).resolve()
                    env = child_env(tmp)
                    subprocess.run([str(fixture), str(tmp/"config"), theme], env=env, cwd=tmp/"work", check=True, timeout=20)
                    proc = subprocess.Popen([str(app)], env=env, cwd=tmp/"work")
                    ui = None
                    try:
                        ui = Native(proc)
                        for name in PAGES:
                            row = {"section":name, "theme":theme}
                            try:
                                row.update(capture_one(ui, name, theme, out))
                            except Exception as e:
                                row["error"] = str(e)
                            report["pages"].append(row)
                            write_report(manifest, report)
                    finally:
                        try:
                            if ui and proc.poll() is None:
                                ui.close()
                            if ui:
                                proc.wait(timeout=15)
                                if proc.returncode != 0:
                                    raise RuntimeError(f"Wails exited with status {proc.returncode}")
                        finally:
                            if proc.poll() is None:
                                proc.kill()
                                proc.wait(timeout=10)
            except Exception as e:
                report["errors"].append(f"{theme}: {e}")
    except Exception as e:
        report["errors"].append(str(e))
    finally:
        seen = {(r["section"], r["theme"]) for r in report["pages"]}
        for theme in THEMES:
            for name in PAGES:
                if (name,theme) not in seen:
                    report["pages"].append({"section":name,"theme":theme,"error":"native fixture or UI unavailable; see errors"})
        write_report(manifest, report)
    failed = sum("error" in r for r in report["pages"])
    print(f"{manifest}: {len(report['pages'])-failed} captures, {failed} missing, {len(report['errors'])} run errors")
    return int(bool(report["errors"] or failed))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("app", "fixture", "out"):
        p.add_argument(name, type=Path)
    raise SystemExit(capture(p.parse_args()))
