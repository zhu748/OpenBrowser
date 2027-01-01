"""Same scoped X11/AT-SPI driver for legacy Electron and native WebKitGTK."""
import re
import time
import subprocess
from linux_native import Native, Atspi, Gdk, GdkX11, output


class NativeLinux(Native):
    def __init__(self,proc,title):
        self.perf_process=proc
        display=Gdk.Display.get_default()
        if display is None or not isinstance(display,GdkX11.X11Display):
            raise RuntimeError("private X11 display required")
        Atspi.init()
        desktop=Atspi.get_desktop(0)
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError("native application exited before window")
            try:
                ids=output(["xdotool","search","--onlyvisible","--all","--pid",str(proc.pid),
                            "--name","^"+re.escape(title)+"$"]).split()
            except subprocess.CalledProcessError:
                ids=[]
            if len(ids)==1:
                self.xid=int(ids[0])
                self.window=GdkX11.X11Window.foreign_new_for_display(display,self.xid)
                matches=[]
                for i in range(desktop.get_child_count()):
                    app=desktop.get_child_at_index(i)
                    if not app or app.get_process_id()!=proc.pid:
                        continue
                    for j in range(app.get_child_count()):
                        frame=app.get_child_at_index(j)
                        if frame and frame.get_name()==title and self.window:
                            matches.append(frame)
                if len(matches)==1:
                    self.frame=matches[0]
                    self.verify_owner()
                    return
                if len(matches)>1:
                    raise RuntimeError("ambiguous native accessible frame")
            time.sleep(.4)
        raise RuntimeError("owned X11 application window and AT-SPI frame unavailable")

    def verify_owner(self):
        p=self.perf_process
        if p.poll() is not None or output(["xdotool","getwindowpid",str(self.xid)]).decode().strip()!=str(p.pid):
            raise RuntimeError("owned X11 window identity lost")

    def invoke_route(self,names):
        self.verify_owner()
        self.frame.clear_cache()
        valid_roles={Atspi.Role.PUSH_BUTTON,Atspi.Role.TOGGLE_BUTTON,Atspi.Role.MENU_ITEM,Atspi.Role.LINK}
        candidates=[]
        for node in self._nodes():
            if node.get_name() not in names or not self._visible(node) or not node.get_state_set().contains(Atspi.StateType.ENABLED):
                continue
            if node.get_role() not in valid_roles:
                continue
            action=node.get_action_iface()
            count=Atspi.Action.get_n_actions(action) if action else 0
            if not 0<=count<=12:
                raise RuntimeError("unexpected AT-SPI action count")
            allowed=[i for i in range(count)
                     if (Atspi.Action.get_action_name(action,i) or "").lower() in ("click","press","activate","jump","invoke")]
            if len(allowed)==1:
                candidates.append((node,allowed[0]))
            elif len(allowed)>1:
                raise RuntimeError("ambiguous named AT-SPI action")
        if len(candidates)>1:
            raise RuntimeError("ambiguous named local route")
        if not candidates:
            return False
        self.verify_owner()
        node,i=candidates[0]
        # Recheck the same accessible item before invoking it.
        if node.get_name() not in names or not self._visible(node) or not node.get_state_set().contains(Atspi.StateType.ENABLED):
            raise RuntimeError("native route changed before invocation")
        action=node.get_action_iface()
        if not action or not Atspi.Action.do_action(action,i):
            raise RuntimeError("native route action refused")
        return True

    def close(self):
        self.verify_owner()
        super().close()
