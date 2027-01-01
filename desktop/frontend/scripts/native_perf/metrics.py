"""Pure aggregation for sampled, proved process trees; no OS or GUI dependency."""
from dataclasses import dataclass
from statistics import median
from collections import defaultdict
import math

GROUPS = ("host", "webview2", "webkitgtk", "electronChildren", "otherOwned")


@dataclass(frozen=True)
class ProcessReading:
    group: str
    working_set: int
    cpu_seconds: float


@dataclass(frozen=True)
class Sample:
    timestamp: float
    rows: dict  # (PID, OS create time) -> ProcessReading
    issues: tuple = ()


def sample_window(samples):
    """A missing/changed identity never turns into zero CPU cost."""
    if len(samples) < 2:
        raise ValueError("at least two samples required")
    if any(not math.isfinite(s.timestamp) for s in samples) or any(
        b.timestamp <= a.timestamp for a,b in zip(samples,samples[1:])
    ):
        raise ValueError("sample timestamps must increase")
    duration = samples[-1].timestamp-samples[0].timestamp
    issues = sorted({issue for s in samples for issue in s.issues})
    out = {"samples":len(samples),"elapsedSeconds":duration,
           "observationIssues":issues,"sampleOffsetsSeconds":[s.timestamp-samples[0].timestamp for s in samples],"groups":{}}
    for group in ("tree", *GROUPS):
        rows = [{k:v for k,v in s.rows.items() if group=="tree" or v.group==group}
                for s in samples]
        identities = [set(r) for r in rows]
        all_ids = set.union(*identities)
        common_ids = set.intersection(*identities)
        stable = identities[0] == all_ids == common_ids
        # Even a stable observed set is a sampled lower-bound set: a child
        # can have both been born and died between polls.
        memory = [sum(v.working_set for v in row.values()) for row in rows]
        counter_errors = any(not math.isfinite(v.cpu_seconds) or v.cpu_seconds < 0 or
                             v.working_set < 0 for row in rows for v in row.values())
        if counter_errors:
            raise ValueError("invalid process counter")
        cpu_common = [rows[-1][k].cpu_seconds - rows[0][k].cpu_seconds for k in common_ids]
        monotonic = all(a[k].cpu_seconds <= b[k].cpu_seconds
                        for a,b in zip(rows,rows[1:]) for k in set(a)&set(b))
        complete = bool(all_ids) and stable and monotonic and not issues
        cpu_delta = sum(cpu_common) if complete else None
        out["groups"][group] = {
            "observed":bool(all_ids),
            "stableSampledIdentities":stable,
            "completeSampledCounters":complete,
            "observedProcessCountMin": min(map(len,rows)),
            "observedProcessCountMax": max(map(len,rows)),
            "observedWorkingSetSamplesBytes":memory if all_ids else [],
            "observedWorkingSetMedianBytes":median(memory) if all_ids else None,
            "observedWorkingSetMinBytes":min(memory) if all_ids else None,
            "observedWorkingSetMaxBytes":max(memory) if all_ids else None,
            "sampledCpuDeltaSeconds":cpu_delta,
            "sampledMeanCpuCores":cpu_delta/duration if cpu_delta is not None else None,
            "commonIdentityCpuDeltaLowerBoundSeconds":sum(cpu_common) if common_ids and monotonic else None,
        }
    return out


def engine_group(run):
    if run["variant"]=="legacy":
        return "electronChildren"
    return "webkitgtk" if run.get("platform")=="linux" else "webview2"


def comparable(run, page):
    if run.get("error") or run.get("cleanupErrors") or run.get("returncode") != 0:
        return False
    row = run.get("pages",{}).get(page,{})
    w = row.get("window",{}).get("groups",{})
    if not row.get("ready") or not row.get("stableSurface") or not row.get("markerRetained"):
        return False
    if not w.get("tree",{}).get("completeSampledCounters") or not w.get("host",{}).get("completeSampledCounters"):
        return False
    expected = engine_group(run)
    return bool(w.get(expected,{}).get("completeSampledCounters"))


def summarize(runs, pairs, pages=("profiles","kernels")):
    """Only publish paired metrics if *all* requested pairs meet observation gates."""
    by_pair = defaultdict(dict)
    for r in runs:
        pair = r["pair"]
        v = r["variant"]
        if v not in ("legacy","wails") or v in by_pair[pair]:
            raise ValueError("duplicate or invalid run")
        by_pair[pair][v] = r
    expected_pairs = set(range(1,pairs+1))
    if not set(by_pair)<=expected_pairs:
        raise ValueError("unexpected pair")
    out = {"requestedPairs":pairs,"variants":{},"pages":{}}
    for v in ("legacy","wails"):
        selection=[r for r in runs if r["variant"]==v]
        out["variants"][v] = {
            "attempted":len(selection),
            "withoutRunOrCleanupError":sum(not r.get("error") and not r.get("cleanupErrors") and
                                         r.get("returncode")==0 for r in selection),
            "initialVisibleReadyMsMedian":median([r["initialReadyMs"] for r in selection
                                                if "initialReadyMs" in r]) if any("initialReadyMs" in r for r in selection) else None,
        }
    for page in pages:
        eligible = [n for n in sorted(by_pair) if set(by_pair[n])=={"legacy","wails"}
                    and all(comparable(r,page) for r in by_pair[n].values())]
        row = {"eligiblePairs":eligible,"comparison":None}
        out["pages"][page]=row
        platforms={r.get("platform","win32") for n in eligible for r in by_pair[n].values()}
        if len(platforms)>1:
            row["reason"]="mixed OS observations are not comparable"
            continue
        if pairs<3 or set(eligible)!=expected_pairs:
            row["reason"]="requires at least three pairs and all requested runs fully observed and gracefully cleaned"
            continue
        measures = {}
        for v in ("legacy","wails"):
            windows = [by_pair[n][v]["pages"][page] for n in eligible]
            variant_groups = {"tree": "tree", "host":"host",
                              "engineChildren": engine_group(by_pair[eligible[0]][v])}
            measures[v] = {
                "routeReadySinceLaunchMsMedian":median(r["readyMsSinceLaunch"] for r in windows),
                "routeActionToReadyMsMedian":median(r["routeActionToReadyMs"] for r in windows),
                "groups":{label:{
                    "medianOfObservedWorkingSetMediansBytes":median(r["window"]["groups"][src]["observedWorkingSetMedianBytes"] for r in windows),
                    "medianSampledCpuDeltaSeconds":median(r["window"]["groups"][src]["sampledCpuDeltaSeconds"] for r in windows),
                    "medianSampledMeanCpuCores":median(r["window"]["groups"][src]["sampledMeanCpuCores"] for r in windows),
                } for label,src in variant_groups.items()}
            }
        # Only the same action/page pairs; not a universal speedup claim.
        row["comparison"] = measures
        row["pairedMedianWailsMinusLegacyWorkingSetBytes"] = median(
            by_pair[n]["wails"]["pages"][page]["window"]["groups"]["tree"]["observedWorkingSetMedianBytes"] -
            by_pair[n]["legacy"]["pages"][page]["window"]["groups"]["tree"]["observedWorkingSetMedianBytes"]
            for n in eligible)
    return out
