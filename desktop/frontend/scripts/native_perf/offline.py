"""Fail-closed guest network preflight. Reads interface metadata; never sends packets."""
import ipaddress
import socket
import os
import sys
import re


def require_loopback_only(stats, addresses):
    # An external hypervisor must also disconnect guest adapters for the
    # entire run; polling alone cannot rule out reconnection between checks.
    active_loopback=False
    for name,stat in stats.items():
        if not stat.isup:
            continue
        ips=[]
        for addr in addresses.get(name,()):
            if addr.family in (socket.AF_INET,socket.AF_INET6):
                try:
                    ips.append(ipaddress.ip_address(addr.address.split("%",1)[0]))
                except ValueError as e:
                    raise RuntimeError("unable to validate active guest interface address") from e
        if not ips or any(not ip.is_loopback for ip in ips):
            raise RuntimeError("active non-loopback/unknown guest interface: refuse native benchmark")
        active_loopback=True
    # A non-loopback address with no known interface status is also unknown.
    for name,rows in addresses.items():
        if name not in stats:
            for row in rows:
                if row.family in (socket.AF_INET,socket.AF_INET6):
                    try:
                        ip=ipaddress.ip_address(row.address.split("%",1)[0])
                    except ValueError as e:
                        raise RuntimeError("unknown guest interface address") from e
                    if not ip.is_loopback:
                        raise RuntimeError("unclassified non-loopback guest address")
    if not active_loopback:
        raise RuntimeError("verified active guest loopback unavailable")
    return True


def check_ns_identity(kind, host, isolated, observed):
    pattern=rf"{kind}:\[\d+\]"
    if not all(isinstance(v,str) and re.fullmatch(pattern,v) for v in (host,isolated,observed)):
        raise RuntimeError("Linux namespace identity unavailable")
    if host==isolated or isolated!=observed:
        raise RuntimeError("Linux isolation namespace not distinct/intact")


def require_tmpfs_mount(path, device, rows):
    """Verify the visible mount, not an obscured lower mount, is tmpfs."""
    for line in rows:
        left,sep,right=line.partition(" - ")
        fields=left.split()
        if sep and len(fields)>=6 and fields[2]==device and fields[4]==path and right.split()[:1]==["tmpfs"]:
            return
    raise RuntimeError("namespace-private IPC mount not verified")


def require_linux_namespace():
    if os.geteuid()==0:
        raise RuntimeError("native Linux desktop must not run as root")
    for kind in ("net","pid","mnt"):
        check_ns_identity(kind,os.environ.get("OB_PERF_HOST_"+kind.upper()+"NS"),
                          os.environ.get("OB_PERF_ISOLATED_"+kind.upper()+"NS"),
                          os.readlink("/proc/self/ns/"+kind))
    # Namespace setup needs no app capabilities. Reject effective/ambient
    # capabilities but leave regular OS sandbox support intact.
    with open("/proc/self/status",encoding="ascii") as f:
        status=dict(line.rstrip().split(":",1) for line in f if ":" in line)
    if any(int(status.get(k,"1").strip(),16)!=0 for k in ("CapEff","CapAmb","CapInh")):
        raise RuntimeError("refusing Linux benchmark with active/inheritable capabilities")
    with open("/proc/self/mountinfo",encoding="utf-8") as f:
        mounts=f.readlines()
    roots=["/tmp","/run"]
    if not os.path.islink("/var/run") and os.path.isdir("/var/run"):
        roots.append("/var/run")
    elif os.path.islink("/var/run") and os.path.realpath("/var/run")!="/run":
        raise RuntimeError("unexpected /var/run IPC alias")
    for root in roots:
        dev=os.stat(root).st_dev
        require_tmpfs_mount(root,f"{os.major(dev)}:{os.minor(dev)}",mounts)


def guard(psutil):
    if sys.platform=="linux":
        require_linux_namespace()
    stats,addresses=psutil.net_if_stats(),psutil.net_if_addrs()
    if sys.platform=="linux" and (set(stats)!={"lo"} or set(addresses)!={"lo"}):
        raise RuntimeError("isolated Linux namespace contains unexpected interface")
    return require_loopback_only(stats,addresses)
