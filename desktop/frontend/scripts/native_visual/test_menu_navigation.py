"""Unit policy checks; only the CI native adapter exercises real AT-SPI."""
from dataclasses import replace
import unittest
from menu_navigation import Control, TRIGGER, SETTINGS, MIGRATION, WINDOW_TEMPLATES, trigger, settings, choose_action, navigate


class MenuPolicy(unittest.TestCase):
    def setUp(self):
        self.popup = Control(TRIGGER,"combo-box",True,True,expandable=True,has_popup=True,actions=("click",))
        self.entry = Control(SETTINGS,"menu-item",True,True,within_workspace_menu=True,actions=("press",))
        # Exact Ubuntu run4 diagnostics: trigger action is select, entry's
        # action index exists but its name is empty. Both themes agreed.
        self.run4_popup = replace(self.popup,expandable=False,actions=("select",))
        self.run4_entry = replace(self.entry,actions=("",))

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
        self.assertIsNone(settings([("unrelated",replace(self.entry,within_workspace_menu=False))]))
        button = replace(self.entry,role="push-button",within_workspace_menu=False)
        self.assertIsNone(settings([("unrelated",button)]))
        self.assertIsNotNone(settings([("entry",replace(button,within_workspace_menu=True))]))
        for candidate in (replace(self.entry,showing=False),replace(self.entry,enabled=False),replace(self.entry,editable=True),replace(self.entry,name="语言")):
            self.assertIsNone(settings([("hidden",candidate)]))
        with self.assertRaisesRegex(RuntimeError,"ambiguous"):
            settings([("a",self.entry),("b",self.entry)])

    def test_approved_named_entries_are_distinct_and_no_unapproved_route(self):
        migration=replace(self.entry,name=MIGRATION)
        templates=replace(self.entry,name=WINDOW_TEMPLATES)
        nodes=[("settings",self.entry),("migration",migration),("templates",templates)]
        self.assertEqual(settings(nodes,MIGRATION),("migration",migration))
        self.assertEqual(settings(nodes,WINDOW_TEMPLATES),("templates",templates))
        self.assertIsNone(settings([("my_templates",replace(self.entry,name="我的模板"))],"我的模板"))
        self.assertIsNone(settings([("delete",replace(self.entry,name="delete"))],"delete"))
        with self.assertRaisesRegex(ValueError,"unapproved"):
            navigate(lambda:[],lambda *_:None,lambda *_:None,lambda:False,"delete")

    def test_prefer_expansion_do_not_guess_multiple_actions(self):
        self.assertEqual(choose_action(replace(self.popup,actions=("click","expand")),True),1)
        self.assertEqual(choose_action(self.entry,False),0)
        for actions in (("collapse","dismiss"),("delete",),("other",),("click","click"),("",),()):
            with self.assertRaisesRegex(RuntimeError,"no unique"):
                choose_action(replace(self.popup,actions=actions),True)

    def test_run4_action_forms_are_exact_not_general_fallback(self):
        self.assertEqual(choose_action(self.run4_popup,True),0)
        self.assertEqual(choose_action(self.run4_entry,False),0)
        self.assertEqual(choose_action(replace(self.run4_entry,name=MIGRATION),False),0)
        self.assertEqual(choose_action(replace(self.run4_entry,name=WINDOW_TEMPLATES),False),0)
        for c in (replace(self.run4_entry,within_workspace_menu=False),replace(self.run4_entry,showing=False),
                  replace(self.run4_entry,enabled=False),replace(self.run4_entry,editable=True),
                  replace(self.run4_entry,name="语言"),replace(self.run4_entry,role="entry")):
            with self.assertRaisesRegex(RuntimeError,"unapproved"):
                choose_action(c,False)
        for c in (replace(self.run4_entry,actions=(" ",)),replace(self.run4_entry,actions=("","")),
                  replace(self.run4_entry,actions=("","other")),replace(self.run4_entry,actions=("other",)),
                  replace(self.run4_entry,role="push-button"),replace(self.run4_popup,role="push-button"),
                  replace(self.run4_popup,has_popup=False,expandable=True),replace(self.run4_popup,actions=("select","unrelated"))):
            with self.assertRaisesRegex(RuntimeError,"no unique"):
                choose_action(c,c.name==TRIGGER)

    def test_open_once_even_with_delayed_menu(self):
        state = {"opened":False,"ready":False,"remaining":3}
        calls=[]
        def read():
            nodes=[("popup",replace(self.run4_popup,expanded=state["opened"]))]
            if state["opened"]:
                state["remaining"]-=1
                if state["remaining"]<=0:
                    nodes.append(("settings",self.run4_entry))
            return nodes
        def invoke(node,control,index):
            calls.append((node,index))
            if node=="popup":
                state["opened"]=True
            else:
                self.assertEqual(control,self.run4_entry)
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
        def invoke(node,control,index):
            calls.append(node)
            state["ready"]=True
        def wait(fn,_):
            for _ in range(8):
                if result:=fn():
                    return result
            raise RuntimeError("not ready")
        navigate(read,invoke,wait,lambda:state["ready"])
        self.assertEqual(calls,["settings"])

    def test_no_retry_or_success_without_page_marker(self):
        # Real diagnostic also showed the popup's expanded flag false while
        # its menu item was visible. Must select that exact item once and not
        # click the popup or retry if the resulting page marker is absent.
        calls=[]
        def wait(fn,message):
            for _ in range(3):
                if result:=fn():
                    return result
            raise RuntimeError(message)
        with self.assertRaisesRegex(RuntimeError,"page marker not confirmed"):
            navigate(lambda:[("popup",self.run4_popup),("settings",self.run4_entry)],
                     lambda node,control,index:calls.append((node,index)),wait,lambda:False)
        self.assertEqual(calls,[("settings",0)])


if __name__=="__main__":
    unittest.main()
