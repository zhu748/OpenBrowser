"""Regression contract for pre-checkout steps, runnable from any directory."""
from pathlib import Path
import re
import unittest


WORKFLOW = Path(__file__).resolve().parents[4] / ".github/workflows/wails-native-group-page.yml"


class WorkflowContract(unittest.TestCase):
    def test_precheckout_commands_use_existing_repository_root(self):
        lines = WORKFLOW.read_text(encoding="utf-8").splitlines()
        checkout = [i for i,line in enumerate(lines)
                    if re.fullmatch(r"      - uses: actions/checkout@[^ ]+", line)]
        self.assertEqual(len(checkout), 1, "expected exactly one pinned checkout")
        pre = lines[:checkout[0]]
        starts = [i for i,line in enumerate(pre) if line.startswith("      - ")]
        self.assertTrue(starts, "expected the pre-checkout host guard")
        blocks = ["\n".join(pre[start:end]) for start,end in
                  zip(starts, starts[1:]+[len(pre)])]
        commands = [block for block in blocks if re.search(r"^        run:", block,re.M)]
        self.assertTrue(commands, "expected a host guard command before checkout")
        for block in commands:
            # The job's desktop default only exists after checkout. A guard
            # must explicitly execute in the pre-existing workspace root.
            self.assertRegex(block, r"(?m)^        working-directory: \.$")
        guard = next(block for block in commands if "Require disposable non-root hosted Linux x64 runner" in block)
        for requirement in ("github-hosted", "$RUNNER_OS", "$RUNNER_ARCH", "$(id -u) != 0", "x86_64"):
            self.assertIn(requirement, guard)


if __name__ == "__main__":
    unittest.main()
