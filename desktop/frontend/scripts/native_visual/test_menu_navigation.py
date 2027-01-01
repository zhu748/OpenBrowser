"""Unit policy checks; only the CI native adapter exercises real AT-SPI."""
from dataclasses import replace
import unittest
from menu_navigation import Control, TRIGGER, SETTINGS, MIGRATION, trigger, settings, choose_action, navigate


class MenuPolicy(unittest.TestCase):
    def setUp(self):
        self.popup = Control(TRIGGER,"combo-box",True,True,expandable=True,has_popup=True,actions=("click",))
        self.entry = Control(SETTINGS,"menu-item",True,True,actions=("press",))

    def test_webkit_popup_and_gnome_menu_button(self):
        for role in ("combo-box","push-button-menu","push-button"):
            p = replace(self.popup,role=role)
            self.assertEqual(trigger([("popup",p)]),("popup",p))
        unsafe = [replace(self.popup,name="语言"),replace(self.popup,editable=True),
                  replace(self.popup,expandable=False,has_popup=False),replace(self.popup,showing=False),
                  replace(self.popup,enabled=False),replace(self.popup,role="entry")]
        for p in unsafe:
            self.assertIsNone(trigger([("popup",p)]))
        with self.assertRaisesRegex(RuntimeError,"ambiguous"):
            trigger([("a",self.popup),("b",self.popup)])

    def test_settings_requires_named_menu_semantics(self):
        self.assertIsNotNone(settings([("entry",self.entry)]))
        button = replace(self.entry,role="push-button")
        self.assertIsNone(settings([("unrelated",button)]))
        self.assertIsNotNone(settings([("entry",replace(button,within_workspace_menu=True))]))
        self.assertIsNone(settings([("hidden",replace(self.entry,showing=False))]))

    def test_migration_named_entry_is_distinct_and_no_unapproved_route(self):
        migration=replace(self.entry,name=MIGRATION)
        self.assertEqual(settings([("settings",self.entry),("migration",migration)],MIGRATION),("migration",migration))
        with self.assertRaisesRegex(ValueError,"unapproved"):
            navigate(lambda:[],lambda *_:None,lambda *_:None,lambda:False,"delete")

    def test_prefer_expansion_do_not_guess_multiple_actions(self):
        self.assertEqual(choose_action(replace(self.popup,actions=("click","expand")),True),1)
        self.assertEqual(choose_action(self.entry,False),0)
        with self.assertRaisesRegex(RuntimeError,"no unique"):
            choose_action(replace(self.popup,actions=("collapse","dismiss")),True)

    def test_open_once_even_with_delayed_menu(self):
        state = {"opened":False,"ready":False,"remaining":3}
        calls=[]
        def read():
            nodes=[("popup",replace(self.popup,expanded=state["opened"]))]
            if state["opened"]:
                state["remaining"]-=1
                if state["remaining"]<=0:
                    nodes.append(("settings",self.entry))
            return nodes
        def invoke(node,index):
            calls.append((node,index))
            if node=="popup":
                state["opened"]=True
            else:
                state["ready"]=True
        def wait(fn,_):
            for _ in range(8):
                if result:=fn():
                    return result
            raise RuntimeError("not ready")
        navigate(read,invoke,wait,lambda:state["ready"])
        self.assertEqual(calls,[("popup",0),("settings",0)])

    def test_expanded_popup_not_toggled(self):
        calls=[]
        state={"ready":False,"polls":0}
        def read():
            state["polls"]+=1
            nodes=[("popup",replace(self.popup,expanded=True))]
            if state["polls"]>=3:
                nodes.append(("settings",self.entry))
            return nodes
        def invoke(node,index):
            calls.append(node)
            state["ready"]=True
        def wait(fn,_):
            for _ in range(8):
                if result:=fn():
                    return result
            raise RuntimeError("not ready")
        navigate(read,invoke,wait,lambda:state["ready"])
        self.assertEqual(calls,["settings"])


if __name__=="__main__":
    unittest.main()
