#!/usr/bin/env python3
"""Independent Wails-only native startup/idle observations; no comparison."""
import argparse
import json
import os
from pathlib import Path
import platform
import sys

from benchmark import inspect_preview_artifacts, run_one, guard_offline, safe_exception, parse_viewport, write_report
from wails_only_report import SCHEMA, MODE, VIEWPORT, PAGES, REPORT_NAME, valid_intervals, finite, summarize_absolute


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("preview", type=Path, help="Exact clean production Go/Wails executable")
    parser.add_argument("fixture", type=Path, help="Matching native_visual settings fixture executable")
    parser.add_argument("out", type=Path, help="Fresh output directory outside private IPC mounts")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--viewport", type=parse_viewport, default=VIEWPORT)
    parser.add_argument("--settle-seconds", type=float, default=5)
    parser.add_argument("--sample-seconds", type=float, default=6)
    parser.add_argument("--interval", type=float, default=.5)
    parser.add_argument("--isolated-egress-blocked", action="store_true",
                        help="Attest prior isolated Linux namespace setup; actual guard still required")
    args = parser.parse_args(argv)
    args.wails_only = True
    if not (3 <= args.runs <= 10 and args.viewport == VIEWPORT and finite(args.settle_seconds, 3)
            and args.settle_seconds <= 60 and valid_intervals(args.sample_seconds, args.interval)):
        parser.error("at least three runs, exact 1448x960 viewport and bounded settle/sample intervals required")
    if sys.platform != "linux" or not args.isolated_egress_blocked:
        parser.error("requires a disposable Linux x64 runner with verified private egress-isolated namespaces")
    if not os.environ.get("DISPLAY") or not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        parser.error("requires private Xvfb and D-Bus session from the namespace wrapper")
    import psutil, PIL

    args.out = args.out.resolve()
    args.out.mkdir(mode=0o700)
    manifest = args.out / REPORT_NAME
    report = {
        "schema": SCHEMA, "mode": MODE, "comparisonAllowed": False, "legacyLaunched": False,
        "status": "incomplete", "platform": sys.platform, "os": platform.platform(), "arch": platform.machine(),
        "logicalCpuCount": psutil.cpu_count(), "physicalMemoryBytes": psutil.virtual_memory().total,
        "toolVersions": {"python": platform.python_version(), "psutil": psutil.__version__,
                         "pillow": PIL.__version__, "AT-SPI": "native distro GI"},
        "locale": "zh-CN", "theme": "light", "viewport": list(args.viewport), "scale": 1,
        "offline": "verified disposable Linux net/PID/mount namespaces and loopback-only checks",
        "runsRequested": args.runs, "settleSeconds": args.settle_seconds,
        "sampleSeconds": args.sample_seconds, "targetPollIntervalSeconds": args.interval,
        "browserFlags": [], "pageOrder": list(PAGES), "routes": ["/kernels", "/browser/list"],
        "runs": [], "cleanupErrors": [],
        "limitations": [
            "Wails preview only. No legacy process launched or measured; no speedup, savings, comparison or feature-parity claim.",
            "Empty synthetic data only; no browser profile launch, kernel download, proxy, remote API, automation, or user data.",
            "Initial visible marker is observed by scoped native accessibility after host launch, before viewport fit. Exact viewport and stable-surface timings include UI observation and resize overhead.",
            "Measure the default kernel page first, then the local profile page. Launch-to-profile-ready includes preceding kernel observation and idle window.",
            "Fresh private app data each run, not a cold OS filesystem/page cache; isolation and preparation costs are excluded from launch timing.",
            "Private Xvfb at 96 DPI, scale 1 and software GL via the existing capture fixture; not a normal hardware-rendered desktop benchmark.",
            "RSS is a sum over observed owned identities and can double count shared pages; not system-wide memory. CPU cores are sampled user+system delta divided by the observed interval.",
            "Only descendants proved by process identities; detached or broker-owned processes and births/deaths between polls may be missed. Missing engine identities, counter errors, viewport changes or cleanup uncertainty invalidate the aggregate.",
            "All requested fresh runs must succeed. Incomplete raw observations are retained but not summarized as measured performance.",
            "Only this exact Linux x64 preview commit, environment, viewport and empty workbench; no long-run stability or other-OS inference.",
            "Ordinary native WebKit sandbox preserved; any sandbox denial fails the gate and is never retried with a weakened sandbox.",
        ],
    }
    write_report(manifest, report)
    try:
        guard_offline(psutil)
        report["guestLoopbackPreflight"] = "passed"
        preview, fixture, metadata = inspect_preview_artifacts(args)
        # No legacy path or executable exists here. Shared launcher also refuses
        # any legacy variant while args.wails_only is true.
        artifacts = (None, None, preview, fixture, {"wails": metadata})
        report["artifacts"] = artifacts[-1]
        for index in range(1, args.runs+1):
            row, cleaned = run_one(args, artifacts, "wails", index, pages=PAGES)
            row.pop("pair", None)
            row["run"] = index
            report["runs"].append(row)
            write_report(manifest, report)
            if not cleaned:
                raise RuntimeError("workspace/child cleanup not confirmed; stopped before next run")
        guard_offline(psutil)
        report["guestLoopbackPostflight"] = "passed"
        report["summary"] = summarize_absolute(report["runs"], args.runs, args.sample_seconds, args.interval)
        if report["summary"]["absoluteMetrics"] is not None:
            report["status"] = "measured"
    except Exception as exc:
        report["error"] = safe_exception(exc)
        # Preserve raw failed attempts, but never publish absolute aggregates
        # if preflight/postflight or another enclosing lifecycle gate failed.
        report["summary"] = summarize_absolute(report["runs"], args.runs, args.sample_seconds, args.interval)
        report["summary"]["absoluteMetrics"] = None
        report["summary"]["reason"] = "preview-only native lifecycle was incomplete"
    finally:
        write_report(manifest, report)
    print(json.dumps({"status": report["status"], "mode": MODE, "runsRequested": args.runs,
                      "manifest": str(manifest)}, ensure_ascii=False))
    return 0 if report["status"] == "measured" else 1


if __name__ == "__main__":
    raise SystemExit(main())
