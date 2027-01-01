"""Offline invariants. Synthetic images are test inputs only, never new UI evidence."""
from pathlib import Path
import tempfile
import unittest
from PIL import Image, ImageDraw
from evidence import BASE_COMMIT, PAGES, SCHEMA, SIZE, THEMES, check_image, compare, digest, write_report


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
