"""Real Wails/GTK accessibility driver, scoped to one synthetic app process."""
import re
import subprocess
import time

# The harness adds the adjacent native_visual directory to sys.path.
from linux_native import Native, Atspi, output
from policy import (GateError, Control, WindowEvidence, FolderRow, FolderListEvidence, IMPORT_TITLE, CHOOSER_TITLES, SNAPSHOT_TITLE, STAGE_TITLE,
                    OPEN_ACTIONS, OPEN_ROLES, accept_ready_open, action_index, canonical_role, control_matches, focused_location, bound_location, native_entry_mode, TARGET_ENTRY_MODES, parse_window_properties,
                    prove_owned_modal, proven_folder_row, select_proven_folder, require, unique)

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

    def location_entries(self, dialog):
        dialog.clear_cache()
        rows = []
        for n in walk(dialog, 1000):
            if (role(n) in {"text","entry"} and state(n,"SHOWING") and state(n,"ENABLED")
                    and state(n,"EDITABLE") and n.get_process_id()==self.process.pid):
                rows.append((n,describe(n,actions=False)))
        return rows

    def choose_directory(self, title, destination, home_proof, verify_sources):
        # The GTK3 SELECT_FOLDER text-change callback deliberately does not
        # emit selection-changed. A user selects a real folder row instead.
        # Never inject paths, send keyboard events, activate a folder row,
        # use coordinates, or issue a second selection/acceptance.
        require(title in CHOOSER_TITLES,"unexpected_chooser_title")
        target="snapshot" if title==SNAPSHOT_TITLE else "stage"
        require(destination==home_proof.home/home_proof.names[target],"unsafe_synthetic_destination")
        home_proof.verify()
        verify_sources()
        trace={"title":title,"observations":0,"sameOwnedModal":False,
               "activeWindowMatches":False,"homeSelected":False,"filesTableFound":False,
               "nameColumnFound":False,"parentMarkerFound":False,"snapshotRowFound":False,
               "stageRowFound":False,"sourceRowFound":False,"targetRowProven":False,
               "selectedCount":0,"exactSelectionReadback":False,"exactNativeEntryReadback":False,
               "entryBoundBeforeSelection":False,"sameEntryReadback":False,"entryFocusedReadback":False,"entryMode":"unavailable",
               "showLocationFound":False,"showLocationAttempted":False,
               "selectionAttempted":False,"acceptAttempted":False,"selectionAttempts":0,"acceptAttempts":0,
               "modalClosed":False,"sourceUnchangedAtClosure":False,
               "openControlFound":False,"openShowing":False,"openEnabled":False,"openActionCount":0}
        self.chooser_accept_trace=trace
        dialog,xid=wait(lambda:self.modal(title),"chooser_owner_or_title_missing")
        output(["xdotool","windowactivate","--sync",str(xid)])

        def checked_modal():
            trace.update(sameOwnedModal=False,activeWindowMatches=False)
            home_proof.verify()
            verify_sources()
            current=self.modal(title)
            trace["sameOwnedModal"]=bool(current and current[1]==xid)
            require(trace["sameOwnedModal"],"chooser_owner_unproven")
            trace["activeWindowMatches"]=int(output(["xdotool","getactivewindow"]).strip())==xid
            require(trace["activeWindowMatches"],"chooser_focus_changed")
            return current[0]

        def show_location_control():
            current=checked_modal()
            rows=[]
            # GTK's GtkFileChooserWidgetAccessible has exactly one action,
            # show_location, which enters Browse (HOME if no current folder)
            # and shows an empty location entry. It is not an accept action.
            for node in walk(current):
                if role(node)!="file-chooser":
                    continue
                c=describe(node)
                if c.showing and c.enabled and c.actions==("show_location",):
                    rows.append((node,c))
            match=unique(rows,lambda c:True)
            trace["showLocationFound"]=bool(match)
            return match

        found=wait(show_location_control,"chooser_show_location_unavailable",5)
        fresh=show_location_control()
        require(fresh is not None and fresh[1]==found[1],"native_control_changed")
        trace["showLocationAttempted"]=True
        self.invoke(fresh[0],fresh[1].name,{"file-chooser"},allow_unnamed=False,
                    approved_actions=("show_location",),observed=fresh[1])

        def visible_text(root, expected, limit=24):
            return any(state(n,"SHOWING") and text_equals(n,expected) for n in walk(root,limit))

        def home_selected(current):
            match=self.find_control("Places",{"scroll-pane"},current)
            if match is None or not match[1].showing or not match[1].enabled:
                return False
            # Only GTK itself may highlight Home. Never select the sidebar
            # row to manufacture evidence of current-folder identity.
            rows=[n for n in walk(match[0],300) if role(n)=="list-item" and state(n,"SHOWING")]
            homes=[n for n in rows if visible_text(n,"Home")]
            require(len(homes)<=1,"chooser_home_ambiguous")
            selected=[n for n in rows if state(n,"SELECTED")]
            return (len(homes)==1 and len(selected)==1 and state(homes[0],"SELECTED")
                    and state(homes[0],"ENABLED"))

        bound_entry=None

        def entry_mode(current):
            nonlocal bound_entry
            rows=self.location_entries(current)
            binding=bound_entry
            if binding is None:
                # Before selection discover the unique focused, operable
                # location object. Bind it only after empty-text readback.
                # Never bind another object after the row action.
                require(not trace["selectionAttempted"],"chooser_location_readback_failed")
                binding=unique(rows,focused_location,"ambiguous_chooser_location")
                if binding is None:
                    return "unavailable"
            # Fresh tree traversal in the same PID/XID active owned modal
            # must expose the exact same accessible object/name/role once.
            # A GTK list selection may change focus; it does not authorize
            # another location field, any focus action or editing.
            pair=bound_location(rows,binding,after_selection=trace["selectionAttempted"])
            trace["sameEntryReadback"]=pair is not None
            trace["entryFocusedReadback"]=bool(pair and pair[1].focused)
            if pair is None:
                return "unavailable"
            # Never read arbitrary location values. GTK's own 3.24.52
            # list_selection_changed -> update_chooser_entry writes the
            # selected basename; the driver only checks the bound field.
            t=pair[0].get_text_iface()
            if t is None:
                return "unavailable"
            count=Atspi.Text.get_character_count(t)
            if count==0:
                if bound_entry is None:
                    bound_entry=binding
                    trace["entryBoundBeforeSelection"]=True
                return "empty"
            if bound_entry is None:
                return "other"
            # Only the two exact literal lengths may be queried: the known
            # ASCII target basename or the same plus one GTK directory slash.
            # Never read or normalize arbitrary location text.
            return native_entry_mode(destination.name,count,lambda n:Atspi.Text.get_text(t,0,n))

        def showing_in_table(cell, table_node):
            # GtkCellAccessible SHOWING can follow mapping of the entire
            # GtkTreeView. Also require an actual positive onscreen cell
            # rectangle intersecting the owned Files table, not guessed row
            # coordinates or scrolling/focus of an individual cell.
            a=cell.get_component_iface();b=table_node.get_component_iface()
            if a is None or b is None:
                return False
            one=Atspi.Component.get_extents(a,Atspi.CoordType.SCREEN)
            two=Atspi.Component.get_extents(b,Atspi.CoordType.SCREEN)
            return bool(one and two and one.width>0 and one.height>0 and two.width>0 and two.height>0 and
                        one.x<two.x+two.width and one.x+one.width>two.x and
                        one.y<two.y+two.height and one.y+one.height>two.y)

        def observe_folder():
            current=checked_modal()
            trace.update(observations=trace["observations"]+1,homeSelected=False,
                         filesTableFound=False,nameColumnFound=False,parentMarkerFound=False,
                         snapshotRowFound=False,stageRowFound=False,sourceRowFound=False,targetRowProven=False,
                         selectedCount=0,exactSelectionReadback=False,exactNativeEntryReadback=False,
                         sameEntryReadback=False,entryFocusedReadback=False,entryMode="unavailable")
            trace["homeSelected"]=home_selected(current)
            if not trace["homeSelected"]:
                return None
            found=self.find_control("Files",{"table","tree-table"},current)
            if found is None or not found[1].showing or not found[1].enabled:
                return None
            table_node=found[0]
            table=table_node.get_table_iface()
            if table is None:
                return None
            trace["filesTableFound"]=True
            n=Atspi.Table.get_n_rows(table);m=Atspi.Table.get_n_columns(table)
            require(0<=n<=64 and 1<=m<=12,"chooser_file_table_bound")
            columns=[]
            for col in range(m):
                if Atspi.Table.get_column_description(table,col)!="Name":
                    continue
                header=Atspi.Table.get_column_header(table,col)
                if header is not None and visible_text(header,"Name"):
                    columns.append(col)
            require(len(columns)<=1,"chooser_folder_row_ambiguous")
            if not columns:
                return None
            column=columns[0]
            trace["nameColumnFound"]=True
            rows=[]
            for index in range(n):
                cell=Atspi.Table.get_accessible_at(table,index,column)
                if cell is None or role(cell)!="table-cell":
                    continue
                for key,name in home_proof.names.items():
                    # Compare only known fixture names, don't retain any
                    # other filenames, metadata, raw tree text or paths.
                    if visible_text(cell,name,12):
                        rows.append(FolderRow(key,index,
                            state(cell,"SHOWING") and showing_in_table(cell,table_node),
                            state(cell,"ENABLED") and state(cell,"SENSITIVE"),
                            state(cell,"SELECTABLE")))
            flags=tuple(i for i in range(n) if Atspi.Table.is_row_selected(table,i))
            count=Atspi.Table.get_n_selected_rows(table)
            value=Atspi.Table.get_selected_rows(table)
            require(isinstance(value,(list,tuple)) or (value is None and count==0),
                    "chooser_selection_readback_failed")
            selected=tuple(value or ())
            require(count==len(selected),"chooser_selection_readback_failed")
            mode=entry_mode(current)
            trace.update(parentMarkerFound=any(r.key=="marker" for r in rows),
                         snapshotRowFound=any(r.key=="snapshot" for r in rows),
                         stageRowFound=any(r.key=="stage" for r in rows),
                         sourceRowFound=any(r.key=="source" for r in rows),
                         selectedCount=count,exactNativeEntryReadback=mode in TARGET_ENTRY_MODES,entryMode=mode)
            evidence=FolderListEvidence(True,n,m,column,tuple(rows),selected,flags,mode)
            # Files are proved directories independently by the fixture
            # lstat/inode/mode/nonce checks plus GtkFileChooser SELECT_FOLDER
            # list selection filtering/readback. Type/Size text and icon
            # resemblance are NOT used as directory-type evidence.
            trace["targetRowProven"]=any(r.key==target and r.showing and r.enabled and r.selectable for r in rows)
            trace["exactSelectionReadback"]=len(selected)==1 and any(
                r.key==target and r.index==selected[0] for r in rows) and tuple(sorted(flags))==tuple(sorted(selected))
            return (current,table),evidence

        def select_row(context,row):
            require(trace["selectionAttempts"]==0,"chooser_selection_rejected")
            trace["selectionAttempts"]+=1
            trace["selectionAttempted"]=True
            return Atspi.Table.add_row_selection(context[1],row)

        selected_row=select_proven_folder(observe_folder,select_row,target,seconds=8)

        def observe_open():
            observed=observe_folder()
            require(observed is not None and proven_folder_row(observed[1],target,after=True)==selected_row,
                    "chooser_selection_readback_failed")
            trace.update(openControlFound=False,openShowing=False,openEnabled=False,openActionCount=0)
            pair=self.find_control("Open",OPEN_ROLES,observed[0][0])
            if pair is not None:
                c=pair[1]
                trace.update(openControlFound=True,openShowing=c.showing,
                             openEnabled=c.enabled,openActionCount=len(c.actions))
            return pair

        def invoke_open(pair):
            require(trace["acceptAttempts"]==0,"native_action_rejected")
            trace["acceptAttempts"]+=1
            trace["acceptAttempted"]=True
            self.invoke(pair[0],"Open",OPEN_ROLES,allow_unnamed=False,
                        approved_actions=OPEN_ACTIONS,observed=pair[1])

        accept_ready_open(observe_open,invoke_open,seconds=6)
        wait(lambda:self.modal_closed(title),"chooser_close_unconfirmed",15)
        trace["modalClosed"]=True
        home_proof.verify()
        verify_sources()
        trace["sourceUnchangedAtClosure"]=True
        return dict(trace)
