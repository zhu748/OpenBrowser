"""Pure fail-closed policy for the synthetic real GTK group-import harness."""
from dataclasses import dataclass
import os
from pathlib import Path
import re
import stat
import time


SNAPSHOT_TITLE = "Select a verified offline SQLite snapshot directory"
STAGE_TITLE = "Select a private reviewed group metadata staging directory"
CHOOSER_TITLES = frozenset((SNAPSHOT_TITLE, STAGE_TITLE))
IMPORT_TITLE = "导入已审核的分组名称"
SNAPSHOT_CONSENT = "我确认将选择一份独立、已验证的离线 SQLite 快照目录，而非正在使用的数据目录。"
GROUP_CONSENT = "我已核对名称，确认将这些分组添加到预览。"
GROUP_NAMES = ("迁移测试 A", "迁移测试 B")



# Resolve reviewed roles from the actual GI enum identity, not value_nick.
# Ubuntu accessibility evidence showed product push buttons with a nickname
# outside the fixed vocabulary even though enum-based visual navigation worked.
ROLE_ENUMS = {
    "PUSH_BUTTON":"push-button", "TOGGLE_BUTTON":"toggle-button", "MENU_ITEM":"menu-item",
    "CHECK_BOX":"check-box", "HEADING":"heading", "LABEL":"label", "TEXT":"text",
    "ENTRY":"entry", "SECTION":"section", "PANEL":"panel", "GROUPING":"grouping",
    "DOCUMENT_WEB":"document-web", "DOCUMENT_FRAME":"document-frame",
    "STATUS_BAR":"status-bar", "STATUS":"status", "ALERT":"alert", "TABLE":"table",
    "FILE_CHOOSER":"file-chooser", "DIALOG":"dialog", "FRAME":"frame",
    "COMBO_BOX":"combo-box", "PUSH_BUTTON_MENU":"push-button-menu", "PARAGRAPH":"paragraph",
    "SCROLL_PANE":"scroll-pane", "LIST":"list", "LIST_ITEM":"list-item", "TREE_TABLE":"tree-table",
    "TABLE_CELL":"table-cell", "TABLE_COLUMN_HEADER":"table-column-header", "COLUMN_HEADER":"column-header",
}

def canonical_role(value, enum_type):
    for member_name, canonical in ROLE_ENUMS.items():
        member = getattr(enum_type, member_name, None)
        if member is not None and member == value:
            return canonical
    return "<other>"

class GateError(RuntimeError):
    """Only fixed non-sensitive reason codes are exported to the receipt."""


def require(condition, reason):
    if not condition:
        raise GateError(reason)


@dataclass(frozen=True)
class Control:
    name: str
    role: str
    visible: bool
    showing: bool
    enabled: bool
    editable: bool = False
    focused: bool = False
    checked: bool = False
    actions: tuple = ()


def unique(rows, predicate, reason="ambiguous_native_control"):
    result = [(node, control) for node, control in rows if predicate(control)]
    require(len(result) <= 1, reason)
    return result[0] if result else None


def control_matches(c, name, roles):
    return c.name == name and c.role in roles and (c.visible or c.showing)


def action_index(c, approved_names, *, allow_unnamed=False):
    actions = tuple(a.strip().lower() for a in c.actions)
    require(c.showing and c.enabled and len(actions) <= 12, "control_not_operable")
    for label in approved_names:
        if actions.count(label) == 1:
            return actions.index(label)
    if allow_unnamed and actions == ("",):
        return 0
    raise GateError("unexpected_native_action")


def location_control(c):
    return (c.role in {"text", "entry"} and c.visible and c.showing and
            c.enabled and c.editable)


def focused_location(c):
    return location_control(c) and c.focused


def bound_location(rows, bound, *, after_selection):
    """One exact preselected accessible object, not a replacement or focus guess.

    GTK writes the selected basename to its existing location entry regardless
    of focus. Only that same freshly reobserved accessible object is eligible;
    the name/role, visibility, sensitivity and editability still must match.
    """
    original, control = bound
    require(focused_location(control), "chooser_location_readback_failed")
    pair = unique(rows, lambda c: location_control(c) and c.name == control.name and c.role == control.role,
                  "ambiguous_chooser_location")
    if pair is None or pair[0] != original or (not after_selection and not pair[1].focused):
        return None
    return pair

# GTK 3.24.52 SELECT_FOLDER may append one native separator while completing
# a directory basename. These are the only two ASCII literal forms for each
# reviewed fixture target; no path parsing, trimming or normalization.
TARGET_ENTRY_MODES=frozenset(("target","target_slash"))


def native_entry_mode(basename, count, read_exact):
    require(basename in ("snapshot","stage"),"unsafe_synthetic_destination")
    require(type(count) is int and count>=0,"chooser_location_readback_failed")
    if count==0:
        return "empty"
    expected=basename if count==len(basename) else basename+"/" if count==len(basename)+1 else None
    if expected is None:
        return "other"  # never read unexpected-length text
    if read_exact(count)!=expected:
        return "other"
    return "target" if expected==basename else "target_slash"


# The Open control is a GTK push-button; no other action or fallback key
# sequence is authorized. Polling is observation only until the one accept.
OPEN_ACTIONS = ("click", "press", "activate")
OPEN_ROLES = frozenset(("push-button",))


def chooser_open_ready(pair):
    if pair is None:
        return False
    _, c = pair
    require(control_matches(c, "Open", OPEN_ROLES), "chooser_open_changed_before_accept")
    if not c.showing or not c.enabled:
        return False
    # A displayed/enabled control with an unrecognized or ambiguous action is
    # not a transient rendering condition. Fail closed without invoking it.
    require(len(c.actions)==1,"unexpected_native_action")
    action_index(c, OPEN_ACTIONS, allow_unnamed=False)
    return True


def accept_ready_open(observe, invoke, *, seconds=6, now=time.monotonic, pause=time.sleep):
    """Read-only bounded polls of an independently guarded, unique Open.

    Every observation must revalidate owned active modal and exact selected
    directory evidence; a guard failure is fatal, not a condition to wait out.
    An initially unavailable/disabled Open may become ready after GTK
    evaluates the selection. Only one invocation, never a retry or fallback.
    """
    deadline = now() + seconds
    while now() < deadline:
        pair = observe()
        if now() >= deadline:
            break
        if chooser_open_ready(pair):
            final = observe()
            if now() >= deadline:
                break
            require(chooser_open_ready(final) and final[1].actions == pair[1].actions,
                    "chooser_open_changed_before_accept")
            invoke(final)
            return
        remaining = deadline - now()
        if remaining > 0:
            pause(min(.2, remaining))
    raise GateError("chooser_open_not_ready")


# The fixture parent is independently bound to its absolute private HOME and
# four real directory identities. The random, visible marker is NOT a source
# record or a possible selected target.
FOLDER_KEYS = frozenset(("source", "snapshot", "stage", "marker"))


def private_directory_identity(path):
    require(isinstance(path, Path) and path.is_absolute() and path.resolve(strict=True)==path,
            "unsafe_synthetic_destination")
    info=path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)&0o077==0,
            "unsafe_synthetic_destination")
    return (info.st_dev,info.st_ino)


@dataclass(frozen=True)
class PrivateHomeProof:
    home: Path
    marker: Path
    identities: tuple

    @property
    def names(self):
        return {"source":"frozen-source","snapshot":"snapshot","stage":"stage","marker":self.marker.name}

    def verify(self):
        paths=(self.home,*(self.home/self.names[k] for k in ("source","snapshot","stage","marker")))
        require(tuple(private_directory_identity(p) for p in paths)==self.identities and
                not any(self.marker.iterdir()), "unsafe_synthetic_destination")


def capture_private_home(home, marker):
    require(isinstance(home,Path) and isinstance(marker,Path) and marker.parent==home and
            re.fullmatch(r"ob-home-proof-[a-f0-9]{32}",marker.name), "unsafe_synthetic_destination")
    paths=(home,home/"frozen-source",home/"snapshot",home/"stage",marker)
    proof=PrivateHomeProof(home,marker,tuple(private_directory_identity(p) for p in paths))
    require(len(set(proof.identities))==len(paths),"unsafe_synthetic_destination")
    proof.verify()
    return proof


@dataclass(frozen=True)
class FolderRow:
    # Only recognized fixture keys are retained: never raw displayed filenames.
    key: str
    index: int
    showing: bool
    enabled: bool
    selectable: bool


@dataclass(frozen=True)
class FolderListEvidence:
    home_selected: bool
    row_count: int
    column_count: int
    name_column: int
    rows: tuple[FolderRow,...]
    selected_rows: tuple[int,...]
    selected_row_flags: tuple[int,...]
    entry_mode: str # empty / target / target_slash / other / unavailable


def proven_folder_row(e, target, *, after=False):
    require(target in ("snapshot","stage"),"unsafe_synthetic_destination")
    if e is None:
        return None
    require(0<=e.row_count<=64 and 1<=e.column_count<=12 and 0<=e.name_column<e.column_count,
            "chooser_file_table_bound")
    require(all(r.key in FOLDER_KEYS and 0<=r.index<e.row_count for r in e.rows),
            "chooser_folder_row_unproven")
    require(len({r.key for r in e.rows})==len(e.rows) and len({r.index for r in e.rows})==len(e.rows),
            "chooser_folder_row_ambiguous")
    require(len(set(e.selected_rows))==len(e.selected_rows) and
            all(0<=i<e.row_count for i in e.selected_rows) and
            tuple(sorted(e.selected_rows))==tuple(sorted(e.selected_row_flags)),
            "chooser_selection_readback_failed")
    if not e.home_selected or {r.key for r in e.rows}!=FOLDER_KEYS or any(
            not(r.showing and r.enabled and r.selectable) for r in e.rows):
        return None
    row=next(r.index for r in e.rows if r.key==target)
    if after:
        require(e.selected_rows==(row,) and e.entry_mode in TARGET_ENTRY_MODES,"chooser_selection_readback_failed")
    else:
        require(len(e.selected_rows)<=1 and row not in e.selected_rows and
                all(i in {r.index for r in e.rows} for i in e.selected_rows) and e.entry_mode=="empty",
                "chooser_selection_precondition_failed")
    return row


def select_proven_folder(observe, select, target, *, seconds=8, now=time.monotonic, pause=time.sleep):
    """Only a single actual Table.add_row_selection after two fresh proofs."""
    deadline=now()+seconds
    while now()<deadline:
        pair=observe()
        row=proven_folder_row(pair[1] if pair else None,target)
        if now()>=deadline:
            break
        if row is not None:
            current=observe()
            if now()>=deadline:
                break
            require(current is not None and current[1]==pair[1] and
                    proven_folder_row(current[1],target)==row,"chooser_folder_row_changed")
            require(bool(select(current[0],row)),"chooser_selection_rejected")
            # This is an actual GTK selection, not an activation or a guessed
            # path. Require immediate independent readback; never select again.
            result=observe()
            require(result is not None and proven_folder_row(result[1],target,after=True)==row,
                    "chooser_selection_readback_failed")
            return row
        remaining=deadline-now()
        if remaining>0:
            pause(min(.2,remaining))
    raise GateError("chooser_folder_list_not_proven")


@dataclass(frozen=True)
class WindowEvidence:
    xid: int
    pid: int
    title: str
    transient_for: int


def parse_window_properties(text):
    # Require exactly one X11 transient owner and process identity property.
    owners = re.findall(r"(?m)^WM_TRANSIENT_FOR\(WINDOW\): window id # (0x[0-9a-fA-F]+)\s*$", text)
    pids = re.findall(r"(?m)^_NET_WM_PID\(CARDINAL\) = ([0-9]+)\s*$", text)
    require(len(owners) == len(pids) == 1, "chooser_owner_unproven")
    return int(owners[0], 16), int(pids[0])


def prove_owned_modal(window, *, expected_pid, main_xid, title, atspi_pid, atspi_role):
    require(title in CHOOSER_TITLES and window.title == title and
            window.xid > 0 and window.xid != main_xid and main_xid > 0 and
            window.pid == expected_pid == atspi_pid and window.transient_for == main_xid and
            atspi_role in {"file-chooser", "dialog"}, "chooser_owner_unproven")


def verify_review_manifest(manifest, *, source, plan, expected_groups):
    require(type(manifest) is dict and set(manifest) == {
        "schema", "kind", "sourceSha256", "approvedPlanSha256", "groups", "applyAllowed"
    } and manifest["schema"] == 1 and manifest["kind"] == "openbrowser-legacy-group-metadata-stage" and
            manifest["sourceSha256"] == source and manifest["approvedPlanSha256"] == plan and
            manifest["applyAllowed"] is False and type(manifest["groups"]) is list and
            len(manifest["groups"]) == len(expected_groups), "stage_manifest_invalid")
    actual = {}
    used = set()
    for row in manifest["groups"]:
        require(type(row) is dict and set(row) == {"sourceRow", "legacyId", "targetId", "name"} and
                row["legacyId"] in expected_groups and row["legacyId"] not in used and
                row["name"] == expected_groups[row["legacyId"]] and
                type(row["targetId"]) is str and re.fullmatch("[0-9a-f]{32}", row["targetId"]) and
                row["targetId"] not in actual and type(row["sourceRow"]) is str and
                re.fullmatch("[1-9][0-9]*", row["sourceRow"]), "stage_manifest_invalid")
        used.add(row["legacyId"])
        actual[row["targetId"]] = row["name"]
    require(used == set(expected_groups), "stage_manifest_invalid")
    return actual
