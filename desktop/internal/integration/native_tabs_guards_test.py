"""Exercise actual workflow predicates and exact namespace selector offline."""
import os
from pathlib import Path
import sys
from unittest import mock
import native_tabs_gui as gui
import subprocess
import unittest

from shared_generation_short_modes_test import evaluate, COMMON

ROOT = Path(__file__).resolve().parent

class TabsGuards(unittest.TestCase):
    def test_exclusive_opt_in_and_all_independent_prerequisites(self):
        markers = {'[verify-native-tabs]'}
        outcomes = {**{g:'success' for g in COMMON},
                    'repeated_runtime':'skipped','appearance_prerequisites':'skipped',
                    'appearance_runtime':'skipped','appearance_receipt':'skipped',
                    'abnormal_exit_runtime':'skipped','tabs_prerequisites':'success'}
        for gate in ('tabs_prerequisites','tabs_runtime'):
            self.assertTrue(evaluate(gate,outcomes,{},markers))
            self.assertFalse(evaluate(gate,outcomes,{},set()))
            self.assertFalse(evaluate(gate,outcomes,{},markers,cancelled=True))
            self.assertFalse(evaluate(gate,outcomes,{},markers,runner='self-hosted'))
            for other in ('[verify-website-appearance]','[verify-abnormal-exit]','[verify-50-cycles]'):
                self.assertFalse(evaluate(gate,outcomes,{},markers|{other}))
            for key in COMMON:
                for failure in ('failure','skipped','cancelled',''):
                    self.assertFalse(evaluate(gate,{**outcomes,key:failure},{},markers))
            for key in ('repeated_runtime','appearance_prerequisites','appearance_runtime','appearance_receipt','abnormal_exit_runtime'):
                for state in ('success','failure','cancelled',''):
                    self.assertFalse(evaluate(gate,{**outcomes,key:state},{},markers))
            for key in (('appearance_runtime','namespaceEntered'),('appearance_runtime','namespaceReturned'),
                        ('appearance_runtime','namespaceExitCode'),('appearance_receipt','cleanupConfirmed')):
                self.assertFalse(evaluate(gate,outcomes,{key:'true'},markers))
        self.assertFalse(evaluate('tabs_runtime',{**outcomes,'tabs_prerequisites':'failure'},{},markers))

    def test_close_requires_exact_siblings_and_never_replays_key(self):
        # Replace only OS observations/action with deterministic fakes.
        # The actual entry's sequencing and production shape predicate run.
        events = []
        def require(pid, xid, expected):
            events.append(('proof',expected))
            rows = [(gui.A,False),(gui.B,True)] if expected == 'b' else [(gui.A,True)]
            if not gui.tab_shape(rows,expected):
                raise RuntimeError()
        with mock.patch.object(sys,'argv',['probe','42','100','close']), \
             mock.patch.object(gui,'verify_window',return_value='100'), \
             mock.patch.object(gui,'require_tabs',side_effect=require), \
             mock.patch.object(gui,'owned_key',side_effect=lambda pid,xid,key:events.append(('key',key))), \
             mock.patch('builtins.print'):
            gui.main()
        self.assertEqual(events,[('proof','b'),('key','ctrl+w'),('proof','a')])
        for fail_after_key in (False,True):
            events=[]
            def fail(pid,xid,expected):
                events.append(('proof',expected))
                if expected == ('a' if fail_after_key else 'b'):
                    raise RuntimeError()
            with mock.patch.object(sys,'argv',['probe','42','100','close']), \
                 mock.patch.object(gui,'verify_window',return_value='100'), \
                 mock.patch.object(gui,'require_tabs',side_effect=fail), \
                 mock.patch.object(gui,'owned_key',side_effect=lambda pid,xid,key:events.append(('key',key))):
                with self.assertRaises(RuntimeError):
                    gui.main()
            self.assertEqual(events.count(('key','ctrl+w')),int(fail_after_key))

    def test_diagnostic_observation_codes_do_not_grant_action(self):
        for rows,code in (([(gui.A,True),(gui.B,False)],'tabs_accessibility_sibling_count'),
                          ([(gui.A,False)],'tabs_accessibility_selected_count'),
                          ([('private',True)],'tabs_accessibility_names_or_order')):
            with mock.patch.object(gui,'tab_rows',return_value=rows), \
                 mock.patch.object(gui.time,'monotonic',side_effect=[0,1,16]), \
                 mock.patch.object(gui.time,'sleep'):
                with self.assertRaisesRegex(RuntimeError,'^'+code+'$'):
                    gui.require_tabs(42,'100','a')
        self.assertEqual(gui.safe_code(RuntimeError('raw private URL')),'tabs_accessibility_query_unconfirmed')
        events=[]
        with mock.patch.object(sys,'argv',['probe','42','100','new']), \
             mock.patch.object(gui,'verify_window',return_value='100'), \
             mock.patch.object(gui,'require_tabs',side_effect=lambda pid,xid,expected:events.append(('proof',expected))), \
             mock.patch.object(gui,'owned_key',side_effect=lambda pid,xid,key:events.append(('key',key))), \
             mock.patch('builtins.print'):
            gui.main()
        self.assertEqual(events,[('proof','a'),('key','ctrl+t')])

    def test_exact_namespace_selector(self):
        source=(ROOT/'shared_generation_namespace.sh').read_text()
        self.assertEqual(source.count("tabs) selector='^TestLiveNativeTabs$'; deadline=5m ;;"),1)
        self.assertIn('${3:-} == tabs',source)
        subprocess.run(['/bin/bash','-n',str(ROOT/'shared_generation_namespace.sh')],check=True)

if __name__=='__main__':unittest.main()
