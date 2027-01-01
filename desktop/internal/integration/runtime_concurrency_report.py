"""Fixed native concurrency tier orchestration and sanitized receipt validation."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import unittest

from runtime_stability_report import TARGET

TIERS = (5, 10, 20)
PHASES = ("isolation_preflight", "capacity_admission", "artifact_and_profiles_verified",
          "owned_profiles_started", "all_simultaneously_live", "all_distinct_active_directory_leases",
          "independent_first_stop", "peers_unaffected", "remaining_owned_profiles_stopped",
          "kernel_tree_and_profile_pins_unchanged", "owned_shutdown", "isolation_postflight", "profile_store_closed")
CAPACITY_NUMS = {"hostMemoryTotal", "hostMemoryAvailable", "memoryHeadroom", "cgroupMemoryCurrent",
                 "privateDiskAvailable", "hostTasks", "hostLoad1Milli", "cgroupTasksCurrent", "taskHeadroom", "cpuMilliCores"}
CAPACITY_BOOLS = {"cgroupV2Verified", "cgroupMemoryCurrentObserved", "cgroupTasksCurrentObserved"}
RESOURCE_NUMS = {"samples", "peakHostMemoryUsed", "peakCgroupMemoryCurrent", "peakHostTasks", "peakCgroupTasksCurrent",
                 "minimumPrivateDiskAvailable", "peakAggregateLeaderRSS", "peakLeaderCpuMilliCores", "leaderCpuSamples"}
RESOURCE_BOOLS = {"peakCgroupMemoryObserved", "peakCgroupTasksObserved"}
REQUIRED = {"schema", "status", "identity", "requestedProfiles", "profilesCreated", "ownedStarts",
            "peakSimultaneouslyVerified", "allOverlapObservedMs", "peersAfterIndependentStopMs",
            "requiredAtAdmission", "admission", "cpuTicksPerSecond", "resources", "phases"}
OPTIONAL = {"capacityBlockReason", "blockedCapacity", "blockedRequirement", "failurePhase"}
BLOCKS = {"capacity_unverified", "memory_headroom", "private_disk_headroom", "task_headroom", "cpu_headroom"}


def bounded_num(x, maximum=2**64-1):
    return type(x) is int and 0 <= x <= maximum


def fixed_record(r, numbers, booleans):
    return (isinstance(r, dict) and set(r) == numbers | booleans
            and all(bounded_num(r[k]) for k in numbers)
            and all(type(r[k]) is bool for k in booleans))


def requirements(tier, remaining):
    return {"memory": 2*2**30+remaining*768*2**20,
            "disk": 2**30+remaining*320*2**20,
            "tasks": 256+remaining*128,
            "cpuMilliCores": max(2, (tier+3)//4)*1000}



def blocked_reason(h, need):
    if not h["cgroupV2Verified"]:
        return "capacity_unverified"
    if h["memoryHeadroom"] < need["memory"]:
        return "memory_headroom"
    if h["privateDiskAvailable"] < need["disk"]:
        return "private_disk_headroom"
    if h["taskHeadroom"] < need["tasks"]:
        return "task_headroom"
    if h["cpuMilliCores"] < need["cpuMilliCores"] or h["hostLoad1Milli"] > h["cpuMilliCores"] * 2:
        return "cpu_headroom"
    return ""

def validate_tier(r, tier, identity):
    if (not isinstance(r, dict) or not REQUIRED <= set(r) or set(r)-REQUIRED-OPTIONAL
            or r.get("schema") != "ob-camoucat-concurrency-runtime-v1"
            or r.get("status") not in {"passed", "capacity_blocked", "incomplete"}
            or r.get("identity") != identity or type(r.get("requestedProfiles")) is not int
            or r["requestedProfiles"] != tier
            or any(not bounded_num(r[n], tier) for n in ("profilesCreated","ownedStarts","peakSimultaneouslyVerified"))
            or not r["peakSimultaneouslyVerified"] <= r["ownedStarts"] <= r["profilesCreated"]
            or any(not bounded_num(r[n], 8*60*1000) for n in ("allOverlapObservedMs","peersAfterIndependentStopMs"))
            or not bounded_num(r["cpuTicksPerSecond"],100000)
            or not fixed_record(r["admission"],CAPACITY_NUMS,CAPACITY_BOOLS)
            or not fixed_record(r["resources"],RESOURCE_NUMS,RESOURCE_BOOLS)):
        return None
    # Before admission an isolation failure may lack a requirement; such a
    # report remains incomplete and can never certify capacity or liveness.
    requested=r["requiredAtAdmission"]
    if requested != requirements(tier,tier) and not (r["status"]=="incomplete" and requested==dict.fromkeys(requirements(tier,tier),0)):
        return None
    phases=r["phases"]
    if not isinstance(phases,list) or len(phases)>len(PHASES):
        return None
    order=[]
    for phase in phases:
        if (not isinstance(phase,dict) or set(phase)!={"name","passed","durationMs"}
                or phase["name"] not in PHASES or type(phase["passed"]) is not bool
                or not bounded_num(phase["durationMs"],8*60*1000)):
            return None
        order.append(PHASES.index(phase["name"]))
    if order!=sorted(set(order)):
        return None
    if "failurePhase" in r and r["failurePhase"] not in PHASES:
        return None
    if "capacityBlockReason" in r:
        if (r["capacityBlockReason"] not in BLOCKS or not fixed_record(r.get("blockedCapacity"),CAPACITY_NUMS,CAPACITY_BOOLS)
                or r.get("blockedRequirement") not in [requirements(tier,i) for i in range(tier+1)]
                or blocked_reason(r["blockedCapacity"],r["blockedRequirement"]) != r["capacityBlockReason"]):
            return None
    elif "blockedCapacity" in r or "blockedRequirement" in r:
        return None
    if r["status"]=="passed":
        h=r["admission"]
        if (OPTIONAL & set(r) or r["profilesCreated"]!=tier or r["ownedStarts"]!=tier
                or r["peakSimultaneouslyVerified"]!=tier or r["allOverlapObservedMs"]<7000
                or r["peersAfterIndependentStopMs"]<2000 or r["cpuTicksPerSecond"]<=0
                or r["resources"]["peakAggregateLeaderRSS"]<=0 or r["resources"]["leaderCpuSamples"]<=0
                or r["resources"]["minimumPrivateDiskAvailable"]<2**30 or order!=list(range(len(PHASES)))
                or not all(p["passed"] for p in phases) or not h["cgroupV2Verified"]
                or blocked_reason(h,requested)):
            return None
    elif r["status"]=="capacity_blocked":
        if ("capacityBlockReason" not in r or "failurePhase" not in r or len(phases)<3
                or [p["name"] for p in phases[-3:]]!=list(PHASES[-3:]) or not all(p["passed"] for p in phases[-3:])):
            return None
    return r


def safe_read(path):
    if path.parent.is_symlink() or path.is_symlink() or not path.is_file() or path.stat().st_size>128*1024:
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"),
                          parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except (OSError, UnicodeError, ValueError):
        return None


def run():
    workspace=Path(os.environ["GITHUB_WORKSPACE"]).resolve()
    root=Path(os.environ["RUN_ROOT"])
    commit=os.environ["GITHUB_SHA"]
    if (os.environ.get("RUNNER_KIND")!="github-hosted" or not re.fullmatch(r"[0-9a-f]{40}",commit)
            or root.is_symlink() or root.resolve().parent!=workspace or root.parent.resolve()!=workspace
            or not root.name.startswith("ob-shared-generation-")):
        raise SystemExit("refusing non-disposable concurrency workspace")
    binary=root/"bin/shared-generation.test"
    if binary.parent.is_symlink() or binary.is_symlink() or not binary.is_file() or not 0<binary.stat().st_size<=256*1024**2:
        raise SystemExit("missing exact precompiled concurrency test binary")
    with binary.open("rb") as f:
        sha=hashlib.file_digest(f,"sha256").hexdigest()
    identity={"commit":commit,"testBinarySha256":sha,"target":TARGET}
    prep=safe_read(root/"prepared/shared-prepared.json")
    if prep != {"schema":"ob-shared-generation-ready-v1","status":"verified","identity":identity}:
        raise SystemExit("missing exact verified prepared receipt")
    rows=[]
    fatal=False
    for tier in TIERS:
        if fatal:
            rows.append({"requestedProfiles":tier,"status":"not_attempted_after_prior_failure","runtime":None})
            continue
        code=subprocess.run(["timeout","--kill-after=15s","9m","bash",
            str(workspace/"preview/desktop/internal/integration/runtime_concurrency_namespace.sh"),
            str(root),commit,str(tier)],check=False).returncode
        raw=safe_read(root/f"reports/concurrency-{tier}-runtime.json")
        try:
            received=validate_tier(raw,tier,identity)
        except (TypeError,KeyError,ValueError):
            received=None
        status="incomplete"
        if received and received["status"]=="passed" and code==0:
            status="passed"
        elif received and received["status"]=="capacity_blocked" and code!=0:
            status="capacity_blocked"
            # Do not increase pressure after a real mid-start capacity abort.
            if received["ownedStarts"]>0:
                fatal=True
        else:
            fatal=True
        rows.append({"requestedProfiles":tier,"status":status,"returnCode":code,"runtime":received})
        print(f"Concurrency tier {tier}: {status}",flush=True)
    status="passed" if all(row["status"]=="passed" for row in rows) else (
        "partial_capacity_blocked" if all(row["status"] in {"passed","capacity_blocked"} for row in rows) else "incomplete")
    dest=root/"concurrency-upload"
    dest.mkdir(mode=0o700)
    result={"schema":"ob-camoucat-concurrency-ci-v1","status":status,"identity":identity,
            "tiers":rows,"limitations":[
                "Exactly 5, 10 or 20 simultaneously owned profiles only when observed capacity permits. A capacity block is not a pass.",
                "Kernel pin and process ownership/liveness/cleanup evidence only; no browser identity, content, external navigation, full browser-tree resource attribution or 8/24-hour soak.",
                "Peak host/cgroup resources are samples, with separate aggregate exact browser-leader RSS/CPU peaks. No sandbox lowering."
            ]}
    with (dest/"concurrency.json").open("x",encoding="utf-8") as f:
        json.dump(result,f,indent=2,allow_nan=False)
        f.write("\n")
    if status!="passed":
        raise SystemExit("Not all requested native concurrency tiers observed; see sanitized capacity/runtime receipt.")


class Tests(unittest.TestCase):
    def test_capacity_and_exact_counts(self):
        tier=5
        identity={"commit":"a"*40,"testBinarySha256":"b"*64,"target":TARGET}
        need=requirements(tier,tier)
        h=dict.fromkeys(CAPACITY_NUMS,0)
        h.update(dict.fromkeys(CAPACITY_BOOLS,True))
        h.update(memoryHeadroom=need["memory"],privateDiskAvailable=need["disk"],
                 taskHeadroom=need["tasks"],cpuMilliCores=need["cpuMilliCores"])
        resource=dict.fromkeys(RESOURCE_NUMS,1)
        resource.update(dict.fromkeys(RESOURCE_BOOLS,True))
        resource["minimumPrivateDiskAvailable"]=2**30
        r={"schema":"ob-camoucat-concurrency-runtime-v1","status":"passed","identity":identity,
           "requestedProfiles":tier,"profilesCreated":tier,"ownedStarts":tier,"peakSimultaneouslyVerified":tier,
           "allOverlapObservedMs":7000,"peersAfterIndependentStopMs":2000,"requiredAtAdmission":need,
           "admission":h,"cpuTicksPerSecond":100,"resources":resource,
           "phases":[{"name":n,"passed":True,"durationMs":1} for n in PHASES]}
        self.assertIsNotNone(validate_tier(r,tier,identity))
        for changed in (dict(r,peakSimultaneouslyVerified=2),dict(r,allOverlapObservedMs=1),
                        dict(r,peersAfterIndependentStopMs=1),dict(r,admission=dict(h,memoryHeadroom=0)),
                        dict(r,phases=r["phases"][:-1])):
            self.assertIsNone(validate_tier(changed,tier,identity))
        r.update(status="capacity_blocked",profilesCreated=0,ownedStarts=0,peakSimultaneouslyVerified=0,
                 allOverlapObservedMs=0,peersAfterIndependentStopMs=0,capacityBlockReason="memory_headroom",
                 blockedCapacity=dict(h,memoryHeadroom=1),blockedRequirement=need,failurePhase="capacity_admission",
                 phases=[{"name":n,"passed":n!="capacity_admission","durationMs":0}
                         for n in list(PHASES[:2])+list(PHASES[-3:])])
        self.assertIsNotNone(validate_tier(r,tier,identity))
        self.assertIsNone(validate_tier(dict(r,blockedCapacity=h),tier,identity))
        r["status"]="passed"
        self.assertIsNone(validate_tier(r,tier,identity))


if __name__=="__main__":
    if sys.argv[1:]==["--self-test"]:
        unittest.main(argv=[sys.argv[0]])
    elif not sys.argv[1:]:
        run()
    else:
        raise SystemExit("usage: runtime_concurrency_report.py [--self-test]")
