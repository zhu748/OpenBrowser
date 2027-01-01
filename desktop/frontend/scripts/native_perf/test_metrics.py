import unittest
from metrics import ProcessReading, Sample, sample_window, summarize
from ownership import classify, key_of


def sample(t, host=0, child=0, group="webview2", identity=(2,20.0), issue=()):
    return Sample(t,{(1,10.):ProcessReading("host",100,host),identity:ProcessReading(group,300,child)},issue)


class MetricsTests(unittest.TestCase):
    def test_stable_working_set_and_cpu_delta(self):
        w=sample_window([sample(0,1,3),sample(2,1.5,3.5),sample(4,2,5)])
        self.assertEqual(w["groups"]["tree"]["observedWorkingSetMedianBytes"],400)
        self.assertEqual(w["groups"]["tree"]["sampledCpuDeltaSeconds"],3)
        self.assertEqual(w["groups"]["tree"]["sampledMeanCpuCores"],.75)
        self.assertEqual(w["groups"]["host"]["sampledCpuDeltaSeconds"],1)
        self.assertEqual(w["groups"]["webview2"]["sampledCpuDeltaSeconds"],2)
        self.assertFalse(w["groups"]["electronChildren"]["observed"])
        self.assertIsNone(w["groups"]["electronChildren"]["observedWorkingSetMedianBytes"])

    def test_pid_reuse_or_transient_birth_not_hidden(self):
        samples=[sample(0,1,2),sample(2,2,1,identity=(2,21.0)),sample(4,3,2,identity=(2,21.0))]
        w=sample_window(samples)
        self.assertFalse(w["groups"]["tree"]["stableSampledIdentities"])
        self.assertIsNone(w["groups"]["tree"]["sampledCpuDeltaSeconds"])
        self.assertEqual(w["groups"]["tree"]["commonIdentityCpuDeltaLowerBoundSeconds"],2)
        a=sample(0,1,1)
        mid=sample(1,2,2)
        mid.rows[(3,31.)]=ProcessReading("otherOwned",40,0.)
        w=sample_window([a,mid,sample(2,3,3)])
        self.assertFalse(w["groups"]["tree"]["completeSampledCounters"])

    def test_denied_or_non_monotonic_counters_are_not_comparable(self):
        w=sample_window([sample(0,1,1),sample(1,2,2,issue=("owned process counters denied",))])
        self.assertIsNone(w["groups"]["host"]["sampledCpuDeltaSeconds"])
        w=sample_window([sample(0,1,3),sample(1,2,2)])
        self.assertIsNone(w["groups"]["tree"]["sampledCpuDeltaSeconds"])
        self.assertIsNone(w["groups"]["tree"]["commonIdentityCpuDeltaLowerBoundSeconds"])
        with self.assertRaises(ValueError):
            sample_window([sample(1),sample(1)])
        with self.assertRaises(ValueError):
            sample_window([sample(0),sample(1,float("nan"))])

    def make_run(self,pair,variant):
        w=sample_window([sample(0,1,1,"webview2" if variant=="wails" else "electronChildren"),
                         sample(1,2,2,"webview2" if variant=="wails" else "electronChildren")])
        return {"pair":pair,"variant":variant,"returncode":0,"cleanupErrors":[],
                "pages":{p:{"ready":True,"stableSurface":True,"markerRetained":True,"readyMsSinceLaunch":100,
                            "routeActionToReadyMs":15,"window":w} for p in ("profiles","kernels")}}

    def test_aggregate_requires_complete_three_pairs(self):
        runs=[self.make_run(i,v) for i in range(1,4) for v in ("legacy","wails")]
        s=summarize(runs,3)
        self.assertEqual(s["pages"]["kernels"]["comparison"]["wails"]["routeActionToReadyMsMedian"],15)
        self.assertIsNone(summarize(runs[:-1],3)["pages"]["profiles"]["comparison"])
        bad=self.make_run(3,"wails");bad["cleanupErrors"]=["unconfirmed"]
        self.assertIsNone(summarize(runs[:-1]+[bad],3)["pages"]["profiles"]["comparison"])
        bad=self.make_run(3,"wails")
        bad["pages"]["profiles"]["window"]["groups"]["webview2"]["completeSampledCounters"]=False
        self.assertIsNone(summarize(runs[:-1]+[bad],3)["pages"]["profiles"]["comparison"])
        with self.assertRaises(ValueError):
            summarize(runs+[runs[0]],3)

    def test_classification_is_scoped_to_known_identity(self):
        self.assertEqual(classify("wails",(1,1),(1,1),"msedgewebview2.exe"),"host")
        self.assertEqual(classify("wails",(1,1),(2,2),"MSedgeWebView2.EXE"),"webview2")
        self.assertEqual(classify("wails",(1,1),(3,3),"electron.exe"),"otherOwned")
        self.assertEqual(classify("legacy",(1,1),(2,2),"electron.exe"),"electronChildren")
        self.assertEqual(classify("wails",(1,1),(3,3),"WebKitWebProcess","linux"),"webkitgtk")
        self.assertEqual(classify("legacy",(1,1),(3,3),"electron","linux"),"electronChildren")

    def test_linux_webkit_and_mixed_platform_aggregation(self):
        runs=[]
        for i in range(1,4):
            for v in ("legacy","wails"):
                r=self.make_run(i,v);r["platform"]="linux"
                if v=="wails":
                    w=sample_window([sample(0,1,1,"webkitgtk"),sample(1,2,2,"webkitgtk")])
                    for p in r["pages"].values():p["window"]=w
                runs.append(r)
        self.assertIsNotNone(summarize(runs,3)["pages"]["profiles"]["comparison"])
        runs[0]["platform"]="win32"
        self.assertIsNone(summarize(runs,3)["pages"]["profiles"]["comparison"])


if __name__=="__main__":
    unittest.main()
