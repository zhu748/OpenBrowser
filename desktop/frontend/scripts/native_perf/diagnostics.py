"""Preserve fixed benchmark failure reasons, never raw application/OS messages."""
import subprocess


# These are controlled messages emitted by this harness and its native driver;
# an exception from a command, filesystem, toolkit, or app may instead contain
# arbitrary locations, command arguments or application content.
REASONS = (
    "legacy checkout is not the pinned baseline",
    "preview-only native run refuses a legacy launch",
    "legacy tracked sources modified",
    "legacy Workbench native document title provenance mismatch",
    "pre-build the pinned default legacy Workbench and Electron dependencies",
    "legacy Electron path escapes isolated checkout",
    "preview checkout has tracked modifications (build a pinned commit)",
    "preview executable does not prove it was built from the clean checked-out commit",
    "expected native x64 preview executable",
    "unexpected preview executable build path",
    "expected desktop,production Wails build tags",
    "fixture executable is not the same clean tagged source checkout/architecture",
    "Linux Wails preview must use WebKitGTK 4.1",
    "benchmark currently requires a native x64 runner",
    "legacy executable is not a PE",
    "legacy PE header bounds invalid",
    "legacy Electron executable is not x64",
    "legacy Electron executable is not native x64 ELF",
    "owned window identity lost",
    "ambiguous named local route",
    "window identity changed",
    "named native navigation unavailable",
    "matching page-ready marker absent",
    "marker disappeared after fitting document",
    "viewport changed during ready observation",
    "visible native page did not stabilize",
    "page or viewport changed during idle measurement",
    "native initial page not visibly ready",
    "workspace/child cleanup not confirmed; stopped before next run",
    "private X11 display required",
    "native application exited before window",
    "ambiguous native accessible frame",
    "owned X11 application window and AT-SPI frame unavailable",
    "owned X11 window identity lost",
    "unexpected AT-SPI action count",
    "ambiguous named AT-SPI action",
    "native route changed before invocation",
    "native route action refused",
    "unable to validate active guest interface address",
    "active non-loopback/unknown guest interface: refuse native benchmark",
    "unknown guest interface address",
    "unclassified non-loopback guest address",
    "verified active guest loopback unavailable",
    "Linux namespace identity unavailable",
    "Linux isolation namespace not distinct/intact",
    "namespace-private IPC mount not verified",
    "native Linux desktop must not run as root",
    "refusing Linux benchmark with active/inheritable capabilities",
    "unexpected /var/run IPC alias",
    "isolated Linux namespace contains unexpected interface",
    "at least two samples required",
    "sample timestamps must increase",
    "invalid process counter",
    "duplicate or invalid run",
    "unexpected pair",
    "host exited before identity capture",
    "host exited during identity capture",
    "owned descendant observation capacity exceeded",
    "document bounds unavailable",
    "cannot prove a complete unscaled document",
    "window drawable and client geometry disagree",
    "unexpected accessibility tree size",
    "unique AT-SPI WebKit document bounds unavailable",
    "blank or near-blank native surface",
    "observed median luma",
)


def safe_exception(exc):
    kind = type(exc).__name__
    # Return numeric subprocess status/errno, never .cmd, .filename,
    # .stdout, .stderr or nested exception repr. Keep known stage text only.
    if isinstance(exc, subprocess.CalledProcessError):
        return f"{kind}: native preparation/control command exit status {exc.returncode}"
    if isinstance(exc, subprocess.TimeoutExpired):
        return f"{kind}: bounded native command timed out"
    if isinstance(exc, OSError):
        return f"{kind}: OS operation failed (errno={exc.errno})" if isinstance(exc.errno, int) else f"{kind}: OS operation failed"
    if isinstance(exc, (RuntimeError, ValueError)):
        message = str(exc)
        for reason in REASONS:
            if message == reason or message.startswith(reason + ": ") or message.startswith(reason + " "):
                return f"{kind}: {reason}"
    return f"{kind}: native observation or preparation failed (details withheld)"
