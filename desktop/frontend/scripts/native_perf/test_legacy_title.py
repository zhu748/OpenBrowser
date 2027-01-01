"""Synthetic title provenance and launch-spec regression; no desktop launches."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import benchmark
from diagnostics import safe_exception


TITLE = "OpenBrowser 工作台"
HTML = ('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
        '<title>OpenBrowser 工作台</title></head><body></body></html>')


def fixtures(root, source=HTML, built=HTML):
    for name,body in (("frontend/workbench/index.html",source),("roxy-ui/index.html",built)):
        p=root/name
        p.parent.mkdir(parents=True,exist_ok=True)
        p.write_text(body,encoding="utf-8")


class LegacyNativeTitleTests(unittest.TestCase):
    def test_pinned_document_title_not_constructor_title(self):
        with tempfile.TemporaryDirectory(prefix="legacy-title-fixture-") as directory:
            app=Path(directory)
            fixtures(app)
            self.assertEqual(benchmark.legacy_document_title(app),TITLE)
            args=SimpleNamespace(wails_only=False)
            artifacts=(app,Path("/synthetic-electron"),Path("/synthetic-preview"),
                       Path("/synthetic-fixture"),{"legacy":{"appVersion":"1.0.0","nativeDocumentTitle":TITLE}})
            with (patch.object(benchmark,"private_environment",return_value={}),
                  patch.object(benchmark.subprocess,"run") as seed):
                argv,env,title=benchmark.launch_spec(args,artifacts,"legacy",app/"run")
                self.assertEqual(title,TITLE)
                self.assertNotEqual(title,"OpenBrowser v1.0.0")
                self.assertEqual(argv[0],"/synthetic-electron")
                self.assertEqual(argv[-1],str(app))
                self.assertNotIn("--no-sandbox",argv)
                self.assertNotIn("--disable-setuid-sandbox",argv)
                self.assertNotIn("--ozone-platform=headless",argv)
                self.assertEqual(env["OPENBROWSER_RENDERER"],"workbench")
                seed.assert_called_once()

    def test_reject_ambiguous_missing_or_drifted_title_in_either_file(self):
        invalid=(
            HTML.replace(TITLE,"OpenBrowser v1.0.0"),
            HTML.replace(TITLE,"OpenBrowser 工作台 "),
            HTML.replace("<title>"+TITLE+"</title>",""),
            HTML.replace("</title>","</title><title>"+TITLE+"</title>"),
            HTML.replace("<title>"+TITLE+"</title>","</head><title>"+TITLE+"</title><head>"),
            HTML.replace("<title>",'<title id="extra">'),
            HTML.replace("</title>",""),
            HTML.replace(TITLE,"<b>"+TITLE+"</b>"),
            HTML.replace(TITLE,"OpenBrowser <!-- comment -->工作台"),
            HTML.replace(TITLE,"OpenBrowser &#24037;作台"),
        )
        with tempfile.TemporaryDirectory(prefix="legacy-title-fixture-") as directory:
            app=Path(directory)
            for edited in invalid:
                for source in (True,False):
                    with self.subTest(source=source,edited=edited):
                        fixtures(app,edited if source else HTML,HTML if source else edited)
                        with self.assertRaisesRegex(RuntimeError,benchmark.LEGACY_TITLE_ERROR) as cm:
                            benchmark.legacy_document_title(app)
                        self.assertEqual(safe_exception(cm.exception),"RuntimeError: "+benchmark.LEGACY_TITLE_ERROR)
            fixtures(app)
            built=app/"roxy-ui/index.html"
            built.unlink()
            with self.assertRaisesRegex(RuntimeError,benchmark.LEGACY_TITLE_ERROR):
                benchmark.legacy_document_title(app)
            built.write_bytes(b"\xff")
            with self.assertRaisesRegex(RuntimeError,benchmark.LEGACY_TITLE_ERROR):
                benchmark.legacy_document_title(app)
            built.write_bytes(b"x"*(benchmark.LEGACY_TITLE_MAX_BYTES+1))
            with self.assertRaisesRegex(RuntimeError,benchmark.LEGACY_TITLE_ERROR):
                benchmark.legacy_document_title(app)

    def test_launch_rechecks_title_and_exact_artifact_receipt(self):
        with tempfile.TemporaryDirectory(prefix="legacy-title-fixture-") as directory:
            app=Path(directory)
            fixtures(app)
            args=SimpleNamespace(wails_only=False)
            artifacts=(app,Path("/synthetic-electron"),Path("/synthetic-preview"),
                       Path("/synthetic-fixture"),{"legacy":{"appVersion":"1.0.0","nativeDocumentTitle":TITLE}})
            with (patch.object(benchmark,"private_environment",return_value={}),
                  patch.object(benchmark.subprocess,"run") as seed):
                fixtures(app,built=HTML.replace(TITLE,"changed before launch"))
                with self.assertRaisesRegex(RuntimeError,benchmark.LEGACY_TITLE_ERROR):
                    benchmark.launch_spec(args,artifacts,"legacy",app/"run")
                fixtures(app)
                artifacts[-1]["legacy"]["nativeDocumentTitle"]="OpenBrowser v1.0.0"
                with self.assertRaisesRegex(RuntimeError,benchmark.LEGACY_TITLE_ERROR):
                    benchmark.launch_spec(args,artifacts,"legacy",app/"run")
                seed.assert_not_called()

    def test_unconfined_generated_title_is_not_admitted(self):
        with tempfile.TemporaryDirectory(prefix="legacy-title-fixture-") as directory:
            root=Path(directory)
            app=root/"app"
            fixtures(app)
            destination=root/"outside.html"
            destination.write_text(HTML,encoding="utf-8")
            p=app/"roxy-ui/index.html"
            p.unlink()
            try:
                p.symlink_to(destination)
            except OSError:
                self.skipTest("host does not permit synthetic symlink fixture")
            with self.assertRaisesRegex(RuntimeError,benchmark.LEGACY_TITLE_ERROR):
                benchmark.legacy_document_title(app)


if __name__=="__main__":
    unittest.main()
