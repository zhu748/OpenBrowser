import unittest
from dataclasses import replace
from policy import (Control, GateError, WindowEvidence, SNAPSHOT_TITLE, STAGE_TITLE,
                    accept_ready_open, action_index, canonical_role, focused_location, parse_window_properties,
                    prove_owned_modal, unique, control_matches, verify_review_manifest)


class PolicyTests(unittest.TestCase):
    def test_chooser_requires_exact_native_owner_and_pid(self):
        app = 51
        parent = 0x100a
        evidence = WindowEvidence(0x10b0, app, SNAPSHOT_TITLE, parent)
        kwargs = dict(expected_pid=app, main_xid=parent, title=SNAPSHOT_TITLE,
                      atspi_pid=app, atspi_role="file-chooser")
        prove_owned_modal(evidence, **kwargs)
        for item in (replace(evidence, xid=parent), replace(evidence, transient_for=0),
                     replace(evidence, pid=52), replace(evidence, title=STAGE_TITLE)):
            with self.assertRaises(GateError):
                prove_owned_modal(item, **kwargs)
        for override in ({"atspi_pid": 52}, {"atspi_role": "frame"}, {"title": "Unrelated dialog"}):
            with self.assertRaises(GateError):
                prove_owned_modal(evidence, **(kwargs | override))

    def test_xprop_exact_owner_pid(self):
        text = "WM_TRANSIENT_FOR(WINDOW): window id # 0x100a\n_NET_WM_PID(CARDINAL) = 51\n"
        self.assertEqual(parse_window_properties(text), (0x100a, 51))
        for bad in ("", text + text, text.replace("0x100a", "unknown"), text.replace("51", "not-a-pid")):
            with self.assertRaises(GateError):
                parse_window_properties(bad)

    def test_exact_enum_not_nickname_controls_authorized_roles(self):
        class Role:
            PUSH_BUTTON = object()
            TOGGLE_BUTTON = object()
            MENU_ITEM = object()
            CHECK_BOX = object()
            FILE_CHOOSER = object()
            DIALOG = object()
            OTHER = object()
        self.assertEqual(canonical_role(Role.PUSH_BUTTON, Role), "push-button")
        self.assertEqual(canonical_role(Role.CHECK_BOX, Role), "check-box")
        self.assertEqual(canonical_role(Role.FILE_CHOOSER, Role), "file-chooser")
        self.assertEqual(canonical_role(Role.DIALOG, Role), "dialog")
        self.assertEqual(canonical_role(Role.OTHER, Role), "<other>")
        self.assertEqual(canonical_role("push-button", Role), "<other>")
        self.assertEqual(canonical_role(None, Role), "<other>")
        disabled = Control("exact", canonical_role(Role.PUSH_BUTTON, Role), True, True, False)
        self.assertTrue(control_matches(disabled, "exact", {"push-button"}))
        with self.assertRaises(GateError):
            action_index(disabled, ("click",))
        self.assertFalse(control_matches(replace(disabled, role=canonical_role(Role.OTHER, Role)), "exact", {"push-button"}))

    def test_control_needs_exact_name_unique_role_and_usable_action(self):
        ok = Control("选择快照并预检", "push-button", True, True, True, actions=("click",))
        rows = [(object(), ok), (object(), replace(ok, name="other"))]
        self.assertEqual(unique(rows, lambda c: control_matches(c, ok.name, {"push-button"}))[1], ok)
        with self.assertRaises(GateError):
            unique(rows + [(object(), ok)], lambda c: control_matches(c, ok.name, {"push-button"}))
        self.assertIsNone(unique(rows, lambda c: control_matches(c, ok.name, {"check-box"})))
        self.assertEqual(action_index(ok, ("click", "press")), 0)
        for bad in (replace(ok, enabled=False), replace(ok, showing=False),
                    replace(ok, actions=("unknown",)), replace(ok, actions=("click", "click"))):
            with self.assertRaises(GateError):
                action_index(bad, ("click", "press"))
        unnamed = replace(ok, actions=("",))
        with self.assertRaises(GateError):
            action_index(unnamed, ("click",))
        self.assertEqual(action_index(unnamed, ("click",), allow_unnamed=True), 0)

    def test_read_only_open_wait_checks_each_observation_and_accepts_once(self):
        ready=Control("Open","push-button",True,True,True,actions=("click",))
        disabled=replace(ready,enabled=False)
        mock=object()
        observed=[None,(mock,disabled),(mock,ready),(mock,ready)]
        now=[0.0]
        calls=[]
        def observe():
            calls.append("verified-modal-and-location")
            return observed.pop(0)
        def invoke(pair):
            self.assertEqual(pair,(mock,ready))
            calls.append("accepted")
        accept_ready_open(observe,invoke,now=lambda:now[0],
                          pause=lambda delay:now.__setitem__(0,now[0]+delay))
        self.assertEqual(calls,["verified-modal-and-location"]*4+["accepted"])
        self.assertAlmostEqual(now[0],.4)

    def test_open_wait_never_accepts_unready_or_late_control(self):
        ready=Control("Open","push-button",True,True,True,actions=("click",))
        for pair in (None,(object(),replace(ready,enabled=False)),(object(),replace(ready,showing=False))):
            now=[0.0]
            with self.assertRaisesRegex(GateError,"chooser_open_not_ready"):
                accept_ready_open(lambda:pair,lambda _:self.fail("accepted an unready control"),
                                  seconds=.5,now=lambda:now[0],
                                  pause=lambda delay:now.__setitem__(0,now[0]+delay))
            self.assertAlmostEqual(now[0],.5)
        now=[0.0]
        def slow_observer():
            now[0]=1.0
            return object(),ready
        with self.assertRaisesRegex(GateError,"chooser_open_not_ready"):
            accept_ready_open(slow_observer,lambda _:self.fail("accepted after deadline"),
                              seconds=.5,now=lambda:now[0],pause=lambda _:None)

    def test_open_wait_does_not_wait_out_lost_ownership_focus_or_exact_location(self):
        disabled=Control("Open","push-button",True,True,False,actions=("click",))
        for reason in ("chooser_owner_unproven","chooser_focus_changed","chooser_location_changed_before_accept","unsafe_synthetic_destination"):
            now=[0.0]
            calls=[]
            def observe():
                calls.append(reason)
                if len(calls)==1:
                    return object(),disabled
                raise GateError(reason)
            with self.assertRaisesRegex(GateError,reason):
                accept_ready_open(observe,lambda _:self.fail("accepted after guard was lost"),
                                  now=lambda:now[0],pause=lambda delay:now.__setitem__(0,now[0]+delay))
            self.assertEqual(len(calls),2)

    def test_open_ready_must_pass_final_fresh_guard_and_named_action(self):
        ready=Control("Open","push-button",True,True,True,actions=("click",))
        mock=object()
        for final in (None,(mock,replace(ready,enabled=False)),(mock,replace(ready,actions=("press",))),
                      (mock,replace(ready,name="Other")),(mock,replace(ready,role="menu-item"))):
            observations=iter(((mock,ready),final))
            with self.assertRaisesRegex(GateError,"chooser_open_changed_before_accept"):
                accept_ready_open(lambda:next(observations),lambda _:self.fail("accepted changed final control"))
        for actions in (("",),("unknown",),("click","click"),("toggle",)):
            with self.assertRaisesRegex(GateError,"unexpected_native_action"):
                accept_ready_open(lambda:(mock,replace(ready,actions=actions)),lambda _:self.fail("accepted unsafe action"))
        calls=[]
        def fail_invoke(_):
            calls.append("invoke")
            raise GateError("native_action_rejected")
        with self.assertRaisesRegex(GateError,"native_action_rejected"):
            accept_ready_open(lambda:(mock,ready),fail_invoke)
        self.assertEqual(calls,["invoke"],"never retry a rejected Open")

    def test_location_must_be_focused_editable_text(self):
        location = Control("", "text", True, True, True, editable=True, focused=True)
        self.assertTrue(focused_location(location))
        for bad in (replace(location, focused=False), replace(location, editable=False),
                    replace(location, role="password-text"), replace(location, showing=False),
                    replace(location, enabled=False)):
            self.assertFalse(focused_location(bad))

    def test_exact_inert_manifest_subset(self):
        groups = {"ga": "迁移测试 A", "gb": "迁移测试 B"}
        manifest = {"schema": 1, "kind": "openbrowser-legacy-group-metadata-stage",
                    "sourceSha256": "a" * 64, "approvedPlanSha256": "b" * 64, "applyAllowed": False,
                    "groups": [{"sourceRow": str(i + 1), "legacyId": key, "targetId": str(i) * 32, "name": value}
                               for i, (key, value) in enumerate(groups.items())]}
        kwargs = dict(source="a" * 64, plan="b" * 64, expected_groups=groups)
        self.assertEqual(verify_review_manifest(manifest, **kwargs), {"0" * 32: groups["ga"], "1" * 32: groups["gb"]})
        for bad in (manifest | {"applyAllowed": True}, manifest | {"sourceSha256": "c" * 64},
                    manifest | {"groups": manifest["groups"][:1]},
                    manifest | {"groups": [manifest["groups"][0], manifest["groups"][0]]},
                    manifest | {"groups": [manifest["groups"][0] | {"name": "unexpected"}, manifest["groups"][1]]}):
            with self.assertRaises(GateError):
                verify_review_manifest(bad, **kwargs)


if __name__ == "__main__":
    unittest.main()
