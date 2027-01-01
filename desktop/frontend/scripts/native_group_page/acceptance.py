"""Short, local-only real native Wails group-page acceptance (Linux/X11)."""
import json
from dataclasses import replace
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
from menu_navigation import TRIGGER, MIGRATION
import psutil

SIZE = (1448, 960)
NAME = re.compile(r"Synthetic Project (0[1-9]|1[0-9]|2[0-7])\Z")
SQL_TITLE = "Check whether current preview metadata can be converted losslessly to SQLite"
SQL_BUTTON = "Check current preview metadata for lossless SQLite conversion"
SQL_VERIFIED = "Metadata equivalence verified for this observation only"
SQL_SCHEMA = "Source / candidate schema: 2 / 1"
SQL_COUNTS = (("Active profiles",0),("Archived profiles",0),("Groups",27),
              ("Retired directory IDs",0),("Group import batches",0),
              ("Group import receipt rows",0),("Profile import receipts",0))


class EnglishNative(Native):
    """Use the existing strict native menu policy with two exact English aliases."""
    ALIASES = {"Local workspace menu":TRIGGER,"Migration dry run":MIGRATION}

    @staticmethod
    def _within_workspace_menu(n):
        parent=n.get_parent()
        for _ in range(12):
            if not parent: return False
            if parent.get_role()==Atspi.Role.MENU:
                states=parent.get_state_set()
                return (parent.get_name()=="Local Workspace"
                        and states.contains(Atspi.StateType.SHOWING)
                        and states.contains(Atspi.StateType.ENABLED))
            parent=parent.get_parent()
        return False

    def _describe_menu(self,n):
        control=super()._describe_menu(n)
        return replace(control,name=self.ALIASES.get(control.name,"<unapproved>"))

    def _read_menu(self):
        self.frame.clear_cache()
        return [(n,self._describe_menu(n)) for n in self._nodes()
                if n.get_name() in self.ALIASES]


def walk(root):
    stack=[root]
    visited=0
    while stack:
        n=stack.pop()
        if n is None:continue
        visited+=1
        if visited>400:raise RuntimeError("SQLite check panel exceeded native node bound")
        yield n
        for i in range(n.get_child_count()-1,-1,-1):
            stack.append(n.get_child_at_index(i))


def sqlite_card(ui):
    ui.frame.clear_cache()
    matches=[n for n in ui._nodes() if ui._visible(n) and n.get_name()==SQL_BUTTON
             and n.get_role()==Atspi.Role.PUSH_BUTTON]
    if len(matches)!=1:raise RuntimeError("unique SQLite check button unavailable")
    button=matches[0]
    parent=button.get_parent()
    for _ in range(12):
        if not parent:break
        if parent.get_role()==Atspi.Role.LANDMARK and parent.get_name()==SQL_TITLE and ui._visible(parent):
            return parent,button
        parent=parent.get_parent()
    raise RuntimeError("SQLite check button not within named panel")


def exact_text(n, candidates):
    name=n.get_name() or ""
    if name in candidates or re.fullmatch(r"[0-9]{1,5}",name):return name
    ti=n.get_text_iface()
    if ti:
        count=Atspi.Text.get_character_count(ti)
        if count in {len(v) for v in candidates} or 1<=count<=5:
            text=Atspi.Text.get_text(ti,0,count)
            if text in candidates or re.fullmatch(r"[0-9]{1,5}",text):return text
    return None


def sqlite_tokens(ui):
    card,_=sqlite_card(ui)
    labels={k for k,_ in SQL_COUNTS}|{SQL_SCHEMA,SQL_VERIFIED}
    tokens=[]
    for n in walk(card):
        if not ui._visible(n):continue
        token=exact_text(n,labels)
        if token and (not tokens or tokens[-1]!=token):tokens.append(token)
    return tokens


def sqlite_result(ui):
    tokens=sqlite_tokens(ui)
    # Require exact schema and ordered label/value pairs inside this one
    # visible named card. Repeated native wrapper/text nodes are collapsed
    # only when adjacent; a wrong, missing or additional count fails closed.
    expected=[SQL_VERIFIED,SQL_SCHEMA]+[v for label,value in SQL_COUNTS for v in (label,str(value))]
    if tokens!=expected:return None
    return {"verified":True,"sourceSchema":2,"targetSchema":1,"counts":dict(SQL_COUNTS)}


def sqlite_failure_diagnostics(ui,out):
    # Observation-only, limited to predefined product anchors in the already
    # confirmed synthetic app. Do not turn diagnostic evidence into permission
    # to click; sqlite_card remains the only action gate.
    anchors={"migrationHeading":"Legacy data migration dry-run","cardHeading":SQL_TITLE,
             "checkButton":SQL_BUTTON,"verified":SQL_VERIFIED,"schema":SQL_SCHEMA,
             "working":"Checking metadata in memory…",
             "unsupported":"This host does not support the read-only compatibility check.",
             "unavailable":"Check unavailable or unsuccessful. Open the normal preview Profiles page first, then return and check again. No result was verified.",
             "busy":"Preview metadata is busy. No result was verified. Try manually when operations finish.",
             "changed":"The source changed during the check. No result was verified. Run a new check manually.",
             "failed":"Could not verify the compatibility response. No result was verified."}
    roles={"frame","document-web","document-frame","landmark","section","panel","grouping",
           "heading","paragraph","text","label","push-button","toggle-button","status","status-bar",
           "alert","description-list","description-term","description-value","filler","unknown"}
    fixed_name={v:k for k,v in anchors.items()}
    def describe(n):
        states=n.get_state_set()
        role="push-button" if n.get_role()==Atspi.Role.PUSH_BUTTON else ui._role(n)
        name=n.get_name() or ""
        return {"role":role if role in roles else "other","roleEnum":int(n.get_role()),
                "nameClass":fixed_name.get(name,"other" if name else "empty"),
                "showing":states.contains(Atspi.StateType.SHOWING),
                "visible":states.contains(Atspi.StateType.VISIBLE),
                "enabled":states.contains(Atspi.StateType.ENABLED)}
    observations={key:{"nameMatches":0,"textMatches":0,"nodes":[]} for key in anchors}
    ui.frame.clear_cache()
    unavailable=0
    lengths={len(v) for v in anchors.values()}
    for n in ui._nodes():
        try:
            name=n.get_name() or ""
            text=None
            ti=n.get_text_iface()
            if ti:
                length=Atspi.Text.get_character_count(ti)
                if length in lengths:
                    candidate=Atspi.Text.get_text(ti,0,length)
                    if candidate in fixed_name:text=candidate
        except Exception:
            unavailable+=1
            continue
        keys={fixed_name[value] for value in (name,text) if value in fixed_name}
        for key in keys:
            row=observations[key]
            row["nameMatches"]+=int(name==anchors[key])
            row["textMatches"]+=int(text==anchors[key])
            if len(row["nodes"])>=12:continue
            info=describe(n)
            action=n.get_action_iface()
            count=Atspi.Action.get_n_actions(action) if action else 0
            info["actionCount"]=count if 0<=count<=12 else "out_of_bound"
            ancestry=[]
            parent=n.get_parent()
            for _ in range(12):
                if not parent:break
                a=describe(parent);ancestry.append(a)
                if a["role"]=="frame":break
                parent=parent.get_parent()
            info["ancestors"]=ancestry
            row["nodes"].append(info)
    result={"anchors":observations,"unavailableNodes":unavailable,"migrationHeadingConfirmed":ui.marker(anchors["migrationHeading"])}
    # A screenshot of a confirmed synthetic migration frame is useful even
    # if accessibility metadata is incomplete. No coordinate click follows.
    if result["migrationHeadingConfirmed"]:
        try:
            geom=fit(ui,SIZE)
            png=out/"sqlite-failure.png"
            snap(ui,geom,"light",SIZE).save(png)
            result["screenshot"]={"file":png.name,"sha256":digest(png),"geometry":geom}
        except Exception as error:
            result["screenshotError"]=type(error).__name__
    return result


def run_sqlite_check(ui,out,report):
    ui.open_workspace_entry(expect,"Legacy data migration dry-run",MIGRATION)
    card,button=expect(lambda:sqlite_card(ui),"SQLite check card not observed")
    if sqlite_result(ui):raise RuntimeError("unexpected SQLite result before explicit click")
    card,button=sqlite_card(ui)
    if not button.get_state_set().contains(Atspi.StateType.ENABLED):
        raise RuntimeError("SQLite check button disabled")
    action=button.get_action_iface()
    if not action or Atspi.Action.get_n_actions(action)!=1 or report["sqliteClickAttempts"]!=0:
        raise RuntimeError("AT-SPI rejected scoped SQLite check button")
    report["sqliteClickAttempts"]=1
    accepted=Atspi.Action.do_action(action,0)
    report["sqliteClickAccepted"]=bool(accepted)
    write_report(out/"receipt.json",report)
    if not accepted:raise RuntimeError("AT-SPI rejected scoped SQLite check button")
    result=expect(lambda:sqlite_result(ui),"SQLite exact schema and counts not observed",seconds=25)
    geom=fit(ui,SIZE)
    png=out/"sqlite-check.png"
    snap(ui,geom,"light",SIZE).save(png)
    result.update(file=png.name,sha256=digest(png),geometry=geom,action="owned native check button")
    return result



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
    if len(sys.argv) not in (4,5) or (len(sys.argv)==5 and sys.argv[4] not in ("--check-sqlite","--sqlite-only")):
        raise SystemExit("usage: acceptance.py APP FIXTURE NEW_OUTPUT [--check-sqlite|--sqlite-only]")
    check_sqlite=len(sys.argv)==5
    sqlite_only=check_sqlite and sys.argv[4]=="--sqlite-only"
    page_steps=("precondition",) if sqlite_only else ("default","enterLast","previous")
    app,fixture,out=map(lambda x:Path(x).resolve(),sys.argv[1:4])
    out.mkdir(mode=0o700)
    manifest=out/"receipt.json"
    report={"schema":"ob-native-group-page-v1","commit":git("rev-parse","HEAD"),
            "data":"27 synthetic group metadata records; zero profiles; fresh private preview",
            "locale":"en","theme":"light","viewport":list(SIZE),"network":"No browser downloads, catalog requests, external navigation or backend mocks; OS-level egress not audited.",
            "steps":{},"errors":[],"cleanupErrors":[],"paginationObserved":False,
            "paginationMode":"not_requested" if sqlite_only else "requested",
            "sqliteClickAttempts":0,"sqliteClickAccepted":False,
            "sqliteCheck":"not_reached" if check_sqlite else "not_requested"}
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
        ui=EnglishNative(proc)
        fit(ui,SIZE)
        expect(lambda:ui.button(("Projects",)),"owned Projects navigation unavailable")
        if sqlite_only:
            # This single observed view proves the existing profile store is
            # open on the intended seed, not another pagination test.
            precondition=expect(lambda:page_rows(ui,names[:10],1),"seeded local metadata precondition not observed")
            report["steps"]["precondition"]={"storeOpenedOnSyntheticGroups":True,
                "total":precondition["total"],"visibleNames":precondition["visibleNames"]}
            write_report(manifest,report)
        else:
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
            report["paginationObserved"]=True
            write_report(manifest,report)
        if check_sqlite:
            report["sqliteCheck"]="started"
            write_report(manifest,report)
            report["steps"]["sqliteCheck"]=run_sqlite_check(ui,out,report)
            report["sqliteCheck"]="verified"
            write_report(manifest,report)
    except Exception as ex:
        # The scenario operates on synthetic names only; report error class and
        # known local assertion label, never raw host paths or arbitrary output.
        if report["sqliteCheck"]=="started":report["sqliteCheck"]="failed"
        failure={"type":type(ex).__name__,"stage":"sqliteCheck" if report["sqliteCheck"]=="failed" else next((k for k in ("seed",)+page_steps if k not in report["steps"]),"after steps")}
        safe_labels=("owned Projects navigation unavailable","seeded local metadata precondition not observed","page 1 exact row range and footer not observed",
                     "page 2 exact row range and footer not observed","page 3 exact row range and footer not observed",
                     "default page input not 1","unique enabled native page input unavailable",
                     "native page input value unavailable","AT-SPI could not focus the page input",
                     "owned page input not focused","page input lost focus","typed page value not observed",
                     "last page input not 3","owned Previous navigation unavailable","previous page input not 2",
                     "owned Wails X11 window and its AT-SPI frame not found","native source checkout not clean",
                     "unique SQLite check button unavailable","SQLite check button not within named panel",
                     "SQLite check card not observed","unexpected SQLite result before explicit click",
                     "SQLite check button disabled","AT-SPI rejected scoped SQLite check button",
                     "SQLite exact schema and counts not observed","named workspace popup unavailable",
                     "named workspace menu item unavailable","requested page marker not confirmed after menu selection")
        for label in safe_labels:
            if str(ex).startswith(label):
                failure["reason"]=label
                break
        if ui is not None and failure["stage"]=="sqliteCheck":
            for known in ("unique SQLite check button unavailable","SQLite check button not within named panel"):
                if known in str(ex):failure["anchorReason"]=known
            try:
                failure["nativeDiagnostics"]=sqlite_failure_diagnostics(ui,out)
            except Exception as diagnostic_error:
                failure["diagnosticsError"]=type(diagnostic_error).__name__
            try:
                failure["scopedExpectedTokensObserved"]=sqlite_tokens(ui)
            except Exception:
                failure["partialObservation"]=True
        elif ui is not None:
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
        report["passed"]=not report["errors"] and not report["cleanupErrors"] and all(k in report["steps"] for k in ("seed",)+page_steps+("close","metadataAfter","workspaceRemoved")) and report["steps"].get("workspaceRemoved") is True and (sqlite_only or report["paginationObserved"]) and (not check_sqlite or (report["sqliteCheck"]=="verified" and report["sqliteClickAttempts"]==1 and report["sqliteClickAccepted"]))
        write_report(manifest,report)
    return 0 if report["passed"] else 1

if __name__=="__main__":
    raise SystemExit(main())
