"""Compare one OS at a time. No resizing, cropping, alignment, masking or pass threshold."""
import argparse
from pathlib import Path
from evidence import compare, write_report

if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("baseline", "preview", "new_report"):
        p.add_argument(name, type=Path)
    p.add_argument("--legacy-manifest-sha256",
                   help="explicit verified byte hash of fresh legacy artifact for a noncanonical viewport")
    args = p.parse_args()
    # Exclusive creation prevents replacing either input or earlier reports.
    args.new_report.touch(exist_ok=False)
    try:
        report = compare(args.baseline, args.preview, legacy_manifest_sha256=args.legacy_manifest_sha256)
    except Exception as e:
        write_report(args.new_report, {"error": str(e), "visualParity": "not assessed"})
        raise
    write_report(args.new_report, report)
    raise SystemExit(bool(report["captureErrors"] or report["cleanupErrors"]) or any(r["status"] == "unverified" for r in report["pages"]))
