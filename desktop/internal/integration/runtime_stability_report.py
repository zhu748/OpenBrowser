"""Validate and export only the bounded repeated Camoucat lifecycle report."""

import hashlib
import json
import os
import re
from pathlib import Path
import unittest


TARGET = {
    "kernel": "camoucat", "tag": "v159.0-beta.54",
    "os": "linux", "arch": "amd64",
    "assetName": "camoucat-159.0-beta.54-lin.x86_64.zip",
    "assetBytes": 1736981392,
    "archiveSha256": "120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336",
    "treeSha256": "714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22",
    "testOnlyPrerelease": True,
}
PHASES = [
    "isolation_preflight", "artifact_and_profiles_verified",
    "peer_started", "peer_stopped", "kernel_tree_and_profile_pins_unchanged",
    "owned_shutdown", "isolation_postflight", "profile_store_closed",
]
STAGES = {
    "preflight", "start", "observe", "active_lease_and_directory",
    "stop_and_stopped_lease", "peer_unchanged", "postflight", "completed",
}
CODES = {
    "sandbox_unavailable", "sandbox_helper_misconfigured", "namespace_restricted",
    "root_execution_rejected", "display_unavailable", "runtime_dependency_missing",
    "profile_in_use", "disk_full", "memory_exhausted", "permission_restricted", "fatal_check",
}
LIMIT = 128 * 1024


def bounded_int(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def validate_report(report, identity):
    """Return exactly the original fixed-schema report, or reject it entirely."""
    required = {"schema", "status", "identity", "requestedCycles", "requestedSoloCycles",
                "completedCycles", "phases", "cycles"}
    optional = {"failureStage", "diagnostics"}
    if (not isinstance(report, dict) or not required <= set(report)
            or set(report) - required - optional
            or report.get("schema") != "ob-camoucat-repeat-runtime-v1"
            or report.get("status") not in {"incomplete", "succeeded"}
            or report.get("identity") != identity
            or not bounded_int(report.get("requestedCycles"), 50, 50)
            or not bounded_int(report.get("requestedSoloCycles"), 10, 10)
            or not bounded_int(report.get("completedCycles"), 0, 50)):
        return None
    phases = report["phases"]
    if not isinstance(phases, list) or len(phases) > len(PHASES):
        return None
    phase_indices = []
    for phase in phases:
        if (not isinstance(phase,dict) or set(phase) != {"name","passed","durationMs"}
                or phase["name"] not in PHASES or type(phase["passed"]) is not bool
                or not bounded_int(phase["durationMs"], 0, 47 * 60 * 1000)):
            return None
        phase_indices.append(PHASES.index(phase["name"]))
    if phase_indices != sorted(set(phase_indices)):
        return None
    cycles = report["cycles"]
    if not isinstance(cycles,list) or len(cycles) > 50:
        return None
    completed = 0
    for index, cycle in enumerate(cycles):
        solo = index < 10
        if (not isinstance(cycle,dict)
                or set(cycle) != {"number","withPeer","passed","stage","durationMs"}
                or not bounded_int(cycle["number"],index+1,index+1)
                or type(cycle["withPeer"]) is not bool or cycle["withPeer"] == solo
                or type(cycle["passed"]) is not bool or cycle["stage"] not in STAGES
                or not bounded_int(cycle["durationMs"],0,47*60*1000)):
            return None
        if cycle["passed"]:
            if cycle["stage"] != "completed" or cycle["durationMs"] < (7000 if solo else 9000):
                return None
            completed += 1
        elif cycle["stage"] == "completed" or index != len(cycles)-1:
            return None
    if report["completedCycles"] != completed:
        return None
    if "failureStage" in report and (report["failureStage"] not in STAGES | set(PHASES)
                                   or report["failureStage"] == "completed"):
        return None
    diagnostics = report.get("diagnostics", [])
    if not isinstance(diagnostics,list) or len(diagnostics)>2:
        return None
    labels=set()
    for item in diagnostics:
        if (not isinstance(item,dict)
                or set(item)!={"profile","codes","stderrBytes","signal","truncated","drainIncomplete"}
                or item["profile"] not in ("A","B") or item["profile"] in labels
                or not bounded_int(item["stderrBytes"],0,2**64-1)
                or not bounded_int(item["signal"],0,128)
                or type(item["truncated"]) is not bool or type(item["drainIncomplete"]) is not bool):
            return None
        labels.add(item["profile"])
        codes=item["codes"]
        if codes is not None and (not isinstance(codes,list) or len(codes)>len(CODES)
                                  or any(c not in CODES for c in codes)):
            return None
    if report["status"] == "succeeded":
        if ("failureStage" in report or completed != 50 or phase_indices != list(range(len(PHASES)))
                or any(not p["passed"] for p in phases)):
            return None
    return report


def read_fixed_report(path, identity):
    try:
        if path.parent.is_symlink() or path.is_symlink() or not path.is_file() or path.stat().st_size > LIMIT:
            return None
        with path.open(encoding="utf-8") as source:
            raw = source.read(LIMIT+1)
        if len(raw.encode("utf-8")) > LIMIT:
            return None
        return validate_report(json.loads(raw,parse_constant=lambda _: (_ for _ in ()).throw(ValueError())),identity)
    except (OSError,UnicodeError,TypeError,ValueError,KeyError):
        return None


def finalize():
    root=Path(os.environ["RUN_ROOT"])
    workspace=Path(os.environ["GITHUB_WORKSPACE"]).resolve()
    if (root.is_symlink() or root.resolve().parent != workspace
            or root.parent.resolve() != workspace or not root.name.startswith("ob-shared-generation-")):
        raise SystemExit("refusing unexpected repeated lifecycle receipt workspace")
    commit=os.environ["GITHUB_SHA"]
    ordinary_gate=os.environ.get("ORDINARY_RUNTIME","skipped")
    repeat_gate=os.environ.get("REPEATED_RUNTIME","skipped")
    binary=root/"bin"/"shared-generation.test"
    binary_sha=None
    if not binary.parent.is_symlink() and not binary.is_symlink() and binary.is_file():
        if 0<binary.stat().st_size<=256*1024**2:
            with binary.open("rb") as source:
                binary_sha=hashlib.file_digest(source,"sha256").hexdigest()
    report=None
    if re.fullmatch(r"[0-9a-f]{40}",commit) and binary_sha:
        report=read_fixed_report(root/"reports"/"repeat-runtime.json",{
            "commit":commit,"testBinarySha256":binary_sha,"target":TARGET})
    passed=(ordinary_gate=="success" and repeat_gate=="success" and report is not None
            and report["status"]=="succeeded")
    dest=root/"repeat-upload"
    root.mkdir(mode=0o700,exist_ok=True)
    dest.mkdir(mode=0o700)
    result={
        "schema":"ob-camoucat-repeat-ci-v1",
        "status":"succeeded" if passed else "incomplete",
        "target":TARGET, "previewRequestedCommit":commit, "testBinarySha256":binary_sha,
        "ordinaryRuntimeGate":ordinary_gate,"repeatedRuntimeGate":repeat_gate,
        "runtime":report,
        "limitations":[
            "Fifty exact same-profile Camoucat native process cycles only; 10 solo and 40 with one unchanged peer checked at lifecycle boundaries and observation intervals.",
            "No browser content, identity/session/cookie behavior, fingerprint, other engine/OS, five-or-more concurrent profiles or eight-hour soak evidence.",
            "Ordinary browser sandbox preserved; no connected runtime fallback.",
        ],
    }
    with (dest/"repeated-runtime.json").open("x",encoding="utf-8") as output:
        json.dump(result,output,ensure_ascii=False,indent=2,allow_nan=False)
        output.write("\n")
    if ordinary_gate=="success" and repeat_gate=="success" and not passed:
        raise SystemExit("repeated runtime succeeded but did not provide a complete sanitized receipt")


class ReceiptTests(unittest.TestCase):
    def test_valid_and_tampered(self):
        identity={"commit":"a"*40,"testBinarySha256":"b"*64,"target":TARGET}
        def valid():
            return {"schema":"ob-camoucat-repeat-runtime-v1","status":"succeeded","identity":identity,
                    "requestedCycles":50,"requestedSoloCycles":10,"completedCycles":50,
                    "phases":[{"name":n,"passed":True,"durationMs":1} for n in PHASES],
                    "cycles":[{"number":i+1,"withPeer":i>=10,"passed":True,
                               "stage":"completed","durationMs":7000 if i<10 else 9000}
                              for i in range(50)]}
        self.assertIsNotNone(validate_report(valid(),identity))
        changes=[
            lambda r:r.update(completedCycles=49),
            lambda r:r["cycles"][10].update(durationMs=8999),
            lambda r:r["cycles"][10].update(withPeer=False),
            lambda r:r["cycles"][10].update(number=10),
            lambda r:r["cycles"].pop(),
            lambda r:r["phases"][5].update(passed=False),
            lambda r:r.update(failureStage="observe"),
            lambda r:r["cycles"][10].update(pid=123),
            lambda r:r.update(identity={"commit":"c"*40}),
        ]
        for change in changes:
            modified=valid()
            change(modified)
            self.assertIsNone(validate_report(modified,identity))
        partial=valid()
        partial.update(status="incomplete",completedCycles=26,failureStage="start")
        partial["cycles"]=partial["cycles"][:27]
        partial["cycles"][-1].update(passed=False,stage="start",durationMs=1)
        partial["phases"]=[p for p in partial["phases"] if p["name"] not in
                           {"peer_stopped","kernel_tree_and_profile_pins_unchanged"}]
        self.assertIsNotNone(validate_report(partial,identity))
        partial["cycles"][-2].update(passed=False,stage="start",durationMs=1)
        self.assertIsNone(validate_report(partial,identity))


if __name__ == "__main__":
    import sys
    if sys.argv[1:] == ["--self-test"]:
        unittest.main(argv=[sys.argv[0]])
    elif not sys.argv[1:]:
        finalize()
    else:
        raise SystemExit("usage: runtime_stability_report.py [--self-test]")
