"""X11 owned window drawable + GTK/AT-SPI document bounds. Run under private Xvfb/DBus."""
import io
import subprocess
import time

import gi
gi.require_version("Atspi", "2.0")
gi.require_version("Gdk", "3.0")
gi.require_version("GdkX11", "3.0")
from gi.repository import Atspi, Gdk, GdkX11
from PIL import Image

TITLE = "OpenBrowser (migration preview)"


def output(cmd):
    return subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=10)


class Native:
    def __init__(self, process):
        display = Gdk.Display.get_default()
        if display is None or not isinstance(display, GdkX11.X11Display):
            raise RuntimeError("private X11 display required")
        Atspi.init()
        desktop = Atspi.get_desktop(0)
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError("preview exited before presenting a window")
            try:
                # xdotool normally ORs search options; require *all*.
                ids = output(["xdotool", "search", "--onlyvisible", "--all", "--pid", str(process.pid),
                              "--name", "^OpenBrowser \\(migration preview\\)$"]).split()
            except subprocess.CalledProcessError:
                ids = []
            if len(ids) == 1:
                self.xid = int(ids[0])
                self.window = GdkX11.X11Window.foreign_new_for_display(display, self.xid)
                for i in range(desktop.get_child_count()):
                    app = desktop.get_child_at_index(i)
                    if not app or app.get_process_id() != process.pid:
                        continue
                    for j in range(app.get_child_count()):
                        frame = app.get_child_at_index(j)
                        if frame and frame.get_name() == TITLE and self.window:
                            self.frame = frame
                            return
            time.sleep(.4)
        raise RuntimeError("owned Wails X11 window and its AT-SPI frame not found")

    def _nodes(self):
        stack = [self.frame]
        total = 0
        while stack:
            n = stack.pop()
            total += 1
            if total > 3000:
                raise RuntimeError("unexpected accessibility tree size")
            if n is None:
                continue
            yield n
            for i in range(n.get_child_count()-1, -1, -1):
                stack.append(n.get_child_at_index(i))

    def _visible(self, n):
        return n.get_state_set().contains(Atspi.StateType.SHOWING)

    def button(self, names, open_menu=False):
        hits = [n for n in self._nodes() if n.get_role() in (Atspi.Role.PUSH_BUTTON, Atspi.Role.TOGGLE_BUTTON, Atspi.Role.MENU_ITEM) and self._visible(n)
                and n.get_name() in names and n.get_state_set().contains(Atspi.StateType.ENABLED)]
        if len(hits) == 1:
            action = hits[0].get_action_iface()
            if not action or not action.get_n_actions() or not action.do_action(0):
                raise RuntimeError("AT-SPI rejected button invocation")
            return True
        if hits:
            raise RuntimeError("ambiguous native button")
        return False

    def marker(self, text):
        for n in self._nodes():
            if not self._visible(n):
                continue
            if n.get_name() == text:
                return True
            ti = n.get_text_iface()
            # Accessible.get_text is the interface lookup, not Text.get_text.
            # Resolve on the interface explicitly (GI exposes both names on
            # AtspiAccessible as it implements AtspiText).
            if (ti and Atspi.Text.get_character_count(ti) == len(text)
                    and Atspi.Text.get_text(ti, 0, len(text)) == text):
                return True
        return False

    def geometry(self):
        docs = [n for n in self._nodes() if n.get_role() in (Atspi.Role.DOCUMENT_WEB, Atspi.Role.DOCUMENT_FRAME)
                and self._visible(n)]
        if len(docs) != 1:
            raise RuntimeError("unique AT-SPI WebKit document bounds unavailable")
        r = docs[0].get_component_iface().get_extents(Atspi.CoordType.SCREEN)
        # Foreign GDK windows cache dimensions; query X synchronously for each resize.
        obs = dict(x.split(b"=",1) for x in output(["xdotool","getwindowgeometry","--shell",str(self.xid)]).splitlines() if b"=" in x)
        x,y = self.window.get_origin()[-2:]
        return {"client":[int(obs[b"WIDTH"]),int(obs[b"HEIGHT"])], "contentInClient":[r.x-x,r.y-y,r.width,r.height],
                "gdkScale":self.window.get_scale_factor(), "boundsSource":"AT-SPI Document / X11 client drawable"}

    def resize(self, dx, dy):
        g = self.geometry()["client"]
        output(["xdotool","windowsize",str(self.xid),str(g[0]+dx),str(g[1]+dy)])

    def image(self, geom):
        raw = output(["xwd", "-silent", "-nobdrs", "-id", str(self.xid)])
        png = subprocess.run(["convert", "xwd:-", "png:-"], input=raw, capture_output=True, check=True, timeout=10).stdout
        with Image.open(io.BytesIO(png)) as im:
            return im.convert("RGB")

    def close(self):
        output(["wmctrl", "-ic", hex(self.xid)])
