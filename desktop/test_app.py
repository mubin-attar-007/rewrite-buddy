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


print("\n4. the clipboard is handed back on every path that took it")
# Reading a selection means pressing Ctrl+C for the user, which overwrites
# their clipboard. Forgetting to undo that on a path they can reach -- closing
# the panel, a selection too long, a selection with no text -- silently costs
# them whatever they had copied. Driving the real App would register a hotkey
# and a tray icon, so these call the unbound methods against a stand-in, the
# same way section 7 of test_ui.py drives the Pause switch.
import rewrite_buddy


class ClipboardApp(rewrite_buddy.App):
    """The real methods, none of the App's own start-up.

    Subclassed rather than duck-typed so these are genuinely the shipped
    methods; __init__ is deliberately not called, because the real one opens a
    Tk root, a log file and a rate limiter.
    """

    def __init__(self, restore=True, maxChars=20):
        self.cfg = {"restoreClipboard": restore, "maxChars": maxChars}
        self.saved_clipboard = "the user's own text"
        self.clipboard_held = True
        self.clipboard_seq = winapi.clipboard_sequence()
        self.panel = None
        self.written = []
        self.closed = False
        self.logged = []
        self.log = _FakeLog(self.logged)
        self._stop_stream = threading.Event()

    def _close_panel(self):
        self.closed = True


class _FakeLog:
    """The App logs when it declines to restore; nothing here reads a file."""

    def __init__(self, sink):
        self.sink = sink

    def info(self, *a, **k):
        self.sink.append(("info", a))

    def warning(self, *a, **k):
        self.sink.append(("warning", a))


def with_fake_clipboard(app, fn, moved=False):
    """Stub both halves: what we write, and whether the clipboard has moved on.

    `moved=True` is the user copying something of their own while the panel sat
    open -- the case where putting our text back would be the same theft in the
    other direction.
    """
    real_set = rewrite_buddy.winapi.set_clipboard_text
    real_seq = rewrite_buddy.winapi.clipboard_sequence
    rewrite_buddy.winapi.set_clipboard_text = lambda t: app.written.append(t) or True
    rewrite_buddy.winapi.clipboard_sequence = lambda: (
        app.clipboard_seq + 1 if moved else app.clipboard_seq)
    try:
        fn()
    finally:
        rewrite_buddy.winapi.set_clipboard_text = real_set
        rewrite_buddy.winapi.clipboard_sequence = real_seq


app = ClipboardApp()
with_fake_clipboard(app, lambda: app._dismiss_panel())
check("closing the panel puts the old clipboard back",
      app.written == ["the user's own text"], repr(app.written))
check("and tears the panel down as well", app.closed is True)
check("and does not put it back twice", app.saved_clipboard is None)

app = ClipboardApp()
with_fake_clipboard(app, lambda: (app._restore_clipboard(),
                                  app._restore_clipboard()))
check("a second restore is a no-op", len(app.written) == 1, repr(app.written))

app = ClipboardApp(restore=False)
with_fake_clipboard(app, lambda: app._dismiss_panel())
check("a user who turned restore off is left alone", app.written == [], repr(app.written))

app = ClipboardApp()
app.saved_clipboard = None
with_fake_clipboard(app, lambda: app._dismiss_panel())
check("an empty clipboard is not written back as the word None",
      app.written == [], repr(app.written))

# An explicit None has to mean "restore an empty clipboard", not "work out what
# to restore" -- the two used to be indistinguishable.
app = ClipboardApp()
with_fake_clipboard(app, lambda: app._restore_clipboard(None))
check("restoring an explicitly empty clipboard writes nothing",
      app.written == [] and app.saved_clipboard == "the user's own text", repr(app.written))

# The capture paths hand in their own local, because self.saved_clipboard is
# only set once the capture has actually succeeded.
app = ClipboardApp()
with_fake_clipboard(app, lambda: app._restore_clipboard("something else"))
check("a caller's own saved value is honoured",
      app.written == ["something else"], repr(app.written))

# The panel has no timeout and no close-on-focus-loss, so it can sit open while
# the user goes off and copies something else.
app = ClipboardApp()
with_fake_clipboard(app, lambda: app._dismiss_panel(), moved=True)
check("something the user copied in the meantime is not overwritten",
      app.written == [], repr(app.written))
check("and the decision is logged rather than silent",
      any("moved on" in str(a) for _, a in app.logged), repr(app.logged))

src = open(rewrite_buddy.__file__, encoding="utf-8").read()
check("a second press keeps the first saved value",
      "if not self.clipboard_held:\n                self.saved_clipboard = saved" in src)
check("the paste is only undone if the paste happened",
      'if not winapi.send_ctrl("v"):' in src)
check("and the rewrite is left on the clipboard when it did not",
      "leave the rewrite there; restoring would destroy it" in src)
check("the copy timeout is the message that mentions administrator mode",
      "blocks keystrokes into it" in src and
      src.index("Nothing was copied") > src.index("another program is holding"))
check("the too-long and no-text bail-outs both restore it",
      src.count("self._restore_clipboard(saved)") >= 3, str(src.count("self._restore_clipboard(saved)")))
check("accept() hands the saved value to the paste thread and clears the hold",
      "self.saved_clipboard = None" in src and "self.clipboard_held = False" in src
      and src.index("self.clipboard_held = False") < src.index("self._close_panel()"))
check("the restore is skipped when the clipboard has moved on",
      "winapi.clipboard_sequence() != seq" in src)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
