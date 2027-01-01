"""Offline evaluation of exact short-mode YAML conditions, return and cleanup receipt."""
import copy
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest

sys.dont_write_bytecode=True
from website_appearance_report import CLEANUP, PHASES, TARGET, cleanup_confirmed, validated

WORKFLOW=Path(__file__).resolve().parents[3]/'.github/workflows/wails-shared-generation.yml'
SOURCE=WORKFLOW.read_text(encoding='utf-8')
COMMON=('runner_guard','checkout','revisions','go_setup','prerequisites','test_build','disk_gate','preparation','runtime')


def block(name):
    return next(s for s in SOURCE.split('      - name: ') if '\n        id: '+name+'\n' in s)


def evaluate(name, outcomes, outputs, markers, cancelled=False, runner='github-hosted'):
    # Parse only the fixed, repository-authored condition syntax, substituting
    # controlled synthetic values. No arbitrary expression is accepted from a caller.
    expr=block(name).split('        if: >-\n',1)[1].split('\n        id:',1)[0].strip()
    expr=re.sub(r"(!?)contains\(github\.event\.head_commit\.message, '([^']+)'\)",lambda m:repr((m[2] in markers) != bool(m[1])),expr)
    expr=expr.replace('!cancelled()',repr(not cancelled)).replace('github.event_name',repr('push')).replace('runner.environment',repr(runner))
    expr=re.sub(r'steps\.([a-z_]+)\.outputs\.([A-Za-z]+)',lambda m:repr(outputs.get((m[1],m[2]),'')),expr)
    expr=re.sub(r'steps\.([a-z_]+)\.outcome',lambda m:repr(outcomes.get(m[1],'')),expr)
    expr=' '.join(expr.replace('&&',' and ').replace('||',' or ').split())
    if re.search(r'[^A-Za-z0-9_\-\[\] \'"()=!]',expr): raise AssertionError('unexpected condition syntax')
    return eval(expr,{'__builtins__':{}},{})


class ShortModes(unittest.TestCase):
    def setUp(self):
        self.markers={'[verify-abnormal-exit]','[verify-website-appearance]'}
        self.outcomes={**{g:'success' for g in COMMON},'repeated_runtime':'skipped','appearance_prerequisites':'success','appearance_runtime':'failure','appearance_receipt':'success'}
        self.outputs={('appearance_runtime','namespaceEntered'):'true',('appearance_runtime','namespaceReturned'):'true',('appearance_runtime','namespaceExitCode'):'1',('appearance_receipt','cleanupConfirmed'):'true'}

    def test_exact_conditions_gate_independent_modes(self):
        check=lambda: evaluate('abnormal_exit_runtime',self.outcomes,self.outputs,self.markers)
        self.assertTrue(check()) # native appearance selected, normal child failed, cleanup validated
        self.outcomes['appearance_runtime']='success';self.outputs[('appearance_runtime','namespaceExitCode')]='0';self.assertTrue(check())
        self.outcomes['appearance_runtime']='failure';self.assertFalse(check()) # exit/outcome conflict
        self.outputs[('appearance_runtime','namespaceExitCode')]='1';self.assertTrue(check())
        for g in COMMON+('appearance_prerequisites','appearance_receipt'):
            original=self.outcomes[g]
            for failed in ('failure','skipped','cancelled',''):
                self.outcomes[g]=failed;self.assertFalse(check(),g+' '+failed)
            self.outcomes[g]=original
        for key in self.outputs:
            original=self.outputs[key]
            self.outputs[key]='';self.assertFalse(check(),str(key));self.outputs[key]='false';self.assertFalse(check(),str(key));self.outputs[key]=original
        self.assertFalse(evaluate('abnormal_exit_runtime',self.outcomes,self.outputs,self.markers,cancelled=True))
        self.assertFalse(evaluate('abnormal_exit_runtime',self.outcomes,self.outputs,self.markers,runner='self-hosted'))
        self.outcomes['repeated_runtime']='failure';self.assertFalse(check());self.outcomes['repeated_runtime']='skipped'
        # Appearance not explicitly requested: all three steps skipped and no stale outputs.
        self.markers.remove('[verify-website-appearance]');self.outcomes.update(appearance_prerequisites='skipped',appearance_runtime='skipped',appearance_receipt='skipped');self.outputs={}
        self.assertTrue(check())
        self.markers.add('[verify-website-appearance]');self.assertFalse(check()) # requested but incomplete
        self.markers.remove('[verify-website-appearance]');self.outputs[('appearance_runtime','namespaceEntered')]='true';self.assertFalse(check())

    def test_appearance_prerequisite_and_runtime_conditions(self):
        for name in ('appearance_prerequisites','appearance_runtime'):
            self.assertTrue(evaluate(name,self.outcomes,self.outputs,self.markers))
            self.assertFalse(evaluate(name,self.outcomes,self.outputs,self.markers,cancelled=True))
            for g in COMMON:
                self.outcomes[g]='failure';self.assertFalse(evaluate(name,self.outcomes,self.outputs,self.markers));self.outcomes[g]='success'
        self.outcomes['appearance_prerequisites']='failure'
        self.assertFalse(evaluate('appearance_runtime',self.outcomes,self.outputs,self.markers))

    def test_exact_shell_return_markers_no_real_namespace(self):
        script=textwrap.dedent(block('appearance_runtime').split('        run: |\n',1)[1])
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);stub=root/'timeout';stub.write_text('#!/bin/sh\nexit "$STUB_RC"\n');stub.chmod(0o700)
            for rc in (0,1,124,125,137,143):
                output=root/'output';output.write_text('')
                env={**os.environ,'PATH':str(root)+':/usr/bin:/bin','STUB_RC':str(rc),'GITHUB_OUTPUT':str(output),'RUN_ROOT':'/nonexistent-fixture','GITHUB_SHA':'a'*40}
                result=subprocess.run(['/bin/bash','-c',script],env=env,capture_output=True,text=True)
                self.assertEqual(result.returncode,rc)
                expected='namespaceEntered=true\n'
                if rc in (0,1):expected+=f'namespaceReturned=true\nnamespaceExitCode={rc}\n'
                self.assertEqual(output.read_text(),expected)

    def test_cleanup_receipt_requires_positive_separate_stages_and_outcome(self):
        identity={'commit':'a'*40,'testBinarySha256':'b'*64,'target':TARGET}
        report={'schema':'ob-native-website-appearance-v1','status':'incomplete','identity':identity,'observations':{},'failureCode':'website_appearance_ui_unconfirmed','phases':[{'name':n,'passed':True,'durationMs':1} for n in PHASES[:3]+CLEANUP]}
        report['phases'][2]['passed']=False
        self.assertTrue(cleanup_confirmed(validated(report,identity),'failure'))
        for outcome in ('skipped','cancelled','success','unconfirmed'):
            self.assertFalse(cleanup_confirmed(validated(report,identity),outcome))
        for mutate in (lambda r:r['phases'].pop(),lambda r:r['phases'][-2].update(passed=False),lambda r:r['phases'][0].update(passed=False),lambda r:r.pop('failureCode'),lambda r:r['phases'][2].update(passed=True),lambda r:r['identity'].update(commit='c'*40),lambda r:r.update(rawPath='private')):
            bad=copy.deepcopy(report);mutate(bad);self.assertFalse(cleanup_confirmed(validated(bad,identity),'failure'))
        self.assertFalse(cleanup_confirmed(None,'failure'))

if __name__=='__main__':unittest.main()
