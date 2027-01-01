"""Offline invariants. Synthetic images are test inputs only, never new UI evidence."""
from pathlib import Path
import tempfile
import hashlib
import unittest
from unittest import mock
from PIL import Image, ImageDraw
from evidence import capture_pages, OPTIONAL_PAGES, parse_viewport, BASE_COMMIT, PAGES, SCHEMA, SIZE, THEMES, check_image, compare, digest, write_report


class DigestGate(unittest.TestCase):
    def test_known_empty_short_and_multichunk_binary_sha256(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fixture.bin"
            fixtures = (
                (b"", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
                (b"abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
                (bytes(range(256)) * 8193 + b"chunk-end\x00\xff",
                 "11e6dbef2663e885e22736a447050f4285e3632769e6b9ea00bff8726d815dd6"),
            )
            # Simulate the absent Python 3.11 hashlib.file_digest API even
            # if these offline tests run on a newer interpreter.
            with mock.patch.object(hashlib, "file_digest", create=True, side_effect=AttributeError("unavailable")):
                for content, expected in fixtures:
                    with self.subTest(size=len(content)):
                        path.write_bytes(content)
                        self.assertEqual(digest(path), expected)
                with self.assertRaises(FileNotFoundError):
                    digest(path.with_name("not-created"))


class Gate(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.a, self.b = (Path(t.name)/s for s in ("legacy","preview"))
        self.a.mkdir()
        self.b.mkdir()
        old = {"platform":"win32", "arch":"x64", "commit":BASE_COMMIT, "locale":"zh-CN",
               "viewport":{"width":1448,"height":960},"pages":[]}
        new = {"platform":"win32","arch":"x64","locale":"zh-CN","contentPixels":list(SIZE),"scale":1,
               "commit":"synthetic-unit-test-only","schema":SCHEMA,"pages":[]}
        for theme in THEMES:
            im = Image.new("RGB",SIZE, "#f8f8f8" if theme=="light" else "#181818")
            d = ImageDraw.Draw(im)
            for i in range(256):
                d.rectangle((0, i, 300, i), fill=(i,255-i,i))
            for name, (route, _, marker) in PAGES.items():
                filename = f"{name}-{theme}.png"
                im.save(self.b/filename)
                img = {"theme":theme,"file":filename,"sha256":digest(self.b/filename)}
                new["pages"].append({**img, "section":name, "marker":marker, "geometry":{"client":list(SIZE),"contentInClient":[0,0,*SIZE],"dpi":96}})
                if route:
                    (self.a/filename).write_bytes((self.b/filename).read_bytes())
                    old["pages"].append({**img, "route":route})
        self.new, self.old = new, old
        self.save()

    def compare(self):
        return compare(self.a,self.b, trusted_baselines={"win32":digest(self.a/"manifest.json")})

    def save(self):
        for root, report in ((self.a, self.old),(self.b,self.new)):
            write_report(root/"manifest.json", report)

    def test_only_six_pairable(self):
        pages = self.compare()["pages"]
        matched = [p for p in pages if p["status"]=="measured"]
        self.assertEqual(len(matched), 6)
        self.assertTrue(all(p["fractionMaxChannelDifferenceAbove16"]==0 for p in matched))
        self.assertEqual(sum(p["status"]=="no-legacy-counterpart" for p in pages),2)

    def test_reject_invalid_input_and_marker(self):
        self.new["pages"][0]["sha256"] = "not-valid"
        self.new["pages"][1]["marker"] = "different page"
        self.new["pages"][2]["file"] = "../not-safe.png"
        self.new["pages"][3]["error"] = "no native controls"
        self.save()
        pages = self.compare()["pages"]
        self.assertEqual(sum(p["status"]=="unverified" for p in pages),4)
        self.assertNotIn("meanAbsoluteChannelDifference",next(p for p in pages if p["status"]=="unverified"))

    def test_reject_cross_os(self):
        self.new["platform"]="linux"
        self.save()
        with self.assertRaises(ValueError):
            self.compare()

    def test_unpinned_baseline_and_missing_crop(self):
        with self.assertRaisesRegex(ValueError, "verified capture"):
            compare(self.a,self.b)
        self.new["pages"][0].pop("geometry")
        self.save()
        self.assertEqual(self.compare()["pages"][0]["status"], "unverified")

    def test_alternate_viewport_requires_separate_pin(self):
        size = (1000,700)
        self.old["viewport"] = {"width":size[0],"height":size[1]}
        self.new["contentPixels"] = list(size)
        for root, report in ((self.a,self.old),(self.b,self.new)):
            for row in report["pages"]:
                path = root/row["file"]
                with Image.open(path) as original:
                    cropped = original.crop((0,0,*size))
                cropped.save(path)
                row["sha256"] = digest(path)
                if root == self.b:
                    row["geometry"] = {"client":list(size),"contentInClient":[0,0,*size],"dpi":96}
        self.save()
        with self.assertRaisesRegex(ValueError, "verified capture"):
            self.compare()
        pin = digest(self.a/"manifest.json")
        measured = compare(self.a,self.b,legacy_manifest_sha256=pin)
        self.assertEqual(measured["contentPixels"],list(size))
        self.assertEqual(sum(r["status"]=="measured" for r in measured["pages"]),6)
        self.new["contentPixels"] = list(SIZE)
        self.save()
        with self.assertRaisesRegex(ValueError, "mismatch"):
            compare(self.a,self.b,legacy_manifest_sha256=pin)

    def test_opt_in_proxies_uses_exact_old_agent_route(self):
        self.new["sections"] = list(capture_pages(True))
        _,_,marker = OPTIONAL_PAGES["proxies"]
        for theme in THEMES:
            filename = f"proxies-{theme}.png"
            src = self.b/f"kernels-{theme}.png"
            (self.b/filename).write_bytes(src.read_bytes())
            (self.a/filename).write_bytes(src.read_bytes())
            img = {"theme":theme,"file":filename,"sha256":digest(src)}
            self.new["pages"].append({**img,"section":"proxies","marker":marker,
                "geometry":{"client":list(SIZE),"contentInClient":[0,0,*SIZE],"dpi":96}})
            self.old["pages"].append({**img,"route":"/agent"})
        self.save()
        report=self.compare()
        self.assertEqual(len(report["pages"]),10)
        self.assertEqual(sum(r["status"]=="measured" for r in report["pages"]),8)
        self.assertTrue(all(r["legacyRoute"]=="/agent" for r in report["pages"] if r["section"]=="proxies"))
        self.new["pages"].pop()
        self.save()
        self.assertEqual(sum(r["status"]=="unverified" for r in self.compare()["pages"]),1)
        self.new.pop("sections")
        self.save()
        with self.assertRaisesRegex(ValueError,"unexpected native page"):
            self.compare()

    def test_extension_and_migration_requested_set_does_not_hide_missing_captures(self):
        self.new["sections"] = list(capture_pages(False,True))
        self.save()
        report=self.compare()
        self.assertEqual(len(report["pages"]),12)
        self.assertEqual(sum(r["status"]=="unverified" for r in report["pages"]),4)
        self.new["sections"].remove("migration")
        self.save()
        with self.assertRaisesRegex(ValueError,"requested section"):
            self.compare()

    def test_catalog_capture_matches_only_local_original_routes(self):
        self.new["sections"] = list(capture_pages(False,False,True))
        self.assertEqual(OPTIONAL_PAGES["accounts"][0],"/account/list")
        self.assertEqual(OPTIONAL_PAGES["windowtemplates"][0],"/templates")
        self.save()
        report=self.compare()
        self.assertEqual(len(report["pages"]),12)
        self.assertEqual(sum(r["status"]=="unverified" for r in report["pages"]),4)
        self.new["sections"].remove("windowtemplates")
        self.save()
        with self.assertRaisesRegex(ValueError,"requested section"):
            self.compare()

    def test_local_api_capture_requires_default_disabled_marker_and_no_legacy_comparison(self):
        self.assertEqual(OPTIONAL_PAGES["localapi"],(None,("API & AI MCP",),"已关闭"))
        self.new["sections"] = list(capture_pages(False,False,False,True))
        self.save()
        report=self.compare()
        self.assertEqual(len(report["pages"]),10)
        self.assertEqual(sum(r["status"]=="unverified" for r in report["pages"]),2)

    def test_cleanup_errors_do_not_relabel_capture(self):
        self.new["cleanupErrors"] = ["owned browser still closing"]
        self.save()
        report = self.compare()
        self.assertEqual(report["cleanupErrors"],self.new["cleanupErrors"])
        self.assertEqual(sum(r["status"]=="measured" for r in report["pages"]),6)

    def test_viewport_bounds(self):
        self.assertEqual(parse_viewport("1000x700"),(1000,700))
        for value in ("900x700","960x639","3000x3000","1024","1000X700"):
            with self.assertRaises(ValueError):
                parse_viewport(value)

    def test_flat_and_wrong_size(self):
        with self.assertRaises(ValueError):
            check_image(Image.new("RGB",SIZE,"white"),"light")
        with self.assertRaises(ValueError):
            check_image(Image.new("RGB",(100,100),"white"),"light")

    def test_reject_wrong_theme(self):
        with Image.open(self.b/"kernels-dark.png") as im, self.assertRaises(ValueError):
            check_image(im, "light")

if __name__ == "__main__":
    unittest.main()
