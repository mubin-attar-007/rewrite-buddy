"""Settings window and panel: the controls, not just the streaming path.

test_app.py proves the hotkey registers and test_e2e.py drives a rewrite from
end to end. Neither touches the Settings window, the tray's Pause switch, or
most of the panel's states -- an audit found collect(), show_test_result(),
set_placeholder(), set_custom_visible(), set_chips_enabled() and the pause flag
referenced by no test at all. Those are the controls a user meets first, and a
settings form that silently drops a field is the quietest bug this app can have.

Everything here drives the real tkinter widgets. Windows are withdrawn so the
run never steals focus from whatever the user is doing.
"""

import sys
import tkinter as tk

import core
import ui

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


def pump(root, seconds=0.12):
    import time
    end = time.time() + seconds
    while time.time() < end:
        root.update()
        time.sleep(0.01)


root = tk.Tk()
root.withdraw()
theme = ui.Theme.current()

print("\n1. the Settings window round-trips every field")
CFG = {
    "provider": "gemini",
    "gemini": {"apiKey": "AIzaSTOREDKEY", "model": "gemini-2.5-flash"},
    "openrouter": {"apiKey": "sk-or-v1-STORED", "model": "anthropic/claude-3.5-haiku"},
    "ollama": {"endpoint": "http://localhost:11434", "model": "llama3.1"},
    "hotkey": "Ctrl+Alt+K",
    "defaultAction": core.ACTIONS[0]["id"],
    "autoReplace": False,
    "restoreClipboard": True,
}
saved = {}
tested = {}


def on_save(cfg):
    saved.clear()
    saved.update(cfg)
    return "Saved.", True


def on_test(cfg):
    tested.clear()
    tested.update(cfg)


win = ui.SettingsWindow(root, theme, CFG, on_save, on_test, lambda: None)
win.win.withdraw()
pump(root)

loaded = win.collect()
check("the saved provider is shown", loaded["provider"] == "gemini", loaded["provider"])
check("the Gemini key is loaded", loaded["gemini"]["apiKey"] == "AIzaSTOREDKEY")
check("the Gemini model is loaded", loaded["gemini"]["model"] == "gemini-2.5-flash")
check("the OpenRouter key is loaded", loaded["openrouter"]["apiKey"] == "sk-or-v1-STORED")
check("the Ollama endpoint is loaded", loaded["ollama"]["endpoint"] == "http://localhost:11434")
check("the hotkey is loaded", loaded["hotkey"] == "Ctrl+Alt+K", loaded["hotkey"])
check("restoreClipboard is loaded", loaded["restoreClipboard"] is True)
check("autoReplace is loaded", loaded["autoReplace"] is False)

# Type into the real widgets, the way a user would.
win.vars["provider"].set("openrouter")
win.vars["gemini_key"].set("  AIzaEDITED  ")          # padded on purpose
win.vars["or_model"].set("openai/gpt-4o-mini")
win.vars["ol_endpoint"].set("http://127.0.0.1:11434")
win.vars["hotkey"].set("Ctrl+Alt+J")
win.vars["auto_replace"].set(1)
win.vars["restore_clipboard"].set(0)
pump(root)

edited = win.collect()
check("a changed provider is collected", edited["provider"] == "openrouter")
check("a changed key is collected", edited["gemini"]["apiKey"] == "AIzaEDITED",
      repr(edited["gemini"]["apiKey"]))
check("surrounding spaces are stripped from the key",
      edited["gemini"]["apiKey"] == edited["gemini"]["apiKey"].strip())
check("a changed model is collected", edited["openrouter"]["model"] == "openai/gpt-4o-mini")
check("a changed endpoint is collected", edited["ollama"]["endpoint"] == "http://127.0.0.1:11434")
check("a changed hotkey is collected", edited["hotkey"] == "Ctrl+Alt+J")
check("a toggled checkbox is collected as a bool",
      edited["autoReplace"] is True and edited["restoreClipboard"] is False,
      f'{edited["autoReplace"]}/{edited["restoreClipboard"]}')
check("the other provider's key is kept, not wiped",
      edited["openrouter"]["apiKey"] == "sk-or-v1-STORED", edited["openrouter"]["apiKey"])

print("\n2. Save and Test connection report back")
win._save()
pump(root)
check("Save hands the collected settings to the app", saved.get("provider") == "openrouter")
check("Save shows a confirmation", win.save_label.cget("text") == "Saved.",
      win.save_label.cget("text"))

win._test()
pump(root)
check("Test hands the CURRENT form values over, not the stored ones",
      tested.get("gemini", {}).get("apiKey") == "AIzaEDITED",
      str(tested.get("gemini")))
check("the button is disabled while checking", str(win.btn_test.cget("state")) == "disabled")
check("a 'checking' message is shown", "heck" in win.test_label.cget("text"),
      win.test_label.cget("text"))

win.show_test_result("Key works.", True)
pump(root)
check("a success message is shown", win.test_label.cget("text") == "Key works.")
check("and the button is usable again", str(win.btn_test.cget("state")) == "normal")
win.show_test_result("That key was rejected.", False)
pump(root)
check("a failure message is shown too", win.test_label.cget("text") == "That key was rejected.")
check("failure is coloured as an error",
      win.test_label.cget("fg") == theme.error, win.test_label.cget("fg"))

print("\n3. no widget on the Settings window ever shows a whole key")
visible = []


def walk(w):
    for child in w.winfo_children():
        try:
            text = child.cget("text")
            if text:
                visible.append(str(text))
        except Exception:
            pass
        walk(child)


walk(win.win)
blob = " ".join(visible)
check("the stored key is not printed in a label", "AIzaSTOREDKEY" not in blob)
check("the edited key is not printed in a label", "AIzaEDITED" not in blob)
check("the OpenRouter key is not printed in a label", "sk-or-v1-STORED" not in blob)
# The entry itself must hold the key -- it is an input -- but masked. Find it
# by the variable it is bound to rather than by a name, so renaming a widget
# cannot quietly turn this check off.
SECRET_VARS = {str(win.vars["gemini_key"]), str(win.vars["or_key"])}
PLAIN_VARS = {str(win.vars["ol_endpoint"]), str(win.vars["hotkey"])}
masked, unmasked, plain_ok = [], [], []


def walk_entries(w):
    for child in w.winfo_children():
        if isinstance(child, tk.Entry):
            try:
                var = str(child.cget("textvariable"))
                shown = str(child.cget("show") or "")
            except Exception:
                var, shown = "", ""
            if var in SECRET_VARS:
                (masked if shown else unmasked).append(var)
            elif var in PLAIN_VARS:
                plain_ok.append(shown)
        walk_entries(child)


walk_entries(win.win)
check("both key fields were found on the window", len(masked) + len(unmasked) == 2,
      f"{len(masked)} masked, {len(unmasked)} not")
check("every key field is masked", not unmasked, str(unmasked))
check("non-secret fields are NOT masked", all(s == "" for s in plain_ok), str(plain_ok))

win.destroy()
pump(root)
check("the window destroys cleanly", win._destroyed is True)
check("destroy is idempotent", (win.destroy() or True))

print("\n4. the rewrite panel covers all of its states")
events = []
panel = ui.RewritePanel(
    root, theme, core.ACTIONS, "Google Gemini", core.ACTIONS[0]["id"], "",
    "teh quick brown fox",
    callbacks={
        "run": lambda a, c: events.append(("run", a, c)),
        "accept": lambda t: events.append(("accept", t)),
        "copy": lambda t: events.append(("copy", t)),
        "retry": lambda a, c: events.append(("retry", a, c)),
        "close": lambda: events.append(("close",)),
        "auto_replace": False,
    },
)
panel.win.withdraw()
pump(root)

panel.set_placeholder("Select some text first.")
pump(root)
check("a placeholder is shown", "Select some text" in panel.out.get("1.0", "end"),
      panel.out.get("1.0", "end").strip()[:60])

panel.set_streaming()
pump(root)
check("streaming clears the previous text", panel.out.get("1.0", "end").strip() == "",
      repr(panel.out.get("1.0", "end")))
panel.append_chunk("Hello ")
panel.append_chunk("world.")
pump(root)
check("chunks accumulate in order", panel.out.get("1.0", "end").strip() == "Hello world.",
      repr(panel.out.get("1.0", "end")))

panel.set_result("Final text.")
pump(root)
check("the final result replaces the stream", panel.out.get("1.0", "end").strip() == "Final text.")

panel.set_error("The model returned nothing.")
pump(root)
check("an error is shown to the user", "nothing" in panel.out.get("1.0", "end"),
      panel.out.get("1.0", "end").strip()[:60])
check("an error leaves nothing acceptable behind",
      str(panel.btn_replace["state"]) == "disabled", str(panel.btn_replace["state"]))
check("but the action chips stay usable so you can retry",
      all(str(c.cget("state")) == "normal" for c in panel._chips.values()))

panel.set_status("Working\u2026")
pump(root)
check("a status line can be set", "Working" in panel.out.get("1.0", "end"))

panel.set_chips_enabled(False)
pump(root)
states = [str(b.cget("state")) for b in panel._chips.values()]
check("every action chip can be disabled while a rewrite runs",
      states and all(s == "disabled" for s in states), str(states))
panel.set_chips_enabled(True)
pump(root)
check("and enabled again", all(str(b.cget("state")) == "normal" for b in panel._chips.values()))

panel.set_custom_visible(True)
pump(root)
# winfo_ismapped() is 0 for every child of a withdrawn window, so it cannot
# tell "not packed" from "not on screen yet". winfo_manager() can.
check("the custom-instruction box can be shown", panel.custom_wrap.winfo_manager() == "pack",
      repr(panel.custom_wrap.winfo_manager()))
panel.set_custom_visible(False)
pump(root)
check("and hidden again", panel.custom_wrap.winfo_manager() == "",
      repr(panel.custom_wrap.winfo_manager()))

print("\n5. the panel's buttons do what they say")
panel.set_result("The quick brown fox.")
pump(root)
check("Replace becomes usable once there is a result",
      str(panel.btn_replace["state"]) == "normal", str(panel.btn_replace["state"]))
events.clear()
panel._accept()
pump(root)
check("Replace hands back the result text",
      events and events[0][0] == "accept" and events[0][1] == "The quick brown fox.",
      str(events))
events.clear()
panel._copy()
pump(root)
check("Copy hands back the result text too",
      events and events[0][0] == "copy", str(events))
check("Copy confirms itself on the button", panel.btn_copy.cget("text") == "Copied",
      panel.btn_copy.cget("text"))
events.clear()
panel._retry()
pump(root)
check("Retry asks for the same action again",
      events and events[0][0] == "retry", str(events))
events.clear()
panel.close()
check("closing calls back so the app can restore focus",
      events and events[0][0] == "close", str(events))

# Nothing may be accepted before a result exists: that would paste a stale or
# empty string over the user's selection.
fresh = ui.RewritePanel(
    root, theme, core.ACTIONS, "Google Gemini", core.ACTIONS[0]["id"], "", "hello",
    callbacks={"run": lambda a, c: None, "accept": lambda t: events.append(("accept", t)),
               "copy": lambda t: events.append(("copy", t)), "retry": lambda a, c: None,
               "close": lambda: None, "auto_replace": False})
fresh.win.withdraw()
pump(root)
events.clear()
fresh._accept()
fresh._copy()
check("a panel with no result accepts nothing", not events, str(events))
check("and Replace is disabled on it", str(fresh.btn_replace["state"]) == "disabled")
fresh.destroy()

print("\n6. the panel lands fully on screen")
panel.win.deiconify()
panel.show_near_cursor()
pump(root, 0.3)
x, y = panel.win.winfo_x(), panel.win.winfo_y()
w, h = panel.win.winfo_width(), panel.win.winfo_height()
sw, sh = root.winfo_screenwidth(), root.winfo_screenheight()
check("the panel has real size", w > 50 and h > 50, f"{w}x{h}")
check("its left edge is on screen", x >= -5, str(x))
check("its top edge is on screen", y >= -5, str(y))
check("its right edge is on screen", x + w <= sw + 5, f"{x}+{w} vs {sw}")
check("its bottom edge is on screen", y + h <= sh + 5, f"{y}+{h} vs {sh}")
print(f"    panel {w}x{h} at {x},{y} on a {sw}x{sh} desktop")

panel.destroy()
pump(root)
root.destroy()

print("\n7. the tray's Pause switch really stops the hotkey")
# Driving the whole App would register a real hotkey and a real tray icon, so
# bind the method to a stand-in: the contract under test is one early return,
# and getting it wrong means a "paused" app that still grabs the clipboard.
import rewrite_buddy


def Path_read_init():
    import pathlib
    return pathlib.Path(rewrite_buddy.__file__).read_text(encoding="utf-8")


class FakeApp:
    def __init__(self, paused):
        self.paused = paused
        self.started = 0

    def _hotkey_work(self):
        self.started += 1


started = []
real_thread = rewrite_buddy.threading.Thread


class CountingThread(real_thread):
    def start(self):
        started.append(1)          # never actually run the capture


rewrite_buddy.threading.Thread = CountingThread
try:
    running = FakeApp(paused=False)
    rewrite_buddy.App.on_hotkey(running)
    check("an active app starts the capture", len(started) == 1, str(len(started)))

    started.clear()
    paused_app = FakeApp(paused=True)
    rewrite_buddy.App.on_hotkey(paused_app)
    check("a paused app does nothing at all", len(started) == 0, str(len(started)))
finally:
    rewrite_buddy.threading.Thread = real_thread

check("the real App starts un-paused",
      "self.paused = False" in Path_read_init(), "paused did not default to False")

print("\n8. the settings window offers live underlining")
import core as _core
_cfg = dict(_core.DEFAULTS)
_cfg["liveUnderline"] = True
_cfg["liveStyleSuggestions"] = False
_root = tk.Tk()
_root.withdraw()
_win = ui.SettingsWindow(_root, ui.Theme.current(), _cfg,
                         on_save=lambda c: ("", True), on_test=lambda c: None,
                         on_close=lambda: None)
check("the switch starts where the config left it",
      _win.vars["live_underline"].get() is True)
check("so does the style switch", _win.vars["live_style"].get() is False)
collected = _win.collect()
check("and both are saved back",
      collected["liveUnderline"] is True
      and collected["liveStyleSuggestions"] is False, str(collected)[:120])
_win.vars["live_underline"].set(False)
check("switching it off is saved too",
      _win.collect()["liveUnderline"] is False)
check("nothing else was disturbed",
      _win.collect()["hotkey"] == _cfg["hotkey"]
      and _win.collect()["provider"] == _cfg["provider"])
try:
    _win.close()
except Exception:
    pass
try:
    _root.destroy()
except tk.TclError:
    pass

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
