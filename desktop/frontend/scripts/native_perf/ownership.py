"""Observe, never kill, transitive children proven from the launched handle."""
import time
import os
import sys
from metrics import ProcessReading, Sample

MAX_PROCESSES=4096


def key_of(proc):
    return proc.pid, proc.create_time()


def classify(variant, root, identity, name, platform="win32"):
    if identity==root:
        return "host"
    name=name.lower()
    if variant=="wails" and name=="msedgewebview2.exe":
        return "webview2"
    if variant=="wails" and platform=="linux" and name in ("webkitwebprocess","webkitnetworkprocess","webkitgpuprocess"):
        return "webkitgtk"
    if variant=="legacy" and name in ("electron.exe","electron"):
        return "electronChildren"
    return "otherOwned"


class Observer:
    def __init__(self, psutil, popen, variant):
        self.ps=psutil
        self.popen=popen
        self.variant=variant
        if popen.poll() is not None:
            raise RuntimeError("host exited before identity capture")
        proc=psutil.Process(popen.pid)
        self.root=key_of(proc)
        self.known={self.root:proc}
        if popen.poll() is not None:
            raise RuntimeError("host exited during identity capture")

    def _alive(self, p, identity):
        return p.is_running() and key_of(p)==identity and p.status()!=self.ps.STATUS_ZOMBIE

    def discover(self):
        issues=[]
        pending=list(self.known.items())
        checked=set()
        while pending:
            identity, p=pending.pop()
            if identity in checked:
                continue
            checked.add(identity)
            try:
                if not self._alive(p,identity):
                    continue
                if identity==self.root and self.popen.poll() is not None:
                    continue
                for child in p.children(recursive=False):
                    kid=key_of(child)
                    if not self._alive(p,identity) or child.ppid()!=p.pid or kid[1]<identity[1]:
                        issues.append("unstable parent-child identity")
                        continue
                    if kid not in self.known:
                        if len(self.known)>=MAX_PROCESSES:
                            raise RuntimeError("owned descendant observation capacity exceeded")
                        self.known[kid]=child
                        pending.append((kid,child))
            except self.ps.NoSuchProcess:
                issues.append("process disappeared during discovery")
            except self.ps.AccessDenied:
                issues.append("owned process discovery denied")
        return issues

    def sample(self):
        issues=self.discover()
        rows={}
        start=time.monotonic()
        for identity,p in self.known.items():
            try:
                if not self._alive(p,identity):
                    continue
                with p.oneshot():
                    # Linux process comm can be truncated or rewritten by Electron.
                    # Count engine role by the actual owned executable basename.
                    name=os.path.basename(p.exe()) if sys.platform=="linux" and identity!=self.root else p.name()
                    group=classify(self.variant,self.root,identity,name,sys.platform)
                    times=p.cpu_times()
                    reading=ProcessReading(group,p.memory_info().rss,times.user+times.system)
                if self._alive(p,identity):
                    rows[identity]=reading
                else:
                    issues.append("process disappeared while sampled")
            except self.ps.NoSuchProcess:
                issues.append("process disappeared while sampled")
            except self.ps.AccessDenied:
                issues.append("owned process counters denied")
        if self.root not in rows or self.popen.poll() is not None:
            issues.append("host identity not observed")
        return Sample((start+time.monotonic())/2,rows,tuple(issues))

    def remaining(self):
        # Call only after a final discovery while host still running. Process
        # identities already known are checked independently even if reparented.
        remaining=[]
        for identity,p in self.known.items():
            if identity==self.root:
                continue
            try:
                if self._alive(p,identity):
                    remaining.append(p)
            except self.ps.NoSuchProcess:
                pass
            except self.ps.AccessDenied:
                # Uncertain means workspace is NOT releasable.
                remaining.append(p)
        return remaining
