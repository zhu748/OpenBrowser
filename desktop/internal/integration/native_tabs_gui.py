"""Test-only native actions on one owned X11 window and one tab strip."""
import re
import sys
import time

# The exact window/focus helper is embedded ahead of this module by Go,
# with its command-line entry point disabled by importing into a namespace.
A = 'OpenBrowser synthetic tab A'
B = 'OpenBrowser synthetic tab B'


def tab_shape(rows, expected):
    """Rows are (name, selected) from direct PAGE_TAB siblings only."""
    if sum(selected for _, selected in rows) != 1:
        return False
    if expected == 'a':
        return rows == [(A, True)]
    if expected == 'new':
        return len(rows) == 2 and rows[0] == (A, False) and rows[1][0] not in (A, B) and rows[1][1]
    if expected == 'b':
        return rows == [(A, False), (B, True)]
    return False


def verify_window(pid, xid):
    actual = window(pid)
    if xid and actual != xid:
        raise RuntimeError('native_tabs_unconfirmed')
    return actual


def tab_rows(pid, xid):
    import pyatspi as at
    verify_window(pid, xid)
    desktop = at.Registry.getDesktop(0)
    apps = [a for a in desktop if a.get_process_id() == pid]
    if len(apps) != 1:
        raise RuntimeError('native_tabs_unconfirmed')
    frames = [n for n in apps[0] if n.getRole() == at.ROLE_FRAME and n.getState().contains(at.STATE_SHOWING)]
    if len(frames) != 1:
        raise RuntimeError('native_tabs_unconfirmed')
    pending = [(frames[0], 0)]
    lists = []
    count = 0
    while pending:
        node, depth = pending.pop()
        count += 1
        if node is None or count > 5000 or depth > 30 or node.childCount > 500:
            raise RuntimeError('native_tabs_unconfirmed')
        if node.getRole() == at.ROLE_PAGE_TAB_LIST and node.getState().contains(at.STATE_SHOWING):
            lists.append(node)
        pending.extend((node[i], depth + 1) for i in range(node.childCount))
    if len(lists) != 1 or lists[0].childCount not in (1, 2):
        raise RuntimeError('native_tabs_unconfirmed')
    rows = []
    for node in lists[0]:
        state = node.getState()
        if node.getRole() != at.ROLE_PAGE_TAB or not state.contains(at.STATE_SHOWING):
            raise RuntimeError('native_tabs_unconfirmed')
        rows.append((node.name, state.contains(at.STATE_SELECTED)))
    verify_window(pid, xid)
    return rows


def require_tabs(pid, xid, expected):
    until = time.monotonic() + 15
    while time.monotonic() < until:
        try:
            if tab_shape(tab_rows(pid, xid), expected):
                return
        except Exception:
            pass
        time.sleep(.3)
    raise RuntimeError('native_tabs_unconfirmed')


def owned_key(pid, xid, *keys):
    if focus(pid) != xid or verify_window(pid, xid) != xid or command('getwindowfocus') != xid:
        raise RuntimeError('native_tabs_unconfirmed')
    command('key', '--clearmodifiers', *keys)


def owned_navigate(pid, xid, url, label):
    if not re.fullmatch(r'http://127\.0\.0\.1:[1-9][0-9]{0,4}/tabs/'+label+r'/[0-9a-f]{48}', url):
        raise RuntimeError('native_tabs_unconfirmed')
    port = int(url.split(':')[2].split('/')[0])
    if port > 65535:
        raise RuntimeError('native_tabs_unconfirmed')
    owned_key(pid, xid, 'ctrl+l')
    if verify_window(pid, xid) != xid or command('getwindowfocus') != xid:
        raise RuntimeError('native_tabs_unconfirmed')
    command('type', '--clearmodifiers', '--', url)
    if verify_window(pid, xid) != xid or command('getwindowfocus') != xid:
        raise RuntimeError('native_tabs_unconfirmed')
    command('key', '--clearmodifiers', 'Return')


def main():
    pid, xid, mode = int(sys.argv[1]), sys.argv[2], sys.argv[3]
    if pid < 2 or (xid and not re.fullmatch('[1-9][0-9]{0,15}', xid)):
        raise RuntimeError('native_tabs_unconfirmed')
    w = verify_window(pid, xid)
    if mode == 'first' and not xid and len(sys.argv) == 5:
        owned_navigate(pid, w, sys.argv[4], 'a')
    elif not xid:
        raise RuntimeError('native_tabs_unconfirmed')
    elif mode == 'second' and len(sys.argv) == 5:
        require_tabs(pid, w, 'a')
        owned_key(pid, w, 'ctrl+t')
        require_tabs(pid, w, 'new')
        owned_navigate(pid, w, sys.argv[4], 'b')
    elif mode == 'close' and len(sys.argv) == 4:
        require_tabs(pid, w, 'b')
        owned_key(pid, w, 'ctrl+w')
        require_tabs(pid, w, 'a')
    elif mode == 'reload' and len(sys.argv) == 4:
        require_tabs(pid, w, 'a')
        owned_key(pid, w, 'ctrl+r')
    elif mode == 'quit' and len(sys.argv) == 4:
        require_tabs(pid, w, 'a')
        owned_key(pid, w, 'ctrl+shift+q')
        print(w)
        return
    else:
        raise RuntimeError('native_tabs_unconfirmed')
    print(verify_window(pid, w))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Never raw tree, title, PID, URL, challenge or process text.
        print('native_tabs_unconfirmed')
        sys.exit(2)
