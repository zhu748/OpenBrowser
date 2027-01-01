import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from ownership import Observer


class Gone(Exception): pass
class Denied(Exception): pass


class FakeProcess:
    def __init__(self,ps,pid,born):
        self.ps,self.pid,self.born=ps,pid,born

    def _state(self):
        if self.pid not in self.ps.rows or self.ps.rows[self.pid]["born"]!=self.born:
            raise Gone()
        return self.ps.rows[self.pid]

    def create_time(self): return self.born
    def is_running(self):
        try: self._state();return True
        except Gone: return False
    def status(self): return "running"
    def children(self,recursive=False):
        self._state()
        if recursive: raise AssertionError("recursive enumeration must be explicitly owned")
        return [self.ps.Process(pid) for pid,v in self.ps.rows.items() if v["ppid"]==self.pid]
    def ppid(self): return self._state()["ppid"]
    def name(self): return self._state()["name"]
    def exe(self): return "/fixture/"+self.name()
    def oneshot(self): return nullcontext()
    def cpu_times(self): return SimpleNamespace(user=1,system=1)
    def memory_info(self):
        if self._state().get("deny"): raise Denied()
        return SimpleNamespace(rss=100)


class FakePS:
    STATUS_ZOMBIE="zombie"
    NoSuchProcess=Gone
    AccessDenied=Denied

    def __init__(self):
        self.rows={1:{"ppid":0,"born":10.,"name":"preview.exe"},
                   2:{"ppid":1,"born":11.,"name":"msedgewebview2.exe"},
                   3:{"ppid":2,"born":12.,"name":"msedgewebview2.exe"},
                   4:{"ppid":99,"born":12.,"name":"msedgewebview2.exe"}}
    def Process(self,pid):
        return FakeProcess(self,pid,self.rows[pid]["born"])


class FakePopen:
    pid=1
    stopped=False
    def poll(self): return 0 if self.stopped else None


class OwnershipTests(unittest.TestCase):
    def test_discover_only_proved_children_and_retain_reparented_identity(self):
        ps=FakePS();launch=FakePopen()
        observer=Observer(ps,launch,"wails")
        sample=observer.sample()
        self.assertEqual(set(sample.rows),{(1,10.),(2,11.),(3,12.)})
        # Surviving descendant moves to another parent. Once proved by the
        # original owner chain it is still counted and awaited.
        ps.rows[3]["ppid"]=99
        self.assertIn((3,12.),observer.sample().rows)
        # PID 3 reused by unrelated process, not discovered or awaited.
        ps.rows[3]["born"]=30.
        self.assertNotIn((3,30.),observer.sample().rows)
        self.assertNotIn(3,[p.pid for p in observer.remaining()])
        self.assertNotIn(4,[p.pid for p in observer.remaining()])

    def test_denied_counter_and_lost_host_explicitly_flagged(self):
        ps=FakePS();launch=FakePopen()
        observer=Observer(ps,launch,"wails")
        ps.rows[2]["deny"]=True
        sample=observer.sample()
        self.assertIn("owned process counters denied",sample.issues)
        self.assertNotIn((2,11.),sample.rows)
        launch.stopped=True
        self.assertIn("host identity not observed",observer.sample().issues)


if __name__=="__main__":
    unittest.main()
