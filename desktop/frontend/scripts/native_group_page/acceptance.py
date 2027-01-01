"""Short, local-only real native Wails group-page acceptance (Linux/X11)."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

# Reuse the independently validated owned native window and capture helpers.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "native_visual"))
from capture import child_env, expect, fit, git, snap
from evidence import digest, write_report
from linux_native import Native, Atspi, output
import psutil

SIZE = (1448, 960)
NAME = re.compile(r"Synthetic Project (0[1-9]|1[0-9]|2[0-7])\Z")


def store_proof(root):
    """Snapshot only this disposable seed's bounded profile metadata."""
    if root.is_symlink() or not root.is_dir():
        raise RuntimeError("owned fixture profile root unavailable")
    result = {}
    for item in root.iterdir():
        if item.is_symlink():
            raise RuntimeError("unexpected symlink in synthetic profile root")
        if item.is_dir():
            if item.name != "browser-data" or any(item.iterdir()):
                raise RuntimeError("unexpected browser data or directory")
            result[item.name] = "empty-directory"
        elif item.is_file() and item.stat().st_size <= 1024 * 1024:
            result[item.name] = {"size": item.stat().st_size, "sha256": digest(item)}
        else:
            raise RuntimeError("unexpected fixture metadata")
    if "browser-data" not in result or len(result) < 2 or len(result) > 6:
        raise RuntimeError("incomplete synthetic metadata proof")
    return result


def node_text(node):
    name = node.get_name() or ""
    if NAME.fullmatch(name) or name.startswith(("Page ", "Total ")) or name == "10 /page":
        return name
    ti = node.get_text_iface()
    if ti:
        count = Atspi.Text.get_character_count(ti)
        if 1 <= count <= 80:
            return Atspi.Text.get_text(ti, 0, count)
    return ""


def visible_names(ui):
    ui.frame.clear_cache()
    visible = []
    for n in ui._nodes():
        if not ui._visible(n):
            continue
        v = node_text(n)
        if NAME.fullmatch(v) and v not in visible:
            visible.append(v)
    return visible


def page_rows(ui, expected, number):
    visible=visible_names(ui)
    if visible != expected or not ui.marker("Total 27") or not ui.marker(f"Page {number} / 3"):
        return None
    return {"page":number, "visibleNames":visible, "visibleCount":len(visible), "total":27, "pages":3}


def field(ui):
    ui.frame.clear_cache()
    fields = [n for n in ui._nodes()
              if ui._visible(n) and n.get_name() == "Jump to page"
              and ui._role(n) in ("entry", "text")
              and n.get_state_set().contains(Atspi.StateType.ENABLED)
              and n.get_state_set().contains(Atspi.StateType.EDITABLE)]
    if len(fields) != 1:
        raise RuntimeError("unique enabled native page input unavailable")
    return fields[0]


def field_value(ui):
    n=field(ui)
    ti=n.get_text_iface()
    if not ti:
        raise RuntimeError("native page input value unavailable")
    return Atspi.Text.get_text(ti,0,Atspi.Text.get_character_count(ti))


def owned_focus(ui):
    return (int(output(["xdotool", "getactivewindow"]).strip()) == ui.xid
            and field(ui).get_state_set().contains(Atspi.StateType.FOCUSED))


def jump_to_last(ui):
    output(["xdotool","windowactivate","--sync",str(ui.xid)])
    n=field(ui)
    ci=n.get_component_iface()
    if not ci or not ci.grab_focus():
        raise RuntimeError("AT-SPI could not focus the page input")
    expect(lambda:owned_focus(ui),"owned page input not focused")
    # Native keyboard events only, after confirming the exact owned frame
    # and unique focused entry. No DOM/JS injection or external navigation.
    output(["xdotool","key","--clearmodifiers","ctrl+a"])
    expect(lambda:owned_focus(ui),"page input lost focus")
    output(["xdotool","type","--clearmodifiers","3"])
    expect(lambda:owned_focus(ui) and field_value(ui)=="3","typed page value not observed")
    output(["xdotool","key","--clearmodifiers","Return"])


def capture_step(ui, rows, number, out):
    row = expect(lambda:page_rows(ui,rows,number),f"page {number} exact row range and footer not observed")
    geom=fit(ui,SIZE)
    png=out/f"page-{number}.png"
    snap(ui,geom,"light",SIZE).save(png)
    row.update(file=png.name,sha256=digest(png),geometry=geom)
    return row


def main():
    if len(sys.argv) != 4:
        raise SystemExit("usage: acceptance.py APP FIXTURE NEW_OUTPUT")
    app,fixture,out=map(lambda x:Path(x).resolve(),sys.argv[1:])
    out.mkdir(mode=0o700)
    manifest=out/"receipt.json"
    report={"schema":"ob-native-group-page-v1","commit":git("rev-parse","HEAD"),
            "data":"27 synthetic group metadata records; zero profiles; fresh private preview",
            "locale":"en","theme":"light","viewport":list(SIZE),"network":"No browser downloads, catalog requests, external navigation or backend mocks; OS-level egress not audited.",
            "steps":{},"errors":[],"cleanupErrors":[]}
    write_report(manifest,report)
    proc=ui=tmp=None
    children=[]
    proof=None
    try:
        if sys.platform!="linux" or os.getuid()==0 or not os.environ.get("DISPLAY") or not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
            raise RuntimeError("requires disposable non-root Linux private X11/DBus session")
        if git("status","--porcelain"):
            raise RuntimeError("native source checkout not clean")
        report.update(appSha256=digest(app),fixtureSha256=digest(fixture),sourceTree=git("rev-parse","HEAD^{tree}"))
        tmp=Path(tempfile.mkdtemp(prefix="ob-native-group-page-")).resolve()
        env=child_env(tmp)
        result=subprocess.run([str(fixture),str(tmp/"config")],env=env,cwd=tmp/"work",check=True,timeout=20,capture_output=True)
        names=json.loads(result.stdout)
        if not isinstance(names,list) or len(names)!=27 or set(names)!={f"Synthetic Project {i:02d}" for i in range(1,28)}:
            raise RuntimeError("fixture name receipt invalid")
        profile_root=tmp/"config"/"OpenBrowser-Migration-Preview"/"profiles"
        proof=store_proof(profile_root)
        report["steps"]["seed"]={"groups":27,"profiles":0,"orderedNames":names,"metadataProof":proof}
        write_report(manifest,report)
        proc=subprocess.Popen([str(app)],env=env,cwd=tmp/"work",stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        ui=Native(proc)
        fit(ui,SIZE)
        expect(lambda:ui.button(("Projects",)),"owned Projects navigation unavailable")
        report["steps"]["default"]=capture_step(ui,names[:10],1,out)
        if field_value(ui)!="1":
            raise RuntimeError("default page input not 1")
        report["steps"]["default"]["pageInput"]="1"
        # Ten actual rows plus total 27 and page 1/3 independently prove
        # the default page size; no hidden select/dropdown assumption.
        report["steps"]["default"]["pageSize"]=10
        write_report(manifest,report)
        jump_to_last(ui)
        report["steps"]["enterLast"]=capture_step(ui,names[20:],3,out)
        if field_value(ui)!="3":raise RuntimeError("last page input not 3")
        report["steps"]["enterLast"]["pageInput"]="3"
        report["steps"]["enterLast"]["action"]="native key Return"
        write_report(manifest,report)
        expect(lambda:ui.button(("Previous",)),"owned Previous navigation unavailable")
        report["steps"]["previous"]=capture_step(ui,names[10:20],2,out)
        if field_value(ui)!="2":raise RuntimeError("previous page input not 2")
        report["steps"]["previous"]["pageInput"]="2"
        report["steps"]["previous"]["action"]="owned native Previous button"
        write_report(manifest,report)
    except Exception as ex:
        # The scenario operates on synthetic names only; report error class and
        # known local assertion label, never raw host paths or arbitrary output.
        failure={"type":type(ex).__name__,"stage":next((k for k in ("seed","default","enterLast","previous") if k not in report["steps"]),"after steps")}
        safe_labels=("owned Projects navigation unavailable","page 1 exact row range and footer not observed",
                     "page 2 exact row range and footer not observed","page 3 exact row range and footer not observed",
                     "default page input not 1","unique enabled native page input unavailable",
                     "native page input value unavailable","AT-SPI could not focus the page input",
                     "owned page input not focused","page input lost focus","typed page value not observed",
                     "last page input not 3","owned Previous navigation unavailable","previous page input not 2",
                     "owned Wails X11 window and its AT-SPI frame not found","native source checkout not clean")
        for label in safe_labels:
            if str(ex).startswith(label):
                failure["reason"]=label
                break
        if ui is not None:
            try:
                failure["visibleSyntheticNames"]=visible_names(ui)
                failure["pageMarkers"]=[i for i in (1,2,3) if ui.marker(f"Page {i} / 3")]
                failure["total27Seen"]=ui.marker("Total 27")
                # Record only the three intended page digits, not arbitrary input.
                value=field_value(ui)
                failure["pageInput"]=value if value in ("1","2","3") else "other"
            except Exception:
                failure["partialObservation"]=True
        report["errors"].append(failure)
    finally:
        if proc is not None:
            try:
                if proc.poll() is None:
                    children=psutil.Process(proc.pid).children(recursive=True)
                    if ui is None: raise RuntimeError("no owned native window to close")
                    ui.close()
                    proc.wait(timeout=15)
                    if proc.returncode!=0:raise RuntimeError("native close exit nonzero")
                    report["steps"]["close"]={"exitCode":0,"normalWindowClose":True}
                else:
                    raise RuntimeError("preview exited before explicit close")
            except Exception as ex:
                report["cleanupErrors"].append({"stage":"normalClose","type":type(ex).__name__})
            finally:
                if proc.poll() is None:
                    proc.kill() # only our directly created Popen, never other PIDs
                    proc.wait(timeout=10)
            if children:
                _,remaining=psutil.wait_procs(children,timeout=20)
                if remaining:
                    report["cleanupErrors"].append({"stage":"descendantRelease","remaining":len(remaining)})
            if proof is not None:
                try:
                    same=store_proof(profile_root)==proof
                    report["steps"]["metadataAfter"]={"exactByteHashesUnchanged":same,"browserDataEmpty":True}
                    if not same:report["cleanupErrors"].append({"stage":"metadataChanged"})
                except Exception as ex:
                    report["cleanupErrors"].append({"stage":"metadataAfter","type":type(ex).__name__})
        if tmp is not None and not any(e.get("stage")=="descendantRelease" for e in report["cleanupErrors"]):
            try:
                shutil.rmtree(tmp)
                report["steps"]["workspaceRemoved"]=not tmp.exists()
            except Exception as ex:
                report["cleanupErrors"].append({"stage":"workspaceRemoval","type":type(ex).__name__})
        report["passed"]=not report["errors"] and not report["cleanupErrors"] and all(k in report["steps"] for k in ("seed","default","enterLast","previous","close","metadataAfter","workspaceRemoved")) and report["steps"].get("workspaceRemoved") is True
        write_report(manifest,report)
    return 0 if report["passed"] else 1

if __name__=="__main__":
    raise SystemExit(main())
