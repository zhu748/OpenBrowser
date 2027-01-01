"""Exercise the exact CI finalizer with synthetic JSON and binary bytes only."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

WORKFLOW = Path(__file__).resolve().parents[3] / ".github/workflows/wails-shared-generation.yml"
SOURCE = WORKFLOW.read_text(encoding="utf-8")
FINALIZER = textwrap.dedent(SOURCE.split("<<'PY'\n", 1)[1].split("\n          PY", 1)[0])
TARGET = {"kernel": "camoucat", "tag": "v159.0-beta.54", "os": "linux", "arch": "amd64",
          "assetName": "camoucat-159.0-beta.54-lin.x86_64.zip", "assetBytes": 1736981392,
          "archiveSha256": "120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336",
          "treeSha256": "714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22",
          "testOnlyPrerelease": True}
PREP = ["disposable_storage_and_capacity", "exact_official_release_selected", "verified_immutable_install",
        "exact_tree_reverified", "prepared_receipt_written"]
RUNTIME = ["isolation_preflight", "artifact_and_profiles_verified", "start_a", "start_b",
           "initial_distinct_owned_processes", "initial_both_live", "initial_browser_directory_entries",
           "initial_active_leases", "stop_a", "a_stopped_lease_verified", "b_unaffected_by_a_stop",
           "restart_a_same_pin_and_directory", "restart_distinct_owned_processes", "restart_both_live",
           "restart_browser_directory_entries", "restart_active_leases", "stop_b", "b_stopped_lease_verified",
           "a_unaffected_by_b_stop", "stop_a_final", "both_stopped_leases_verified",
           "kernel_tree_and_profile_pins_unchanged", "owned_shutdown", "isolation_postflight", "profile_store_closed"]
GATES = ["RUNNER_GATE", "CHECKOUT", "REVISIONS", "GO_SETUP", "PREREQUISITES", "TEST_BUILD", "DISK_GATE",
         "PREPARATION", "RUNTIME"]


class ReceiptTests(unittest.TestCase):
    def run_finalizer(self, mutate=None, gate_failure=None, omit_runtime=False):
        # Nothing here is runnable browser/test code; finalizer only hashes a
        # harmless byte fixture and consumes synthetic controlled metadata.
        with tempfile.TemporaryDirectory(prefix="shared-receipt-fixture-") as tmp:
            workspace = Path(tmp)
            root = workspace / "ob-shared-generation-123-1"
            (root / "bin").mkdir(parents=True)
            (root / "reports").mkdir()
            binary = b"synthetic test binary bytes, never executed"
            (root / "bin/shared-generation.test").write_bytes(binary)
            commit = "a" * 40
            identity = {"commit": commit, "testBinarySha256": hashlib.sha256(binary).hexdigest(),
                        "target": TARGET.copy()}
            prep = {"schema": "ob-shared-generation-prep-v1", "status": "verified", "identity": identity,
                    "phases": [{"name": p, "passed": True, "durationMs": 1} for p in PREP]}
            runtime = {"schema": "ob-shared-generation-runtime-v1", "status": "succeeded", "identity": identity.copy(),
                       "phases": [{"name": p, "passed": True, "durationMs":
                                   7001 if p in ("initial_both_live", "restart_both_live") else
                                   2001 if p in ("b_unaffected_by_a_stop", "a_unaffected_by_b_stop") else 2}
                                  for p in RUNTIME],
                       "profilesMaximum": 2, "runtimeNetworkIsolated": True,
                       "diagnostics": [{"profile": "A", "codes": ["fatal_check"], "stderrBytes": 20,
                                        "signal": 0, "truncated": False, "drainIncomplete": False}]}
            if mutate is not None:
                mutate(prep, runtime)
            (root / "reports/shared-prep.json").write_text(json.dumps(prep))
            if not omit_runtime:
                (root / "reports/shared-runtime.json").write_text(json.dumps(runtime))
            env = {**{gate: "success" for gate in GATES}, "RUN_ROOT": str(root),
                   "GITHUB_WORKSPACE": str(workspace), "GITHUB_SHA": commit, "RUNNER_KIND": "github-hosted"}
            if gate_failure:
                env[gate_failure] = "failure"
            proc = subprocess.run([sys.executable, "-c", FINALIZER], env=env, capture_output=True, text=True)
            result = json.loads((root / "upload/shared-generation.json").read_text())
            return proc.returncode, result

    def test_exact_complete_receipt(self):
        code, report = self.run_finalizer()
        self.assertEqual(code, 0)
        self.assertEqual(report["status"], "succeeded")
        self.assertEqual(report["runtime"]["profilesMaximum"], 2)
        self.assertEqual(report["target"], TARGET)

    def test_bad_receipt_fails_complete_ci_and_does_not_export_private_fields(self):
        for mutate in (
            lambda p, r: r.update(runtimeNetworkIsolated=False),
            lambda p, r: r["phases"].pop(),
            lambda p, r: r["phases"][0].update(passed=False),
            lambda p, r: next(x for x in r["phases"] if x["name"]=="initial_both_live").update(durationMs=6999),
            lambda p, r: r.update(profilesMaximum=3),
            lambda p, r: r.update(rawStderr="/private/path or secret"),
            lambda p, r: r["identity"].update(testBinarySha256="0"*64),
            lambda p, r: r["diagnostics"][0].update(codes=["private raw message"]),
            lambda p, r: p["identity"].update(commit="b"*40),
        ):
            code, report = self.run_finalizer(mutate)
            self.assertNotEqual(code, 0)
            self.assertEqual(report["status"], "incomplete")
            text = json.dumps(report)
            self.assertNotIn("/private/path", text)
            self.assertNotIn("private raw message", text)

    def test_failed_preparation_or_missing_runtime_preserves_incomplete_evidence(self):
        code, report = self.run_finalizer(gate_failure="PREPARATION", omit_runtime=True)
        self.assertEqual(code, 0)
        self.assertEqual(report["status"], "incomplete")
        self.assertIsNone(report["runtime"])
        self.assertEqual(report["gates"]["preparation"], "failure")

    def test_catalog_failure_code_only_on_failed_exact_selection(self):
        def failure(p, code):
            p.update(status="incomplete", failurePhase=PREP[1], failureCode=code)
            p["phases"] = p["phases"][:2]
            p["phases"][1]["passed"] = False
        for safe in ("catalog_http_forbidden", "catalog_rate_limited", "catalog_release_changed", "catalog_metadata_json", "catalog_empty_release_pages", "exact_asset_sha256_mismatch"):
            code, report = self.run_finalizer(lambda p,r: failure(p,safe), gate_failure="PREPARATION", omit_runtime=True)
            self.assertEqual(code,0)
            self.assertEqual(report['prepare']['failureCode'],safe)
        for mutate in (
            lambda p,r: failure(p,"https://private.invalid/token=secret"),
            lambda p,r: (failure(p,"catalog_metadata_json"),p.update(failurePhase=PREP[0])),
            lambda p,r: (failure(p,"catalog_metadata_json"),p['phases'][1].update(passed=True)),
            lambda p,r: p.update(failureCode="catalog_metadata_json"),
            lambda p,r: (failure(p,"catalog_metadata_json"),p['phases'].append({'name':PREP[2],'passed':True,'durationMs':1})),
        ):
            code, report = self.run_finalizer(mutate, gate_failure="PREPARATION", omit_runtime=True)
            self.assertIsNone(report['prepare'])
            self.assertNotIn('private.invalid',json.dumps(report))
        code, report = self.run_finalizer(lambda p,r: r.update(failureCode="catalog_transport"))
        self.assertNotEqual(code,0)
        self.assertIsNone(report['runtime'])


if __name__ == "__main__":
    unittest.main()
