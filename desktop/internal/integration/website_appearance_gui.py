"""Bounded test-only action on an exact disposable Firefox-family window.
No preference file access, devtools, script injection, debug ports or privacy changes.
"""
import re
import subprocess
import sys
import time


def command(*args):
    return subprocess.check_output(['xdotool', *args], stderr=subprocess.DEVNULL, timeout=4).decode('ascii').strip()


def window(pid):
    until = time.monotonic() + 20
    while time.monotonic() < until:
        try:
            windows = command('search', '--onlyvisible', '--pid', str(pid)).splitlines()
            matches = [x for x in windows if x.isdecimal() and command('getwindowpid', x) == str(pid)]
            if len(matches) == 1:
                return matches[0]
        except subprocess.SubprocessError:
            pass
        time.sleep(.3)
    raise RuntimeError('exact_window_unavailable')


def focus(pid):
    w = window(pid)
    command('windowfocus', '--sync', w)
    if command('getwindowfocus') != w or command('getwindowpid', w) != str(pid):
        raise RuntimeError('window_focus_unconfirmed')
    return w


def key(pid, *keys):
    w = focus(pid)
    if command('getwindowfocus') != w:
        raise RuntimeError('window_focus_unconfirmed')
    command('key', '--clearmodifiers', *keys)


def navigate(pid, url):
    w = focus(pid)
    command('key', '--clearmodifiers', 'ctrl+l')
    if command('getwindowfocus') != w:
        raise RuntimeError('window_focus_unconfirmed')
    command('type', '--clearmodifiers', '--', url)
    if command('getwindowfocus') != w:
        raise RuntimeError('window_focus_unconfirmed')
    command('key', '--clearmodifiers', 'Return')


def choose(pid, label):
    # Native AT-SPI action; no browser automation protocol or script execution.
    import pyatspi
    navigate(pid, 'about:preferences')
    until = time.monotonic() + 25
    while time.monotonic() < until:
        try:
            desktop = pyatspi.Registry.getDesktop(0)
            apps = [a for a in desktop if a.get_process_id() == pid]
            if len(apps) != 1:
                time.sleep(.3)
                continue
            todo = [(apps[0], ())]
            candidates = []
            seen = 0
            while todo and seen < 5000:
                node, parents = todo.pop()
                if node is None:
                    continue
                seen += 1
                if len(parents) > 30:
                    continue
                # Only actionable native radio controls with exact visible
                # names, within the explicitly labelled Website appearance group.
                if node.getRole() == pyatspi.ROLE_RADIO_BUTTON and node.name.strip().casefold() == label:
                    if any('website appearance' in (p.name or '').strip().casefold() and p.getRoleName().casefold() in
                           ('grouping', 'panel', 'section', 'form')
                           for p in parents[-5:]):
                        candidates.append(node)
                if node.childCount > 500:
                    continue
                todo.extend((node[i], parents + (node,)) for i in range(node.childCount))
            if len(candidates) == 1:
                radio = candidates[0]
                states = radio.getState()
                if not states.contains(pyatspi.STATE_ENABLED) or not states.contains(pyatspi.STATE_SENSITIVE):
                    raise RuntimeError('website_appearance_disabled')
                if not states.contains(pyatspi.STATE_CHECKED):
                    action = radio.queryAction()
                    if action.nActions != 1 or action.getName(0).casefold() not in ('click', 'press', 'select', 'check'):
                        raise RuntimeError('website_appearance_action_unconfirmed')
                    if not action.doAction(0):
                        raise RuntimeError('website_appearance_action_failed')
                for _ in range(15):
                    if radio.getState().contains(pyatspi.STATE_CHECKED):
                        return
                    time.sleep(.2)
                raise RuntimeError('website_appearance_selection_unconfirmed')
        except RuntimeError:
            raise
        except Exception:
            # Never emit accessibility tree, browser configuration or UI text.
            pass
        time.sleep(.4)
    raise RuntimeError('website_appearance_ui_unconfirmed')


if __name__ == '__main__':
    try:
        pid = int(sys.argv[1])
        mode = sys.argv[2]
        if pid < 2:
            raise ValueError()
        if mode in ('dark', 'light') and len(sys.argv) == 3:
            choose(pid, mode)
        elif mode == 'page' and len(sys.argv) == 4 and re.fullmatch(r'http://127\.0\.0\.1:[1-9][0-9]{0,4}/appearance/[0-9a-f]{48}', sys.argv[3]):
            navigate(pid, sys.argv[3])
        elif mode == 'quit' and len(sys.argv) == 3:
            key(pid, 'ctrl+shift+q')
        else:
            raise ValueError()
    except Exception as exc:
        # No raw process output or UI data in logs; the Go phase names
        # distinguish window/page/selection/quit evidence.
        codes = {'exact_window_unavailable', 'window_focus_unconfirmed', 'website_appearance_disabled',
                 'website_appearance_action_unconfirmed', 'website_appearance_action_failed',
                 'website_appearance_selection_unconfirmed', 'website_appearance_ui_unconfirmed'}
        print(str(exc) if type(exc) is RuntimeError and str(exc) in codes else 'native_gui_unconfirmed')
        sys.exit(2)
