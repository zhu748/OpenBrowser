"""Pure, exact-name menu policy for the real AT-SPI adapter; no desktop input."""
from dataclasses import dataclass

TRIGGER = "本地工作区菜单"
SETTINGS = "设置"
MIGRATION = "迁移预演"
WINDOW_TEMPLATES = "窗口模板"
MENU = "本地工作区"
APPROVED_ENTRIES = frozenset((SETTINGS, MIGRATION, WINDOW_TEMPLATES))
TRIGGER_ROLES = frozenset(("push-button", "toggle-button", "push-button-menu", "combo-box"))
ENTRY_ROLES = frozenset(("menu-item", "push-button"))
# Explicit actions preferred over toggles, which are attempted at most once.
OPEN_ACTIONS = ("expand", "show menu", "open menu", "open", "press", "click", "activate", "toggle")
ENTRY_ACTIONS = ("activate", "click", "press", "select")


@dataclass(frozen=True)
class Control:
    name: str
    role: str
    showing: bool
    enabled: bool
    expanded: bool = False
    expandable: bool = False
    has_popup: bool = False
    editable: bool = False
    within_workspace_menu: bool = False
    actions: tuple = ()


def unique(controls, predicate):
    hits = [(node,c) for node,c in controls if predicate(c)]
    if len(hits)>1:
        raise RuntimeError("ambiguous workspace menu control")
    return hits[0] if hits else None


def is_trigger(c):
    # WebKit maps a button with aria-haspopup to AT-SPI ComboBox in some
    # versions; this doesn't authorize arbitrary combobox interaction.
    return (c.name == TRIGGER and c.showing and c.enabled and not c.editable
            and c.role in TRIGGER_ROLES
            and (c.role != "combo-box" or c.has_popup or c.expandable))


def is_entry(c, name):
    # A role alone does not prove containment. Both the menu-item and
    # push-button presentation must belong to the visible named workspace menu.
    return (name in APPROVED_ENTRIES and c.name == name and c.showing and c.enabled
            and not c.editable and c.role in ENTRY_ROLES and c.within_workspace_menu)


def trigger(controls):
    return unique(controls, is_trigger)


def settings(controls, name=SETTINGS):
    return unique(controls, lambda c: is_entry(c, name))


def choose_action(control, opening):
    if not (is_trigger(control) if opening else is_entry(control, control.name)):
        raise RuntimeError("unapproved workspace menu control")
    actions = tuple(a.strip().lower() for a in control.actions)
    for name in OPEN_ACTIONS if opening else ENTRY_ACTIONS:
        if actions.count(name)==1:
            return actions.index(name)
    # Actual Ubuntu visual run 53171459081 observed the exact aria-haspopup
    # workspace trigger as ComboBox with the lone named "select" action.
    # Accept only this observed selection form, never unrelated sole actions.
    if opening and control.role == "combo-box" and control.has_popup and actions == ("select",):
        return 0
    # Both themes in the same run observed the exact visible, enabled 设置
    # entry inside the 本地工作区 menu with a *single* AT-SPI action whose
    # action name was the empty string. This is an existing native action
    # interface, not a guessed mouse/key fallback. Limit it to the three
    # explicitly approved menu-item routes; no unnamed trigger/button/other
    # role or multi-action fallback. The caller must still verify its marker.
    if not opening and control.role == "menu-item" and control.actions == ("",):
        return 0
    raise RuntimeError("no unique allowed workspace menu action")


def navigate(read, invoke, wait, ready, entry=SETTINGS):
    """Open once, then await the exact menu item and its actual page marker."""
    if entry not in APPROVED_ENTRIES:
        raise ValueError("unapproved workspace menu entry")
    if ready():
        return
    already_visible = settings(read(),entry)
    if not already_visible:
        node, control = wait(lambda: trigger(read()), "named workspace popup unavailable")
        if not control.expanded:
            invoke(node, control, choose_action(control, opening=True))
        # Never repeatedly toggle a popup while its children are appearing.
        already_visible = wait(lambda: settings(read(),entry), "named workspace menu item unavailable")
    node, control = already_visible
    invoke(node, control, choose_action(control, opening=False))
    wait(ready, "requested page marker not confirmed after menu selection")
