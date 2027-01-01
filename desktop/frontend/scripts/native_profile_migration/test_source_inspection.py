"""Synthetic timing/selection/action tests; never invoke real UI."""
import sys
from pathlib import Path
import unittest
from dataclasses import replace
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'native_migration'))
from policy import Control,GateError
from source_inspection import LABEL,source_proof,wait_source_submit

class SourceInspection(unittest.TestCase):
    def setUp(self):
        self.node=object();self.ready=Control(LABEL,'push-button',True,True,True,actions=('click',));self.proof=source_proof();self.proof.update(sourceOptionExact=True,sourceSelectionReadback=True);self.clock=[0.];self.clicked=[];self.scrolled=[]
    def call(self,observe,invoke=None,seconds=1):
        wait_source_submit(observe,lambda p:self.scrolled.append(p),invoke or (lambda p:self.clicked.append(p)),self.proof,seconds=seconds,now=lambda:self.clock[0],pause=lambda dt:self.clock.__setitem__(0,self.clock[0]+dt))
    def test_disabled_then_enabled_same_exact_button_once(self):
        disabled=(self.node,replace(self.ready,enabled=False));ready=(self.node,self.ready);rows=iter([disabled,ready,ready]);self.call(lambda:next(rows));self.assertEqual(self.clicked,[ready]);self.assertTrue(self.proof['submitActionAccepted']);self.assertEqual(self.proof['observations'],3)
    def test_showing_wait_and_single_scroll(self):
        hidden=(self.node,replace(self.ready,showing=False));ready=(self.node,self.ready);rows=iter([hidden,hidden,ready,ready]);self.call(lambda:next(rows));self.assertEqual(self.scrolled,[hidden]);self.assertEqual(self.clicked,[ready])
    def test_absent_disabled_unshown_or_wrong_action_never_invoke(self):
        cases=[(None,'profile_source_submit_not_found'),((self.node,replace(self.ready,enabled=False)),'profile_source_submit_not_enabled'),((self.node,replace(self.ready,showing=False)),'profile_source_submit_not_showing'),((self.node,replace(self.ready,actions=('delete',))),'profile_source_submit_action_unconfirmed'),((self.node,replace(self.ready,actions=('click','other'))),'profile_source_submit_action_unconfirmed')]
        for value,reason in cases:
            with self.subTest(reason=reason):
                self.setUp()
                with self.assertRaisesRegex(GateError,reason):self.call(lambda:value,seconds=.5)
                self.assertEqual(self.clicked,[]);self.assertFalse(self.proof['submitAttempted']);self.assertLessEqual(len(self.scrolled),1)
    def test_changed_object_source_or_action_never_invokes(self):
        ready=(self.node,self.ready)
        for second in ((object(),self.ready),(self.node,replace(self.ready,actions=('press',))),None):
            self.setUp();rows=iter([(self.node,self.ready),second]);
            with self.assertRaisesRegex(GateError,'profile_source_submit_changed'):self.call(lambda:next(rows))
            self.assertEqual(self.clicked,[])
        self.setUp();calls=[0]
        def observe():
            calls[0]+=1
            if calls[0]>1:raise GateError('profile_source_option_unconfirmed')
            return (self.node,self.ready)
        with self.assertRaisesRegex(GateError,'profile_source_option_unconfirmed'):self.call(observe)
        self.assertEqual(self.clicked,[])
    def test_rejected_single_click_not_repeated(self):
        def fail(pair):self.clicked.append(pair);raise GateError('native_action_rejected')
        with self.assertRaisesRegex(GateError,'native_action_rejected'):self.call(lambda:(self.node,self.ready),invoke=fail)
        self.assertEqual(len(self.clicked),1);self.assertTrue(self.proof['submitAttempted']);self.assertFalse(self.proof['submitActionAccepted'])
    def test_late_observation_never_invokes(self):
        def late():self.clock[0]=2.;return (self.node,self.ready)
        with self.assertRaises(GateError):self.call(late,seconds=1)
        self.assertEqual(self.clicked,[])

if __name__=='__main__':unittest.main()
