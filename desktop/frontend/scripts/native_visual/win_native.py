"""Native UI Automation + PrintWindow. Never capture the desktop or send global input."""
import ctypes as C
from ctypes import wintypes as W
import os
import contextlib
import time

# Set physical-coordinate mode before importing pywinauto, which sets a default DPI context.
u = C.WinDLL("user32", use_last_error=True)
u.SetProcessDpiAwarenessContext.argtypes = [W.HANDLE]
u.SetProcessDpiAwarenessContext(W.HANDLE(-4))
import win32api
import win32con
import win32gui
import win32process
from PIL import Image
from pywinauto import Desktop
from pywinauto.uia_defines import NoPatternInterfaceError

TITLE = "OpenBrowser (migration preview)"
u.PrintWindow.argtypes = [W.HWND, W.HDC, W.UINT]
u.GetDpiForWindow.argtypes = [W.HWND]
gdi = C.WinDLL("gdi32", use_last_error=True)
gdi.CreateCompatibleDC.argtypes = [W.HDC]
gdi.CreateCompatibleDC.restype = W.HDC
gdi.SelectObject.argtypes = [W.HDC,W.HANDLE]
gdi.SelectObject.restype = W.HANDLE
gdi.DeleteObject.argtypes = [W.HANDLE]
gdi.DeleteDC.argtypes = [W.HDC]


class BitmapInfoHeader(C.Structure):
    _fields_ = [("size",W.DWORD),("width",W.LONG),("height",W.LONG),
                ("planes",W.WORD),("bitCount",W.WORD),("compression",W.DWORD),
                ("imageSize",W.DWORD),("xppm",W.LONG),("yppm",W.LONG),("used",W.DWORD),("important",W.DWORD)]


# For a 32-bit BI_RGB DIB only the header is required (no color table).
gdi.CreateDIBSection.argtypes = [W.HDC, C.POINTER(BitmapInfoHeader), W.UINT,
                                  C.POINTER(C.c_void_p), W.HANDLE, W.DWORD]
gdi.CreateDIBSection.restype = W.HANDLE


class Native:
    def __init__(self, process):
        self.hwnd = 0
        # Keep the object from construction only on success.
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError("preview exited before presenting a window")
            windows = []
            def consider(h, _):
                if (win32process.GetWindowThreadProcessId(h)[1] == process.pid
                        and win32gui.IsWindowVisible(h) and win32gui.GetWindowText(h) == TITLE):
                    windows.append(h)
            win32gui.EnumWindows(consider, None)
            if len(windows) == 1:
                self.hwnd = windows[0]
                break
            time.sleep(.4)
        if not self.hwnd:
            raise RuntimeError("owned, visible Wails HWND not found")
        if u.GetDpiForWindow(self.hwnd) != 96:
            raise RuntimeError("requires Windows desktop at 100% (96 DPI)")
        self.root = Desktop(backend="uia").window(handle=self.hwnd).wrapper_object()

    def _nodes(self, **criteria):
        return self.root.descendants(**criteria)

    def button(self, names, open_menu=False):
        # Chromium exposes aria-haspopup buttons through different native
        # patterns. Menu entry roles may be MenuItem after the shell update.
        seen = [b for b in self._nodes() if b.element_info.name in names]
        hits = [b for b in seen if b.element_info.control_type in ("Button", "MenuItem", "SplitButton", "Custom")
                and b.is_visible() and b.is_enabled()]
        if len(hits) == 1:
            target = hits[0]
            if open_menu:
                try:
                    expand = target.iface_expand_collapse
                except NoPatternInterfaceError:
                    expand = None
                if expand is not None:
                    expand.Expand()
                    return True
            target.iface_invoke.Invoke()
            return True
        if hits:
            raise RuntimeError(f"ambiguous native action: {names!r}")
        if seen:
            raise RuntimeError(f"named control not actionable: {[(x.element_info.control_type, x.is_visible(), x.is_enabled()) for x in seen]}")
        return False

    def marker(self, text):
        return any(n.element_info.name == text and n.is_visible() for n in self._nodes())

    def geometry(self):
        docs = [n for n in self._nodes(control_type="Document") if n.is_visible()]
        if len(docs) != 1:
            raise RuntimeError("unique UIA WebView document bounds unavailable")
        rect = docs[0].rectangle()
        x, y = win32gui.ClientToScreen(self.hwnd, (0, 0))
        _, _, w, h = win32gui.GetClientRect(self.hwnd)
        a, b, c, d = win32gui.GetWindowRect(self.hwnd)
        return {"outer": [c-a,d-b], "client": [w,h],
                "contentInClient": [rect.left-x,rect.top-y,rect.width(),rect.height()],
                "dpi": 96, "boundsSource": "UIA Document / Win32 client"}

    def resize(self, dx, dy):
        a,b,c,d = win32gui.GetWindowRect(self.hwnd)
        # No user-desktop capture or coordinate clicks; preserve Z order.
        win32gui.SetWindowPos(self.hwnd, 0, 0, 0, c-a+dx, d-b+dy,
                              win32con.SWP_NOZORDER | win32con.SWP_NOACTIVATE | win32con.SWP_NOMOVE)

    def image(self, geom):
        w,h = geom["client"]
        mem = gdi.CreateCompatibleDC(None)
        if not mem:
            raise C.WinError(C.get_last_error())
        bmp = previous = None
        try:
            desc = BitmapInfoHeader()
            desc.size, desc.width, desc.height = C.sizeof(desc), w, -h  # top-down pixels
            desc.planes, desc.bitCount = 1, 32
            bits = C.c_void_p()
            bmp = gdi.CreateDIBSection(mem, C.byref(desc), 0, C.byref(bits), None, 0)
            if not bmp or not bits.value:
                raise C.WinError(C.get_last_error())
            previous = gdi.SelectObject(mem, bmp)
            if not previous or previous == C.c_void_p(-1).value or not u.PrintWindow(self.hwnd, mem, 3):  # PW_CLIENTONLY | PW_RENDERFULLCONTENT
                raise RuntimeError("Win32 PrintWindow rejected client capture")
            gdi.GdiFlush()
            return Image.frombytes("RGB", (w,h), C.string_at(bits, w*h*4), "raw", "BGRX")
        finally:
            if previous:
                gdi.SelectObject(mem, previous)
            if bmp:
                gdi.DeleteObject(bmp)
            gdi.DeleteDC(mem)

    def close(self):
        win32gui.PostMessage(self.hwnd, win32con.WM_CLOSE, 0, 0)


@contextlib.contextmanager
def disposable_display(size, report, enabled):
    """Temporary supported mode change only in a disposable hosted Actions runner."""
    current = win32api.EnumDisplaySettings(None, win32con.ENUM_CURRENT_SETTINGS)
    resolution = lambda m: [m.PelsWidth, m.PelsHeight]
    info = {"before":resolution(current), "requestedContent":list(size), "changed":False}
    report["display"] = info
    changed = False
    try:
        if not enabled:
            info["reason"] = "display change not requested"
        elif os.environ.get("GITHUB_ACTIONS")!="true" or os.environ.get("RUNNER_ENVIRONMENT")!="github-hosted":
            raise RuntimeError("temporary display change restricted to GitHub-hosted disposable runners")
        elif len(win32api.EnumDisplayMonitors()) != 1:
            info["reason"] = "requires exactly one monitor"
        elif current.PelsWidth >= size[0]+32 and current.PelsHeight >= size[1]+80:
            info["reason"] = "current mode already sufficient"
        else:
            modes = []
            for i in range(512):
                try:
                    m = win32api.EnumDisplaySettings(None, i)
                except Exception:
                    break
                if m.PelsWidth >= size[0]+32 and m.PelsHeight >= size[1]+80 and (
                        m.BitsPerPel == current.BitsPerPel and m.DisplayOrientation == current.DisplayOrientation):
                    modes.append(m)
            for m in sorted(modes, key=lambda m:(m.PelsWidth*m.PelsHeight, abs(m.DisplayFrequency-current.DisplayFrequency))):
                if win32api.ChangeDisplaySettings(m, win32con.CDS_TEST) != 0:
                    continue
                if win32api.ChangeDisplaySettings(m, 0) == 0: # no CDS_UPDATEREGISTRY
                    changed = True
                    info["changed"] = True
                    time.sleep(2)
                    break
            if not changed:
                info["reason"] = "no larger supported mode; do not fake viewport"
        info["during"] = resolution(win32api.EnumDisplaySettings(None,win32con.ENUM_CURRENT_SETTINGS))
        yield
    finally:
        if changed:
            try:
                if win32api.ChangeDisplaySettings(current, 0) != 0:
                    raise RuntimeError("display mode restore rejected")
                time.sleep(1)
                restored = resolution(win32api.EnumDisplaySettings(None,win32con.ENUM_CURRENT_SETTINGS))
                info["restored"] = restored
                if restored != info["before"]:
                    raise RuntimeError("display mode restore mismatch")
            except Exception as e:
                report["cleanupErrors"].append(f"display restore: {type(e).__name__}: {e!r}")
