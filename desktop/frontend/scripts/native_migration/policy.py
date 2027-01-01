"""Pure fail-closed policy for the synthetic real GTK group-import harness."""
from dataclasses import dataclass
import re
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


def focused_location(c):
    return (c.role in {"text", "entry"} and c.showing and c.enabled and
            c.editable and c.focused)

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
    action_index(c, OPEN_ACTIONS, allow_unnamed=False)
    return True


def accept_ready_open(observe, invoke, *, seconds=6, now=time.monotonic, pause=time.sleep):
    """Read-only bounded polls of an independently guarded, unique Open.

    Every observation must revalidate owned active modal and exact focused
    location; a guard failure is fatal, not a condition to wait out. An
    initially unavailable/disabled Open may become ready after GTK validates
    the entered directory. Only one invocation, never a retry or fallback.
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
