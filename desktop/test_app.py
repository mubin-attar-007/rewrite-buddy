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
import pathlib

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

class _FakeRoot:
    """Tk's after() without Tk. The App queues its notifications through it."""

    def __init__(self):
        self.queued = []

    def after(self, _delay, fn):
        self.queued.append(fn)


def fake_winapi(app, write=lambda t: True, seq=None, extra=None):
    """Swap winapi out for the duration of one call, counting sequence moves.

    `write` decides whether a clipboard write succeeds. Every write advances
    the sequence number whether it succeeds or not, because winapi empties the
    clipboard before it sets anything -- which is the whole reason the restore
    decisions below cannot be made after the fact.
    """
    state = {"seq": seq if seq is not None else app.clipboard_seq}

    def set_text(text):
        app.written.append(text)
        state["seq"] += 1
        return write(text)

    real = {k: getattr(rewrite_buddy.winapi, k)
            for k in ("set_clipboard_text", "clipboard_sequence")}
    for k, v in (extra or {}).items():
        real[k] = getattr(rewrite_buddy.winapi, k, None)
    rewrite_buddy.winapi.set_clipboard_text = set_text
    rewrite_buddy.winapi.clipboard_sequence = lambda: state["seq"]
    for k, v in (extra or {}).items():
        setattr(rewrite_buddy.winapi, k, v)
    return real, state


def restore_winapi(real):
    for k, v in real.items():
        if v is not None:
            setattr(rewrite_buddy.winapi, k, v)


# A bail-out between two captures writes the first capture back, which advances
# the real sequence number. The debt to the user is still open at that point, so
# the watermark the later restore checks has to move with it -- otherwise Esc
# compares against a stale number, decides the user copied something of their
# own, and leaves our capture on their clipboard for good.
app = ClipboardApp()
real, _ = fake_winapi(app)
try:
    app._restore_clipboard("the first capture")   # the over-the-cap bail-out
    app._dismiss_panel()                          # the user presses Esc
finally:
    restore_winapi(real)
check("a bail-out between two captures does not strand the user's clipboard",
      app.written == ["the first capture", "the user's own text"], repr(app.written))

# winapi empties the clipboard before it sets anything, so a write of ours that
# fails advances the sequence number too. Deciding afterwards whether the
# clipboard "moved on" therefore always said yes -- and the one path whose whole
# job is handing the clipboard back refused to.
app = ClipboardApp()
app.root = _FakeRoot()
real, _ = fake_winapi(app, write=lambda t: t != "the rewrite")
try:
    app._paste(None, "the rewrite", "the user's own text", app.clipboard_seq)
finally:
    restore_winapi(real)
check("a failed write of the rewrite still hands the original back",
      app.written == ["the rewrite", "the user's own text"], repr(app.written))

# ...but a clipboard the user really did move on from is still left alone.
app = ClipboardApp()
app.root = _FakeRoot()
real, _ = fake_winapi(app, write=lambda t: t != "the rewrite",
                      seq=ClipboardApp().clipboard_seq + 99)
try:
    app._paste(None, "the rewrite", "the user's own text", app.clipboard_seq)
finally:
    restore_winapi(real)
check("unless the user had copied something of their own first",
      app.written == ["the rewrite"], repr(app.written))

# Copy reported success whatever the clipboard did, and cleared the hold -- so a
# refused write left the user with nothing on the clipboard and no way back.
app = ClipboardApp()
notes = []
app._notify = lambda m: notes.append(m)
real, _ = fake_winapi(app, write=lambda t: False)
try:
    said_ok = app.copy_only("the rewrite")
finally:
    restore_winapi(real)
check("Copy reports a clipboard write that failed", said_ok is False)
check("and says so out loud", any("clipboard" in n for n in notes), repr(notes))
check("and keeps the debt open so the original can still come back",
      app.clipboard_held is True and app.saved_clipboard == "the user's own text")

# A hotkey press landing inside the paste used to find clipboard_held already
# cleared, adopt our own rewrite as "the user's clipboard", and send a Ctrl+C
# that took the sequence number past the one _paste checks.
app = ClipboardApp()
app.root = _FakeRoot()
app.target_hwnd = 4242
app._busy = threading.Lock()
app.original_text = None
real, _ = fake_winapi(app, extra={
    "focus_window": lambda h: True,
    "get_foreground_window": lambda: 4242,
    "release_modifiers": lambda: None,
    "send_ctrl": lambda k: True,
    "get_clipboard_text": lambda: "whatever is there now",
    "window_title": lambda h: "Notepad",
})
try:
    app.accept("the rewrite")
    check("accept() takes the input lock before the paste starts",
          app._busy.locked() is True)
    before = list(app.written)
    app._hotkey_work()                 # the interloping hotkey press
    check("so a hotkey press during the paste does nothing at all",
          app.written == before and app.original_text is None, repr(app.written))
    for _ in range(200):
        if not app._busy.locked():
            break
        time.sleep(0.02)
    check("and the lock is released once the paste is done",
          app._busy.locked() is False)
finally:
    restore_winapi(real)
check("the rewrite was pasted and the original put back",
      app.written == ["the rewrite", "the user's own text"], repr(app.written))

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
work_body = src.split("    def _hotkey_work(self):")[1].split("\n    def ")[0]
check("every bail-out in the capture restores the clipboard",
      work_body.count("self._restore_clipboard(saved)") == 4,
      str(work_body.count("self._restore_clipboard(saved)")))
check("including the refused keystroke, which may still have copied",
      "if winapi.clipboard_sequence() != seq_before:" in work_body
      and work_body.index("if winapi.clipboard_sequence() != seq_before:")
          < work_body.index("another program is holding"))
# Scoped to accept()'s own body. str.index finds the FIRST occurrence in the
# file, and all three of these strings appear earlier -- in __init__ and in
# _open_panel -- so indexing the whole file was a check that passed even with
# accept() deleted outright.
accept_body = src.split("    def accept(self, text):")[1].split("\n    def ")[0]
check("accept() hands the saved value to the paste thread and clears the hold",
      "self.saved_clipboard = None" in accept_body
      and "args=(hwnd, text, saved, seq" in accept_body
      and accept_body.index("self.clipboard_held = False")
          < accept_body.index("self._close_panel()"))
check("the restore is skipped when the clipboard has moved on",
      "winapi.clipboard_sequence() != seq" in src)


print("\n5. live underlining is wired in, and off by default")
check("it is off until someone asks for it",
      core.DEFAULTS["liveUnderline"] is False)
check("the tray offers a switch for it",
      "Underline mistakes as I type" in src)
check("the switch is saved, so it survives a restart",
      "self.cfg[\"liveUnderline\"] = wanted" in src
      and "core.save_config(self.cfg)" in src)
tray_body = src.split("    def start_tray(self")[1].split("\n    def ")[0]
check("the tray thread hands Tk work back to Tk",
      "self.root.after(0, lambda: (self.start_live" in tray_body)
check("it starts after the tray exists, so a failure can be reported",
      "self.root.after(0, self.start_live)" in src)
check("quitting stops it", "self.stop_live()" in src.split("def quit(self)")[1][:400])
check("saving settings follows what they now say",
      "_apply_live_settings" in src)
start_body = src.split("    def start_live(self")[1].split("\n    def ")[0]
check("the word list is loaded off Tk's thread",
      "threading.Thread(target=work" in start_body)
check("an unavailable engine is reported, not ignored",
      "jsengine.available()" in start_body and "self.live_problem = why" in start_body)
options_body = src.split("    def live_options(self")[1].split("\n    def ")[0]
for key in ("dialect", "dictionary", "style"):
    check(f"the checker is told about {key}", f'"{key}"' in options_body)
check("the app never underlines its own windows",
      "our_pids=(os.getpid(),)" in src)


print("\n6. the suggestion card is wired to the settings it changes")
check("the card is handed to the watcher", "card=self.card" in src)
check("dismissals are loaded at start",
      'ignored=self.cfg.get("liveIgnored")' in src)
ignore_body = src.split("    def _live_ignore(self")[1].split("\n    def ")[0]
check("a dismissal is saved", "core.save_config(self.cfg)" in ignore_body)
check("and the list is capped, not grown for ever",
      "[-500:]" in ignore_body)
check("the same key is not stored twice",
      "if k != key" in ignore_body)
learn_body = src.split("    def _live_learn(self")[1].split("\n    def ")[0]
check("a learned word is saved", "core.save_config(self.cfg)" in learn_body)
check("and used straight away, without a restart",
      "self.live.set_options" in learn_body)
check("the same word is not added twice",
      "w.lower() == word.lower()" in learn_body)
check("an empty word is refused", "if not word:" in learn_body)
check("every window is hidden when it stops",
      "for window in (self.overlay, self.card, self.panel, self.badge)" in src)
check("there is a setting to keep dismissals in",
      core.DEFAULTS["liveIgnored"] == [])


print("\n7. the badge in the corner of the box is wired up")
check("the app builds one", "badgewin.Badge(self.root, self.theme)" in src)
check("and the list it opens", "badgewin.Panel(self.root, self.theme)" in src)
check("both are handed to the watcher",
      "badge=self.badge, panel=self.panel" in src)
live_src = (pathlib.Path(__file__).parent / "live.py").read_text(encoding="utf-8")
check("the watcher is told where the field is",
      "self._badge(list(self.issues), box)" in live_src)
check("losing the field takes the dot away too",
      "self._badge([], None)" in live_src)
check("and closes the list with it", "self._close_panel()" in live_src)
check("the click handler is attached once the loop exists",
      "self._badge.when_clicked(self._toggle_panel)" in live_src)
check("drawing it goes through its own slot, not the overlay's",
      'self._post("badge", self._show_badge' in live_src)
check("applying a fix closes the list",
      live_src.split("    def _ask(self")[1].split("\n    def ")[0]
      .count("self._close_panel()") == 1)

print("\n8. the keys that walk the underlines")
# Windows is the only judge of whether a combination can be registered, so
# these go through the real API, exactly as section 1 does.
walk = winapi.Hotkey.parse("Ctrl+Alt+.")
check("the parser understands a punctuation key", walk.vk == 0xBE, hex(walk.vk))
check("and names it the way a person would", walk.label == "Ctrl+Alt+.", walk.label)
check("Enter too", winapi.Hotkey.parse("Ctrl+Alt+Enter").label == "Ctrl+Alt+Enter")

seen = []
main = winapi.Hotkey.parse(TEST_HOTKEY)
extra_a = winapi.Hotkey.parse("Ctrl+Alt+Shift+.")
extra_b = winapi.Hotkey.parse("Ctrl+Alt+Shift+,")
listener = winapi.HotkeyListener(
    main, lambda: seen.append("main"),
    [(extra_a, lambda: seen.append("a")), (extra_b, lambda: seen.append("b"))])
th = threading.Thread(target=listener.run, daemon=True)
th.start()
ready = listener.wait_until_ready()
check("a listener holding several hotkeys still registers", ready, listener.error or "")
check("and it took the extras too, not just the main one",
      listener.refused == [], str(listener.refused))

# A combination another program owns must not take the main hotkey down with
# it: the rewrite is the feature, the rest is convenience.
blocker = winapi.HotkeyListener(winapi.Hotkey.parse("Ctrl+Alt+Shift+F9"), lambda: None)
tb = threading.Thread(target=blocker.run, daemon=True)
tb.start()
blocker.wait_until_ready()
clashing = winapi.HotkeyListener(
    winapi.Hotkey.parse("Ctrl+Alt+Shift+F10"), lambda: seen.append("main2"),
    [(winapi.Hotkey.parse("Ctrl+Alt+Shift+F9"), lambda: seen.append("clash"))])
tc = threading.Thread(target=clashing.run, daemon=True)
tc.start()
check("a hotkey another program owns does not stop the app starting",
      clashing.wait_until_ready(timeout=2.0), clashing.error or "")
check("and the refusal is reported rather than swallowed",
      clashing.refused == ["Ctrl+Alt+Shift+F9"], str(clashing.refused))
clashing.stop(); tc.join(timeout=2)
blocker.stop(); tb.join(timeout=2)
listener.stop(); th.join(timeout=2)
check("every listener thread exits cleanly",
      not th.is_alive() and not tb.is_alive() and not tc.is_alive())

# The app side: which keys it asks for, and what they do when pressed.
check("the app names the keys in one place", "LIVE_KEYS = (" in src)
for spec in ('"Ctrl+Alt+."', '"Ctrl+Alt+,"', '"Ctrl+Alt+Enter"',
             '"Ctrl+Alt+Backspace"'):
    check(f"including {spec}", spec in src)
check("they are handed to the listener with the main hotkey",
      "self.live_hotkeys()" in src.split("def start_hotkey")[1][:600])
check("they are only held while underlining is on",
      'if not self.cfg.get("liveUnderline")' in src.split("def live_hotkeys")[1][:400])
check("switching underlining on claims them",
      "self.sync_live_keys()" in src.split("def _live_go")[1].split("\n    def ")[0])
check("switching it off gives them back",
      "self.sync_live_keys()" in src.split("def stop_live")[1].split("\n    def ")[0])
key_body = src.split("def _live_key")[1].split("\n    def ")[0]
check("a press does nothing while the app is paused", "self.paused" in key_body)
check("or when underlining is not running",
      "self.live is None or not self.live.running" in key_body)
check("one key walks forwards and back", "self.live.cycle(step)" in key_body)
check("and one applies what the card shows",
      "self.live.apply_shown()" in key_body)
check("and one dismisses it", "self.live.ignore_shown()" in key_body)

check("the checker takes those two from any thread",
      "def cycle(self" in live_src and "def apply_shown(self" in live_src)
check("by the queue a click already uses, not by touching Windows",
      'self._ask("cycle"' in live_src and 'self._ask("apply-shown"' in live_src
      and 'self._ask("ignore-shown"' in live_src)
check("every key the app asks for parses",
      all(winapi.Hotkey.parse(spec) for spec, _, _ in rewrite_buddy.App.LIVE_KEYS))

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
