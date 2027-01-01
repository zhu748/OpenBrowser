import socket
import unittest
from types import SimpleNamespace
from offline import require_loopback_only,check_ns_identity,require_tmpfs_mount


class OfflineTests(unittest.TestCase):
    def test_private_mount_requires_visible_expected_device(self):
        mounts=["22 19 0:4 / /run rw - tmpfs tmpfs rw", "23 19 0:5 / /run rw - ext4 /dev/fake rw",
                "24 19 0:6 / /tmp rw - tmpfs tmpfs rw"]
        require_tmpfs_mount("/run","0:4",mounts)
        require_tmpfs_mount("/tmp","0:6",mounts)
        for path,device in (("/run","0:5"),("/tmp","0:4"),("/run","0:7")):
            with self.assertRaises(RuntimeError): require_tmpfs_mount(path,device,mounts)

    def test_namespace_identity_must_be_distinct_and_expected(self):
        check_ns_identity("net","net:[1]","net:[2]","net:[2]")
        for host,isolated,actual in [("net:[1]","net:[1]","net:[1]"),("net:[1]","net:[2]","net:[3]"),("pid:[1]","net:[2]","net:[2]"),(None,"net:[2]","net:[2]")]:
            with self.assertRaises(RuntimeError):check_ns_identity("net",host,isolated,actual)

    def test_only_up_loopback_allowed(self):
        stats={"loopback":SimpleNamespace(isup=True),"disconnected":SimpleNamespace(isup=False)}
        address=lambda ip,family=socket.AF_INET:SimpleNamespace(address=ip,family=family)
        addrs={"loopback":[address("127.0.0.1"),address("::1",socket.AF_INET6)],
               "disconnected":[address("10.0.0.5")]}
        self.assertTrue(require_loopback_only(stats,addrs))
        for bad in ("10.0.0.5","0.0.0.0","169.254.1.1"):
            with self.assertRaises(RuntimeError):
                require_loopback_only({"loopback":SimpleNamespace(isup=True),"Ethernet":SimpleNamespace(isup=True)},
                                      {**addrs,"Ethernet":[address(bad)]})
        with self.assertRaises(RuntimeError):
            require_loopback_only({**stats,"unexpected":SimpleNamespace(isup=True)},addrs)
        with self.assertRaises(RuntimeError):
            require_loopback_only(stats,{**addrs,"unknown":[address("fe80::123%9",socket.AF_INET6)]})
        with self.assertRaises(RuntimeError):
            require_loopback_only({"disconnected":SimpleNamespace(isup=False)},addrs)
