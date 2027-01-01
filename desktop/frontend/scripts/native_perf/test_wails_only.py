"""Synthetic preview-only gates; never launch a native process or touch networking."""
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from metrics import ProcessReading, Sample, sample_window
from wails_only_report import (SCHEMA, MODE, VIEWPORT, PAGES, MARKERS, REPORT_NAME,
                               summarize_absolute, measured_receipt, report_envelope)
import benchmark
import wails_only

COMMIT = "a"*40
ARTIFACT = {"commit": COMMIT, "build": "desktop,production",
            "executableSha256": "b"*64, "fixtureSha256": "c"*64}


def observed_run(n):
    samples = [Sample(i*.5, {
        (1, 10.): ProcessReading("host", 100+n, i*.20),
        (2, 20.): ProcessReading("webkitgtk", 300+n, i*.30),
    }) for i in range(13)]
    window = sample_window(samples)
    geometry = {"contentInClient": [0, 0, 1448, 960], "client": [1448, 960], "gdkScale": 1,
                "boundsSource": "AT-SPI Document / X11 client drawable"}
    pages = {}
    for page in PAGES:
        ready = (120 if page == "kernels" else 7500) + n
        pages[page] = {"ready": True, "stableSurface": True, "markerRetained": True,
                       "marker": MARKERS[page], "geometry": copy.deepcopy(geometry),
                       "readyMsSinceLaunch": ready, "routeActionToReadyMs": 25,
                       "settledSurfaceMsSinceLaunch": ready+300, "window": copy.deepcopy(window)}
    return {"run": n, "platform": "linux", "variant": "wails", "initialPage": "kernels",
            "initialReadyMs": 80+n, "lastStage": "measurement complete", "pages": pages,
            "cleanupErrors": [], "workspaceRetained": False, "returncode": 0,
            "remainingObservedChildren": 0, "gracefulCloseMs": 35+n}


def complete_report(runs=None):
    runs = runs if runs is not None else [observed_run(i) for i in range(1, 4)]
    return {"schema": SCHEMA, "mode": MODE, "comparisonAllowed": False, "legacyLaunched": False,
            "status": "measured", "platform": "linux", "arch": "x86_64", "runsRequested": 3,
            "viewport": list(VIEWPORT), "pageOrder": list(PAGES), "locale": "zh-CN", "theme": "light",
            "scale": 1, "browserFlags": [], "cleanupErrors": [], "guestLoopbackPreflight": "passed",
            "guestLoopbackPostflight": "passed", "artifacts": {"wails": ARTIFACT.copy()},
            "sampleSeconds": 6, "targetPollIntervalSeconds": .5, "runs": runs,
            "summary": summarize_absolute(runs, 3, 6, .5)}


class WailsOnlyReportTests(unittest.TestCase):
    def test_absolute_metrics_require_three_complete_runs_and_no_comparison(self):
        runs = [observed_run(i) for i in range(1, 4)]
        summary = summarize_absolute(runs, 3, 6, .5)
        self.assertEqual(summary["eligibleRuns"], [1, 2, 3])
        metrics = summary["absoluteMetrics"]
        self.assertEqual(metrics["initialVisibleMarkerObservedMsSinceLaunchMedian"], 82)
        kernel = metrics["pages"]["kernels"]
        self.assertEqual(kernel["exactViewportReadyObservedMsSinceLaunchMedian"], 122)
        self.assertEqual(kernel["groups"]["tree"]["medianOfObservedRssMediansBytes"], 404)
        self.assertAlmostEqual(kernel["groups"]["tree"]["medianSampledCpuDeltaSeconds"], 6)
        self.assertAlmostEqual(kernel["groups"]["tree"]["medianSampledMeanCpuCores"], 1)
        self.assertNotIn("legacy", json.dumps(summary).lower())
        self.assertNotIn("comparison", json.dumps(summary).lower())
        self.assertIsNone(summarize_absolute(runs[:2], 3, 6, .5)["absoluteMetrics"])
        self.assertIsNone(summarize_absolute(runs[:2], 2, 6, .5)["absoluteMetrics"])
        self.assertIsNone(summarize_absolute(runs+[runs[0]], 4, 6, .5)["absoluteMetrics"])

    def test_failure_churn_geometry_nonfinite_and_uncertain_cleanup_invalidate_aggregate(self):
        changes = (
            lambda r: r.update(error="native observation failed"),
            lambda r: r.update(returncode=1),
            lambda r: r.update(workspaceRetained=True),
            lambda r: r.update(remainingObservedChildren=1),
            lambda r: r.update(cleanupErrors=["uncertain"]),
            lambda r: r.update(gracefulCloseMs=float("nan")),
            lambda r: r.update(initialReadyMs=9000),
            lambda r: r["pages"]["kernels"]["geometry"].update(gdkScale=2),
            lambda r: r["pages"]["kernels"]["geometry"].update(contentInClient=[0, 0, 1447, 960]),
            lambda r: r["pages"]["profiles"].update(markerRetained=False),
            lambda r: r["pages"]["profiles"].update(stableSurface=False),
            lambda r: r["pages"]["profiles"]["window"].update(observationIssues=["counter denied"]),
            lambda r: r["pages"]["profiles"]["window"].update(elapsedSeconds=2),
            lambda r: r["pages"]["profiles"]["window"]["groups"]["webkitgtk"].update(completeSampledCounters=False),
            lambda r: r["pages"]["profiles"]["window"]["groups"].pop("webkitgtk"),
            lambda r: r["pages"]["kernels"]["window"]["groups"]["tree"].update(sampledMeanCpuCores=float("inf")),
            lambda r: r["pages"]["kernels"]["window"]["groups"]["tree"].update(observedWorkingSetMedianBytes=0),
        )
        for modify in changes:
            runs = [observed_run(i) for i in range(1, 4)]
            modify(runs[2])
            summary = summarize_absolute(runs, 3, 6, .5)
            self.assertEqual(summary["eligibleRuns"], [1, 2])
            self.assertIsNone(summary["absoluteMetrics"])

    def test_receipt_is_separate_and_recomputes_every_absolute_metric(self):
        report = complete_report()
        self.assertTrue(measured_receipt(report, COMMIT))
        self.assertFalse(measured_receipt(report, "d"*40))
        for mutate in (
            lambda r: r.update(schema="ob-native-perf-v1"),
            lambda r: r.update(comparisonAllowed=True),
            lambda r: r.update(legacyLaunched=True),
            lambda r: r.update(status="incomplete"),
            lambda r: r.update(guestLoopbackPostflight="failed"),
            lambda r: r.update(viewport=[1448, 959]),
            lambda r: r.update(browserFlags=["unsafe-placeholder"]),
            lambda r: r.update(pairs=3),
            lambda r: r["artifacts"].update(legacy={}),
            lambda r: r["summary"]["absoluteMetrics"].update(initialVisibleMarkerObservedMsSinceLaunchMedian=1),
            lambda r: r["runs"][0].update(variant="legacy"),
            lambda r: r["runs"][2].update(run=2),
        ):
            changed = copy.deepcopy(report)
            mutate(changed)
            self.assertFalse(measured_receipt(changed, COMMIT))
        self.assertTrue(report_envelope(report))


@unittest.skipUnless(sys.platform == "linux", "preview-only runner is Linux-specific")
class WailsOnlyRunnerTests(unittest.TestCase):
    def _run(self, *, cleanup_failure=False, postflight_failure=False):
        calls = []
        with tempfile.TemporaryDirectory(prefix="synthetic-wails-only-") as tmp:
            out = Path(tmp)/"result"
            def fake_run(args, artifacts, variant, index, pages):
                self.assertTrue(args.wails_only)
                self.assertEqual(variant, "wails")
                self.assertEqual(pages, PAGES)
                self.assertEqual(artifacts[:2], (None, None))
                self.assertEqual(set(artifacts[-1]), {"wails"})
                calls.append(index)
                row = observed_run(index)
                row["pair"] = row.pop("run")  # shared harness's internal counter
                if cleanup_failure:
                    row.update(workspaceRetained=True, cleanupErrors=["unconfirmed synthetic cleanup"])
                return row, not cleanup_failure
            with (patch.dict(os.environ, {"DISPLAY": ":fixture", "DBUS_SESSION_BUS_ADDRESS": "fixture-only"}),
                  patch.object(wails_only, "inspect_preview_artifacts", return_value=(Path("/synthetic-preview"), Path("/synthetic-fixture"), ARTIFACT)),
                  patch.object(wails_only, "guard_offline", side_effect=[True, RuntimeError("isolation lost")] if postflight_failure else None) as guard,
                  patch.object(wails_only, "run_one", side_effect=fake_run),
                  contextlib.redirect_stdout(io.StringIO())):
                status = wails_only.main(["/synthetic-preview", "/synthetic-fixture", str(out),
                                          "--runs", "3", "--viewport", "1448x960", "--isolated-egress-blocked"])
                self.assertGreaterEqual(guard.call_count, 1)
            self.assertEqual([p.name for p in out.iterdir()], [REPORT_NAME])
            report = json.loads((out/REPORT_NAME).read_text())
            self.assertEqual(report["mode"], MODE)
            self.assertFalse(report["comparisonAllowed"])
            self.assertFalse(report["legacyLaunched"])
            self.assertNotIn("pairs", report)
            self.assertTrue(all("pair" not in row for row in report["runs"]))
            if cleanup_failure or postflight_failure:
                self.assertEqual(status, 1)
                self.assertEqual(report["status"], "incomplete")
                self.assertIsNone(report["summary"]["absoluteMetrics"])
                self.assertEqual(calls, [1] if cleanup_failure else [1, 2, 3])
            else:
                self.assertEqual(status, 0)
                self.assertEqual(calls, [1, 2, 3])
                self.assertTrue(measured_receipt(report, COMMIT))
            return report

    def test_independent_mode_only_launches_synthetic_preview_three_times(self):
        self._run()

    def test_uncertain_cleanup_stops_before_next_run(self):
        self._run(cleanup_failure=True)

    def test_failed_postflight_never_retains_measured_aggregate(self):
        self._run(postflight_failure=True)

    def test_cli_preflight_rejects_changed_viewport_short_run_and_missing_attestation(self):
        for options in (["--runs", "2", "--isolated-egress-blocked"],
                        ["--viewport", "1400x960", "--isolated-egress-blocked"], []):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                wails_only.main(["/synthetic-preview", "/synthetic-fixture", "/synthetic-out", *options])
            self.assertEqual(error.exception.code, 2)

    def test_shared_launcher_refuses_legacy_and_passes_no_preview_browser_flags(self):
        args = SimpleNamespace(wails_only=True)
        artifacts = (None, None, Path("/synthetic-preview"), Path("/synthetic-fixture"), {"wails": ARTIFACT})
        with patch.object(benchmark, "private_environment") as env:
            with self.assertRaisesRegex(RuntimeError, "refuses a legacy launch"):
                benchmark.launch_spec(args, artifacts, "legacy", Path("/synthetic-private"))
            env.assert_not_called()
        with patch("capture.child_env", return_value={"HOME": "/synthetic-private", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS": "1",
                                                       "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS": "unsafe-placeholder",
                                                       "ELECTRON_DISABLE_SANDBOX": "1", "HTTP_PROXY": "synthetic-proxy"}):
            sanitized = benchmark.private_environment(Path("/synthetic-private"), wails_only=True)
        self.assertFalse(any(k.startswith(("WEBKIT_", "WEBVIEW2_", "ELECTRON_")) for k in sanitized))
        self.assertNotIn("HTTP_PROXY", sanitized)
        with patch.object(benchmark, "private_environment", return_value=sanitized), patch.object(benchmark.subprocess, "run") as command:
            argv, env, title = benchmark.launch_spec(args, artifacts, "wails", Path("/synthetic-private"))
            self.assertEqual(argv, ["/synthetic-preview"])
            self.assertEqual(title, "OpenBrowser (migration preview)")
            self.assertEqual(env, sanitized)
            command.assert_called_once()
            self.assertEqual(command.call_args.args[0], ["/synthetic-fixture", "/synthetic-private/config", "light"])

    @unittest.skipIf(os.geteuid() == 0 if hasattr(os, "geteuid") else True, "nonroot Linux shell fixture only")
    def test_namespace_wrapper_mode_keeps_same_unshare_arguments_without_executing_sudo(self):
        # Stub every required helper. The fake sudo prints arguments and
        # cannot execute a command, change a namespace, mount or network.
        with tempfile.TemporaryDirectory(prefix="synthetic-namespace-command-") as tmp:
            for name in ("sudo", "unshare", "setpriv", "ip", "dbus-run-session", "xvfb-run", "Xvfb", "wmctrl", "xdotool", "openbox"):
                helper = Path(tmp)/name
                helper.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\"\n" if name == "sudo" else "#!/bin/sh\nexit 99\n")
                helper.chmod(0o700)
            env = {**os.environ, "PATH": tmp+os.pathsep+os.environ["PATH"]}
            script = Path(__file__).with_name("linux_namespace.sh")
            paths = ["/opt/synthetic-preview", "/opt/synthetic-fixture", "/opt/synthetic-out"]
            preview = subprocess.run(["bash", str(script), "--wails-only", *paths, "--runs", "3"],
                                     env=env, check=True, capture_output=True, text=True).stdout.splitlines()
            paired = subprocess.run(["bash", str(script), "/opt/synthetic-legacy", *paths, "--pairs", "3"],
                                    env=env, check=True, capture_output=True, text=True).stdout.splitlines()
            fixed = ["-n", "unshare", "--net", "--mount", "--pid", "--fork",
                     "--kill-child=KILL", "--mount-proc", "--propagation", "private"]
            self.assertEqual(preview[:len(fixed)], fixed)
            self.assertEqual(paired[:len(fixed)], fixed)
            self.assertEqual(preview[-6:], ["--wails-only", *paths, "--runs", "3"])
            self.assertEqual(paired[-6:], ["/opt/synthetic-legacy", *paths, "--pairs", "3"])
            self.assertNotIn("/opt/synthetic-legacy", preview)


if __name__ == "__main__":
    unittest.main()
