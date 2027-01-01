"""Pure gates for absolute Linux Wails observations. Never compare variants."""
import math
import re
from statistics import median

SCHEMA = "ob-native-perf-wails-only-v1"
MODE = "wails-only"
VIEWPORT = (1448, 960)
PAGES = ("kernels", "profiles")
MARKERS = {"kernels": "尚无已安装内核。", "profiles": "暂无窗口"}
GROUPS = ("tree", "host", "webkitgtk")
REPORT_NAME = "wails-only-performance.json"


def finite(value, minimum=0):
    try:
        return type(value) in (int, float) and math.isfinite(value) and value >= minimum
    except OverflowError:
        return False


def real_int(value, minimum=0):
    return type(value) is int and value >= minimum


def exact_geometry(row):
    try:
        x, y, w, h = row["contentInClient"]
        cw, ch = row["client"]
        return (all(real_int(n) for n in (x, y, w, h, cw, ch))
                and (w, h) == VIEWPORT and x+w <= cw <= 8192 and y+h <= ch <= 8192
                and type(row["gdkScale"]) is int and row["gdkScale"] == 1
                and row["boundsSource"] == "AT-SPI Document / X11 client drawable")
    except (KeyError, TypeError, ValueError):
        return False


def valid_intervals(sample_seconds, interval):
    return (finite(sample_seconds, 4) and sample_seconds <= 120
            and finite(interval, .25) and interval <= 2
            and sample_seconds/interval >= 3)


def complete_window(window, sample_seconds, interval):
    try:
        count = window["samples"]
        elapsed = window["elapsedSeconds"]
        offsets = window["sampleOffsetsSeconds"]
        if not valid_intervals(sample_seconds, interval):
            return False
        if (not real_int(count, 4) or count != int(sample_seconds/interval)+1
                or not finite(elapsed, 0.01)
                or abs(elapsed-sample_seconds) > max(.5, sample_seconds*.1)
                or window["observationIssues"] != []
                or not isinstance(offsets, list) or len(offsets) != count
                or any(not finite(t) for t in offsets)
                or offsets[0] != 0 or offsets[-1] != elapsed
                or any(a >= b for a, b in zip(offsets, offsets[1:]))):
            return False
        groups = window["groups"]
        for name in GROUPS:
            g = groups[name]
            if (g["completeSampledCounters"] is not True
                    or g["stableSampledIdentities"] is not True or g["observed"] is not True
                    or not real_int(g["observedProcessCountMin"], 1)
                    or not real_int(g["observedProcessCountMax"], 1)
                    or g["observedProcessCountMax"] != g["observedProcessCountMin"]):
                return False
            samples = g["observedWorkingSetSamplesBytes"]
            if (not isinstance(samples, list) or len(samples) != count
                    or any(not real_int(n) for n in samples)
                    or not finite(g["observedWorkingSetMedianBytes"])
                    or median(samples) != g["observedWorkingSetMedianBytes"]
                    or min(samples) != g["observedWorkingSetMinBytes"]
                    or max(samples) != g["observedWorkingSetMaxBytes"]):
                return False
            delta, cores = g["sampledCpuDeltaSeconds"], g["sampledMeanCpuCores"]
            if not finite(delta) or not finite(cores) or not math.isclose(delta/elapsed, cores, rel_tol=1e-8, abs_tol=1e-10):
                return False
        if groups["host"]["observedProcessCountMin"] != 1 or groups["tree"]["observedProcessCountMin"] < (
                groups["host"]["observedProcessCountMin"] + groups["webkitgtk"]["observedProcessCountMin"]):
            return False
        return True
    except (KeyError, TypeError, ValueError, OverflowError, ZeroDivisionError):
        return False


def complete_run(run, sample_seconds, interval):
    try:
        if (run["variant"] != "wails" or run["platform"] != "linux" or "pair" in run
                or not real_int(run["run"], 1)
                or run["initialPage"] != "kernels" or run["lastStage"] != "measurement complete"
                or run.get("error") or run["cleanupErrors"] != []
                or type(run["returncode"]) is not int or run["returncode"] != 0
                or run["workspaceRetained"] is not False
                or type(run["remainingObservedChildren"]) is not int or run["remainingObservedChildren"] != 0
                or not finite(run["gracefulCloseMs"]) or not finite(run["initialReadyMs"])
                or set(run["pages"]) != set(PAGES)):
            return False
        for page in PAGES:
            row = run["pages"][page]
            if (row["ready"] is not True or row["stableSurface"] is not True
                    or row["markerRetained"] is not True or row["marker"] != MARKERS[page]
                    or not exact_geometry(row["geometry"])
                    or not all(finite(row[k]) for k in ("readyMsSinceLaunch", "routeActionToReadyMs", "settledSurfaceMsSinceLaunch"))
                    or not (row["routeActionToReadyMs"] <= row["readyMsSinceLaunch"] <= row["settledSurfaceMsSinceLaunch"])
                    or not complete_window(row["window"], sample_seconds, interval)):
                return False
        kernel = run["pages"]["kernels"]
        profile = run["pages"]["profiles"]
        return (run["initialReadyMs"] <= kernel["readyMsSinceLaunch"]
                and kernel["settledSurfaceMsSinceLaunch"] <= profile["readyMsSinceLaunch"])
    except (KeyError, TypeError, ValueError, OverflowError):
        return False


def summarize_absolute(runs, requested, sample_seconds, interval):
    """All requested fresh runs must succeed; incomplete raw rows are never averaged."""
    summary = {"requestedRuns": requested, "eligibleRuns": [], "absoluteMetrics": None}
    if not real_int(requested, 3) or requested > 10 or not valid_intervals(sample_seconds, interval):
        summary["reason"] = "requires at least three runs and bounded sample intervals"
        return summary
    eligible = []
    if not isinstance(runs, list):
        summary["reason"] = "malformed run list"
        return summary
    for index, run in enumerate(runs, 1):
        if not isinstance(run, dict) or run.get("run") != index or run.get("variant") != "wails" or "pair" in run:
            summary["reason"] = "unexpected, duplicate or non-preview run"
            return summary
        if complete_run(run, sample_seconds, interval):
            eligible.append(index)
    summary["eligibleRuns"] = eligible
    if len(runs) != requested or eligible != list(range(1, requested+1)):
        summary["reason"] = "all requested fresh native runs, exact viewports, stable counters and graceful cleanup must be observed"
        return summary

    results = {
        "initialVisibleMarkerObservedMsSinceLaunchMedian": median(r["initialReadyMs"] for r in runs),
        "gracefulCloseMsMedian": median(r["gracefulCloseMs"] for r in runs),
        "pages": {},
    }
    for page in PAGES:
        rows = [r["pages"][page] for r in runs]
        row = {
            "exactViewportReadyObservedMsSinceLaunchMedian": median(r["readyMsSinceLaunch"] for r in rows),
            "pageObservationToReadyMsMedian": median(r["routeActionToReadyMs"] for r in rows),
            "stableSurfaceObservedMsSinceLaunchMedian": median(r["settledSurfaceMsSinceLaunch"] for r in rows),
            "observedSampleSecondsMedian": median(r["window"]["elapsedSeconds"] for r in rows),
            "groups": {},
        }
        for group in GROUPS:
            observed = [r["window"]["groups"][group] for r in rows]
            row["groups"][group] = {
                "medianOfObservedRssMediansBytes": median(g["observedWorkingSetMedianBytes"] for g in observed),
                "medianSampledCpuDeltaSeconds": median(g["sampledCpuDeltaSeconds"] for g in observed),
                "medianSampledMeanCpuCores": median(g["sampledMeanCpuCores"] for g in observed),
            }
        results["pages"][page] = row
    summary["absoluteMetrics"] = results
    return summary


def report_envelope(report):
    return (isinstance(report, dict) and report.get("schema") == SCHEMA and report.get("mode") == MODE
            and report.get("comparisonAllowed") is False and report.get("legacyLaunched") is False
            and report.get("platform") == "linux" and report.get("status") in ("incomplete", "measured")
            and isinstance(report.get("runs"), list)
            and not any(k in report for k in ("pairs", "comparison", "legacyRequestedCommit", "linuxLegacyExtraFlags")))


def measured_receipt(report, expected_commit, expected_runs=3):
    try:
        if (not report_envelope(report) or report["status"] != "measured"
                or report["arch"].lower() not in ("x86_64", "amd64")
                or report["runsRequested"] != expected_runs or report["viewport"] != list(VIEWPORT)
                or report["pageOrder"] != list(PAGES) or report["locale"] != "zh-CN"
                or report["theme"] != "light" or report["scale"] != 1 or report["browserFlags"] != []
                or report["cleanupErrors"] != [] or report["guestLoopbackPreflight"] != "passed"
                or report["guestLoopbackPostflight"] != "passed" or set(report["artifacts"]) != {"wails"}):
            return False
        artifact = report["artifacts"]["wails"]
        if (artifact["commit"] != expected_commit or artifact["build"] != "desktop,production"
                or not re.fullmatch(r"[a-f0-9]{40}", expected_commit)
                or any(not re.fullmatch(r"[a-f0-9]{64}", artifact[k]) for k in ("executableSha256", "fixtureSha256"))):
            return False
        computed = summarize_absolute(report["runs"], report["runsRequested"],
                                      report["sampleSeconds"], report["targetPollIntervalSeconds"])
        return computed["absoluteMetrics"] is not None and report["summary"] == computed
    except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
        return False
