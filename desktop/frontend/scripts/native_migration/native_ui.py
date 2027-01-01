"""Real Wails/GTK accessibility driver, scoped to one synthetic app process."""
from pathlib import Path
import os
import stat
import re
import subprocess
import time

# The harness adds the adjacent native_visual directory to sys.path.
from linux_native import Native, Atspi, output
from policy import (GateError, Control, WindowEvidence, IMPORT_TITLE, CHOOSER_TITLES,
                    OPEN_ACTIONS, OPEN_ROLES, accept_ready_open, action_index, canonical_role, control_matches, focused_location, parse_window_properties,
                    prove_owned_modal, require, unique)

BUTTON_ROLES = frozenset(("push-button", "toggle-button", "menu-item"))
CHECKBOX_ROLES = frozenset(("check-box",))
MODAL_ROLES = frozenset(("file-chooser", "dialog"))
PRODUCT_ACTIONS = ("click", "press", "activate", "toggle", "check")


def wait(predicate, reason, seconds=18):
    limit = time.monotonic() + seconds
    while time.monotonic() < limit:
        result = predicate()
        if result:
            return result
        time.sleep(.2)
    raise GateError(reason)


def walk(root, limit=3000):
    stack = [root]
    total = 0
    while stack:
        node = stack.pop()
        if node is None:
            continue
        total += 1
        require(total <= limit, "accessibility_tree_bound")
        yield node
        count = node.get_child_count()
        require(0 <= count <= limit, "accessibility_tree_bound")
        for i in range(count - 1, -1, -1):
            stack.append(node.get_child_at_index(i))


def role(node):
    return canonical_role(node.get_role(), Atspi.Role)


def state(node, name):
    value = getattr(Atspi.StateType, name, None)
    return value is not None and node.get_state_set().contains(value)


def describe(node, *, actions=True):
    iface = node.get_action_iface() if actions else None
    count = Atspi.Action.get_n_actions(iface) if iface else 0
    require(0 <= count <= 12, "unexpected_native_action")
    labels = tuple(Atspi.Action.get_action_name(iface, i) or "" for i in range(count)) if iface else ()
    return Control(node.get_name() or "", role(node), state(node, "VISIBLE"),
                   state(node, "SHOWING"), state(node, "ENABLED"),
                   state(node, "EDITABLE"), state(node, "FOCUSED"),
                   state(node, "CHECKED"), labels)


def text_equals(node, expected):
    # Never read arbitrary accessibility text: only exact-length comparisons
    # against reviewed labels/hashes on the harness-owned application's tree.
    if node.get_name() == expected:
        return True
    iface = node.get_text_iface()
    return bool(iface and Atspi.Text.get_character_count(iface) == len(expected) and
                Atspi.Text.get_text(iface, 0, len(expected)) == expected)


class MigrationNative(Native):
    def __init__(self, process):
        self.process = process
        super().__init__(process)
        self.desktop = Atspi.get_desktop(0)
        self.chooser_accept_trace = None

    def app_node(self):
        apps = [self.desktop.get_child_at_index(i) for i in range(self.desktop.get_child_count())]
        matching = [a for a in apps if a and a.get_process_id() == self.process.pid]
        require(len(matching) <= 1, "ambiguous_owned_application")
        return matching[0] if matching else None

    def find_control(self, name, roles, root=None):
        root = self.frame if root is None else root
        root.clear_cache()
        rows = []
        for node in walk(root):
            if role(node) in roles and node.get_name() == name:
                rows.append((node, describe(node)))
        return unique(rows, lambda c: control_matches(c, name, roles))

    def reveal(self, node):
        if not state(node, "SHOWING"):
            iface = node.get_component_iface()
            require(iface is not None and bool(Atspi.Component.scroll_to(iface, Atspi.ScrollType.ANYWHERE)),
                    "native_scroll_unavailable")
            wait(lambda: state(node, "SHOWING"), "native_control_not_showing", 5)
        return node

    def get_control(self, name, roles, root=None):
        node, _ = wait(lambda:self.find_control(name, roles, root), "native_control_missing")
        return self.reveal(node)

    def invoke(self, node, expected, roles, *, allow_unnamed=True, approved_actions=PRODUCT_ACTIONS, observed=None):
        current = describe(node)
        require(control_matches(current, expected, roles) and (observed is None or current == observed), "native_control_changed")
        index = action_index(current, approved_actions, allow_unnamed=allow_unnamed)
        iface = node.get_action_iface()
        require(iface is not None and bool(Atspi.Action.do_action(iface, index)), "native_action_rejected")

    def click_product(self, name, root=None):
        # Exact enum identity plus expected label and independently verified
        # action, including controls below the fold. Never accept <other>.
        node = self.get_control(name, BUTTON_ROLES, root)
        self.invoke(node, name, BUTTON_ROLES)

    def diagnostics(self):
        # Only fixed reviewed product labels (including the English equivalents
        # to diagnose a failed zh-CN fixture); never return arbitrary names.
        approved={"项目管理","分组管理","窗口管理","环境管理","Projects","Profiles",
                  "暂无项目","暂无窗口","No projects","No profiles",
                  "本地工作区菜单","迁移预演","旧版数据迁移预检",
                  "选择快照并预检","已生成只读审核计划","导入已审核的分组名称",
                  "选择分组暂存清单","添加已审核的分组","待审核分组 (2)",
                  "我确认将选择一份独立、已验证的离线 SQLite 快照目录，而非正在使用的数据目录。",
                  "我已核对名称，确认将这些分组添加到预览。"}
        allowed_roles={"push-button","toggle-button","menu-item","check-box","heading","label","text",
                       "section","panel","grouping","document-web","document-frame","status-bar","status",
                       "file-chooser","dialog","frame","combo-box","push-button-menu","paragraph"}
        result=[]
        for node in walk(self.frame):
            name=node.get_name()
            if name not in approved:continue
            if len(result)>=40:break
            try:
                c=describe(node)
                result.append({"name":name,"role":c.role if c.role in allowed_roles else "<other>",
                               "roleEnum":int(node.get_role()),
                               "visible":c.visible,"showing":c.showing,"enabled":c.enabled,
                               "checked":c.checked,"actionCount":len(c.actions)})
            except Exception:
                result.append({"name":name,"role":"<other>","observationUnavailable":True})
        dialogs=[]
        for title in sorted(CHOOSER_TITLES):
            try:
                app,rows,ids=self.modal_observations(title)
                dialogs.append({"title":title,"ownedAppSeen":app is not None,"atspiMatches":len(rows),"x11Matches":len(ids)})
            except Exception:
                dialogs.append({"title":title,"observationUnavailable":True})
        out={"reviewedControls":result,"reviewedDialogs":dialogs}
        if self.chooser_accept_trace is not None:
            out["chooserAcceptance"]=dict(self.chooser_accept_trace)
        return out

    def check_product(self, name, root=None):
        node = self.get_control(name, CHECKBOX_ROLES, root)
        require(not describe(node).checked, "unexpected_prechecked_consent")
        self.invoke(node, name, CHECKBOX_ROLES)
        wait(lambda: (pair:=self.find_control(name, CHECKBOX_ROLES, root)) and pair[1].checked,
             "checkbox_not_checked", 5)

    def require_disabled(self, name, root=None):
        node = self.get_control(name, BUTTON_ROLES, root)
        require(not describe(node).enabled, "consent_guard_missing")

    def find_text(self, expected, root=None):
        root = self.frame if root is None else root
        root.clear_cache()
        for node in walk(root):
            if (state(node, "VISIBLE") or state(node, "SHOWING")) and text_equals(node, expected):
                return node
        return None

    def require_text(self, expected, root=None, *, reveal=True):
        node = wait(lambda:self.find_text(expected,root), "native_marker_missing")
        if reveal:
            self.reveal(node)
            require(text_equals(node,expected), "native_marker_changed")
        return node

    def import_scope(self, action):
        # Find the specific reviewed action in the owned frame, then the
        # smallest ancestor containing its import title. Do not infer stage
        # rows from the separate read-only plan above it.
        node = self.get_control(action, BUTTON_ROLES)
        for _ in range(12):
            parent = node.get_parent()
            if not parent:
                break
            if parent == self.frame or role(parent) in {"document-web", "document-frame", "frame"}:
                break
            if any(text_equals(n, IMPORT_TITLE) for n in walk(parent)):
                require(len([n for n in walk(parent) if role(n)=="table"]) <= 1, "import_panel_scope_ambiguous")
                return parent
            node = parent
        raise GateError("import_panel_scope_unproven")

    def require_status(self, expected):
        node = self.require_text(expected)
        for _ in range(12):
            r = role(node)
            require(r != "alert", "native_success_is_alert")
            if r in {"status", "status-bar"}:
                return
            node = node.get_parent()
            if node is None or node == self.frame:
                break
        raise GateError("native_success_status_unproven")

    def modal_observations(self, title):
        require(title in CHOOSER_TITLES, "unexpected_chooser_title")
        app = self.app_node()
        rows = []
        if app is not None:
            app.clear_cache()
            rows = [n for n in walk(app) if role(n) in MODAL_ROLES and n.get_name()==title and state(n,"SHOWING")]
        require(len(rows) <= 1, "ambiguous_native_chooser")
        try:
            ids = output(["xdotool","search","--onlyvisible","--all","--pid",str(self.process.pid),
                          "--name","^"+re.escape(title)+"$"]).split()
        except subprocess.CalledProcessError:
            ids = []
        require(len(ids) <= 1, "ambiguous_native_chooser")
        return app, rows, ids

    def modal(self, title):
        app,rows,ids=self.modal_observations(title)
        if app is None or not rows or not ids:
            return None
        xid = int(ids[0])
        props = output(["xprop","-id",str(xid),"WM_TRANSIENT_FOR","_NET_WM_PID"]).decode("ascii","strict")
        owner,pid = parse_window_properties(props)
        actual_title = output(["xdotool","getwindowname",str(xid)]).decode("utf-8").rstrip("\n")
        prove_owned_modal(WindowEvidence(xid,pid,actual_title,owner), expected_pid=self.process.pid,
                          main_xid=self.xid,title=title,atspi_pid=app.get_process_id(),atspi_role=role(rows[0]))
        return rows[0], xid

    def same_modal(self,title,xid):
        found=self.modal(title)
        return found is not None and found[1]==xid

    def modal_closed(self,title):
        app,rows,ids=self.modal_observations(title)
        return app is not None and not rows and not ids and self.process.poll() is None

    def focused_entry(self, dialog):
        dialog.clear_cache()
        rows = []
        for n in walk(dialog, 1000):
            if role(n) in {"text","entry"} and state(n,"FOCUSED"):
                rows.append((n,describe(n,actions=False)))
        return unique(rows,focused_location,"ambiguous_chooser_location")

    def choose_directory(self, title, destination, private_home):
        # Only the deterministic private synthetic leaves prepared by this
        # harness may ever be entered in the actual native GTK chooser.
        def checked_destination():
            require(isinstance(destination, Path) and destination.is_absolute() and
                    destination.resolve(strict=True)==destination and destination.parent==private_home and
                    destination.name in {"snapshot","stage"} and destination.is_dir() and
                    not destination.is_symlink(), "unsafe_synthetic_destination")
            info=destination.stat()
            require(info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)&0o077==0,
                    "unsafe_synthetic_destination")
            return (info.st_dev,info.st_ino)
        require(title in CHOOSER_TITLES,"unexpected_chooser_title")
        directory_identity=checked_destination()
        self.chooser_accept_trace={"title":title,"observations":0,"sameOwnedModal":False,
                                   "activeWindowMatches":False,"exactFocusedLocation":False,
                                   "openControlFound":False,"openShowing":False,"openEnabled":False,
                                   "openActionCount":0,"acceptAttempted":False}
        dialog, xid = wait(lambda:self.modal(title), "chooser_owner_or_title_missing")
        output(["xdotool","windowactivate","--sync",str(xid)])
        require(int(output(["xdotool","getactivewindow"]).strip())==xid, "chooser_not_active")
        # GTK Ctrl+L opens the folder chooser's location entry. The keyboard
        # shortcut goes only to the verified active dialog in our private X11
        # session; the actual path is entered with the native accessibility
        # EditableText interface, never clipboard or eval/injected JS.
        output(["xdotool","key","ctrl+l"])
        entry,_ = wait(lambda:self.focused_entry(dialog), "chooser_location_missing")
        require(self.same_modal(title,xid) and int(output(["xdotool","getactivewindow"]).strip())==xid,
                "chooser_focus_changed")
        iface=entry.get_editable_text_iface()
        require(iface and Atspi.EditableText.set_text_contents(iface,str(destination)),
                "chooser_location_rejected")
        def entry_matches(current_dialog):
            pair=self.focused_entry(current_dialog)
            if pair is None:
                return False
            t=pair[0].get_text_iface()
            return bool(t and Atspi.Text.get_character_count(t)==len(str(destination)) and
                        Atspi.Text.get_text(t,0,len(str(destination)))==str(destination))
        wait(lambda:entry_matches(dialog),"chooser_location_readback_failed",5)

        def observe_open():
            trace=self.chooser_accept_trace
            trace.update(observations=trace["observations"]+1,sameOwnedModal=False,
                         activeWindowMatches=False,exactFocusedLocation=False,
                         openControlFound=False,openShowing=False,openEnabled=False,openActionCount=0)
            require(checked_destination()==directory_identity,"unsafe_synthetic_destination")
            # Use the fresh accessible chooser from the exact same owned XID.
            # modal() independently verifies PID/title/transient-owner and
            # AT-SPI role/app for each poll, not just the initial window.
            current=self.modal(title)
            trace["sameOwnedModal"]=bool(current and current[1]==xid)
            require(trace["sameOwnedModal"],"chooser_owner_unproven")
            trace["activeWindowMatches"]=int(output(["xdotool","getactivewindow"]).strip())==xid
            require(trace["activeWindowMatches"],"chooser_focus_changed")
            trace["exactFocusedLocation"]=entry_matches(current[0])
            require(trace["exactFocusedLocation"],"chooser_location_changed_before_accept")
            pair=self.find_control("Open",OPEN_ROLES,current[0])
            if pair is not None:
                c=pair[1]
                trace.update(openControlFound=True,openShowing=c.showing,
                             openEnabled=c.enabled,openActionCount=len(c.actions))
            return pair

        def invoke_open(pair):
            # Called at most once after a final fresh guarded observation.
            self.chooser_accept_trace["acceptAttempted"]=True
            self.invoke(pair[0],"Open",OPEN_ROLES,allow_unnamed=False,
                        approved_actions=OPEN_ACTIONS,observed=pair[1])

        accept_ready_open(observe_open,invoke_open,seconds=6)
        # Never blindly send a second Open/Enter. A GTK build that does not
        # accept this verified location is an unverified native gate.
        wait(lambda:self.modal_closed(title), "chooser_close_unconfirmed",15)
