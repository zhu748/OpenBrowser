"""Pure menu policy used by the real AT-SPI adapter; no desktop input here."""
from dataclasses import dataclass

TRIGGER = "本地工作区菜单"
SETTINGS = "设置"
MIGRATION = "迁移预演"
MENU = "本地工作区"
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


def trigger(controls):
    # WebKit maps a button with aria-haspopup to AT-SPI ComboBox in some
    # versions; this doesn't authorize arbitrary combobox interaction.
    return unique(controls, lambda c: c.name==TRIGGER and c.showing and c.enabled
                  and c.role in TRIGGER_ROLES and not c.editable
                  and (c.role!="combo-box" or c.has_popup or c.expandable))


def settings(controls, name=SETTINGS):
    # An exact MenuItem is itself semantically a menu entry. Alternative
    # push-button presentation must be within the named workspace menu.
    return unique(controls, lambda c: c.name==name and c.showing and c.enabled
                  and c.role in ENTRY_ROLES and (c.role=="menu-item" or c.within_workspace_menu))


def choose_action(control, opening):
    actions = tuple(a.strip().lower() for a in control.actions)
    for name in OPEN_ACTIONS if opening else ENTRY_ACTIONS:
        if actions.count(name)==1:
            return actions.index(name)
    # A single native default action on a recognized interactive role is
    # unambiguous. Do not guess among several unrelated action indices.
    if len(actions)==1 and actions[0] and actions[0] not in ("collapse","close","hide","dismiss","delete","remove"):
        return 0
    raise RuntimeError("no unique allowed workspace menu action")


def navigate(read, invoke, wait, ready, entry=SETTINGS):
    if entry not in (SETTINGS,MIGRATION):
        raise ValueError("unapproved workspace menu entry")
    """Open once, then await the actual named menu item and page readiness."""
    if ready():
        return
    already_visible = settings(read(),entry)
    if not already_visible:
        target = wait(lambda: trigger(read()), "named workspace popup unavailable")
        node, control = target
        if not control.expanded:
            invoke(node, choose_action(control, opening=True))
        # Never repeatedly toggle a popup while its children are appearing.
        already_visible = wait(lambda: settings(read(),entry), "named settings menu item unavailable")
    node, control = already_visible
    invoke(node, choose_action(control, opening=False))
    wait(ready, "requested page marker not confirmed after menu selection")
