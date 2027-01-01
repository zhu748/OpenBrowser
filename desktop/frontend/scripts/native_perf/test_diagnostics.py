import subprocess
import unittest

from diagnostics import safe_exception


class DiagnosticTests(unittest.TestCase):
    def test_native_command_and_os_error_never_report_paths_or_arguments(self):
        examples = [subprocess.CalledProcessError(7, ["/private/secret", "app-data"], stderr=b"secret-value"),
                    subprocess.TimeoutExpired(["/private/secret", "app-data"], 5),
                    OSError(13, "secret-value", "/private/secret")]
        for error in examples:
            result = safe_exception(error)
            for secret in ("/private", "secret", "app-data"):
                self.assertNotIn(secret, result)
        self.assertIn("exit status 7", safe_exception(examples[0]))
        self.assertIn("errno=13", safe_exception(examples[2]))

    def test_known_stage_reason_only(self):
        self.assertEqual(safe_exception(RuntimeError("named native navigation unavailable: /private/secret")),
                         "RuntimeError: named native navigation unavailable")
        self.assertEqual(safe_exception(RuntimeError("/private/secret")),
                         "RuntimeError: native observation or preparation failed (details withheld)")
