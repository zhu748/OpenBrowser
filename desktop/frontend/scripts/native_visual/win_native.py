"""Native UI Automation + PrintWindow. Never capture the desktop or send global input."""
import ctypes as C
from ctypes import wintypes as W
import time

# Set physical-coordinate mode before importing pywinauto, which sets a default DPI context.
u = C.WinDLL("user32", use_last_error=True)
u.SetProcessDpiAwarenessContext.argtypes = [W.HANDLE]
u.SetProcessDpiAwarenessContext(W.HANDLE(-4))
import win32con
import win32gui
import win32process
from PIL import Image
from pywinauto import Desktop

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

    def button(self, names):
        hits = [b for b in self._nodes(control_type="Button") if b.element_info.name in names
                and b.is_visible() and b.is_enabled()]
        if len(hits) == 1:
            hits[0].invoke()
            return True
        if hits:
            raise RuntimeError("ambiguous native button")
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
            if not previous or not u.PrintWindow(self.hwnd, mem, 3):  # PW_CLIENTONLY | PW_RENDERFULLCONTENT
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
