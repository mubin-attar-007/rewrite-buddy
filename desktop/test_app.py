"""App-level checks: real hotkey registration, single-instance guard, wiring.

Registers a deliberately odd hotkey (Ctrl+Alt+Shift+F9) so a run never fights
the user's own shortcuts or a running copy of the app.
"""

import sys
import threading
import time

import winapi

passed = failed = 0
TEST_HOTKEY = "Ctrl+Alt+Shift+F9"


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


print("\n1. real hotkey registration with Windows")
hotkey = winapi.Hotkey.parse(TEST_HOTKEY)
fired = threading.Event()

first = winapi.HotkeyListener(hotkey, fired.set)
t1 = threading.Thread(target=first.run, daemon=True)
t1.start()
ok = first.wait_until_ready()
check(f"Windows accepted {hotkey.label}", ok, first.error or "")

# If the first listener really owns it, a second claim on the same combination
# must be refused. That is the only way to prove registration from outside.
second = winapi.HotkeyListener(hotkey, lambda: None)
t2 = threading.Thread(target=second.run, daemon=True)
t2.start()
second_ok = second.wait_until_ready(timeout=2.0)
check("a second listener is refused the same hotkey", not second_ok)
check("the refusal explains itself",
      bool(second.error) and "already using it" in (second.error or ""), second.error or "")

first.stop()
t1.join(timeout=2)
check("listener thread exits cleanly on stop", not t1.is_alive())

# Once released, the combination must be claimable again — proving unregister ran.
third = winapi.HotkeyListener(hotkey, lambda: None)
t3 = threading.Thread(target=third.run, daemon=True)
t3.start()
check("hotkey is claimable again after stop", third.wait_until_ready(timeout=2.0),
      third.error or "")
third.stop()
t3.join(timeout=2)


import os

print("\n2. single-instance guard")
import rewrite_buddy
# A name of our own, not the real one. Against the real name this test would
# pass or fail depending on whether the user has Rewrite Buddy open, which
# tells us nothing about the guard itself.
_name = f"Local\\RewriteBuddy_test_{os.getpid()}"
first_call = rewrite_buddy.already_running(_name)
second_call = rewrite_buddy.already_running(_name)
check("first mutex claim reports free", first_call is False)
check("second claim in the same process reports taken", second_call is True)
check("the guard defaults to the name the app actually ships with",
      rewrite_buddy.MUTEX_NAME == "Global\\RewriteBuddy_SingleInstance_v1")


print("\n3. app wiring")
import core
import providers

cfg = dict(core.DEFAULTS)
check("default provider exists", providers.get_provider(cfg["provider"]) is not None)
check("default action exists", core.get_action(cfg["defaultAction"])["id"] == cfg["defaultAction"])
check("default hotkey parses", winapi.Hotkey.parse(cfg["hotkey"]).label == "Ctrl+Alt+K")
check("default hotkey differs from the extension's Ctrl+Shift+K",
      cfg["hotkey"].lower().replace(" ", "") != "ctrl+shift+k")

for action in core.ACTIONS:
    system, user = core.build_prompt(action["id"], "sample text", "do a thing")
    if not user.strip() or "sample text" not in user:
        check(f"prompt builds for {action['id']}", False)
        break
else:
    check("every action builds a usable prompt", True)

check("max chars cap present", int(core.DEFAULTS["maxChars"]) > 0)
check("clipboard restore on by default", core.DEFAULTS["restoreClipboard"] is True)
check("auto-replace off by default", core.DEFAULTS["autoReplace"] is False)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
