"""End-to-end test of the real mechanism: synthetic Ctrl+C out of a live
window, and Ctrl+V back into it.

SAFETY: a synthetic Ctrl+V lands wherever Windows focus actually is. Before
sending any keystroke this test confirms the foreground window is its own, by
a unique title, and SKIPS rather than risk typing into the user's editor.
"""

import random
import string
import sys
import time
import tkinter as tk

import ui
import winapi

passed = failed = skipped = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


def skip(name, why):
    global skipped
    skipped += 1
    print(f"  SKIP  {name}  ({why})")


TITLE = "RewriteBuddy SelfTest " + "".join(random.choices(string.ascii_uppercase, k=8))


def pump(root, seconds):
    end = time.time() + seconds
    while time.time() < end:
        root.update()
        time.sleep(0.01)


def we_have_focus() -> bool:
    return winapi.window_title(winapi.get_foreground_window()) == TITLE


# ---------------------------------------------------------------- panel UI --

print("\n1. panel widget behaviour")
root = tk.Tk()
root.withdraw()
theme = ui.Theme.current()

import core

events = []
panel = ui.RewritePanel(
    root, theme, core.ACTIONS, "Google Gemini", "fix", "",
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
root.update()

check("original text shown", panel.orig.get("1.0", "end-1c") == "teh quick brown fox")
check("Replace disabled before a result", str(panel.btn_replace["state"]) == "disabled")
check("all 7 actions rendered as chips", len(panel._chips) == 7)

panel.set_streaming()
root.update()
panel.append_chunk("The quick ")
panel.append_chunk("brown fox")
root.update()
check("chunks accumulate in the output box",
      panel.out.get("1.0", "end-1c") == "The quick brown fox",
      repr(panel.out.get("1.0", "end-1c")))
check("chips disabled while streaming", str(panel._chips["fix"]["state"]) == "disabled")

panel.set_result("The quick brown fox.")
root.update()
check("Replace enabled once done", str(panel.btn_replace["state"]) == "normal")
check("chips re-enabled", str(panel._chips["fix"]["state"]) == "normal")

panel.btn_replace.invoke()
root.update()
check("Replace fires accept with the result",
      ("accept", "The quick brown fox.") in events, repr(events))

panel._pick("clarity")
root.update()
check("clicking a chip requests that action", ("run", "clarity", "") in events)
check("active chip is highlighted", panel._chips["clarity"]["bg"] == theme.chip_active)

check("instruction field hidden for non-custom actions",
      panel.custom_wrap.winfo_manager() == "")
panel._pick("custom")
root.update()
# winfo_ismapped is always 0 while the parent Toplevel is withdrawn, so ask the
# geometry manager whether the widget is packed instead.
check("Custom reveals the instruction field", panel.custom_wrap.winfo_manager() == "pack")
check("Custom with no text does not fire a run",
      not any(e[0] == "run" and e[1] == "custom" for e in events))
panel.custom_var.set("make it rhyme")
panel._pick("custom")
root.update()
check("Custom with text fires a run", ("run", "custom", "make it rhyme") in events)
panel._pick("shorten")
root.update()
check("instruction field hidden again when leaving Custom",
      panel.custom_wrap.winfo_manager() == "")

panel.set_result("A result to retry.")
root.update()
panel.btn_retry.invoke()
root.update()
check("Retry uses its own callback (so it can bypass the cache)",
      any(e[0] == "retry" for e in events), repr(events[-3:]))

panel.set_status("Staying under the rate limit\u2026 4s")
root.update()
check("status message is displayed", "rate limit" in panel.out.get("1.0", "end-1c"))

panel.set_error("Gemini rejected the API key (400).")
root.update()
check("error shown in the output box", "rejected the API key" in panel.out.get("1.0", "end-1c"))
check("Replace disabled on error", str(panel.btn_replace["state"]) == "disabled")

panel.destroy()
root.update()
check("destroy is idempotent", (panel.destroy() or True))

# ------------------------------------------------- real keystroke round trip --

print("\n2. live Ctrl+C / Ctrl+V against a real window")

win = tk.Toplevel(root)
win.title(TITLE)
win.geometry("460x200+120+120")
box = tk.Text(win, font=("Segoe UI", 11))
box.pack(fill="both", expand=True)
box.insert("1.0", "teh cat sat on teh mat")
win.deiconify()
win.lift()
win.focus_force()
box.focus_set()
pump(root, 0.4)

# Use the app's own focus restoration, which is what the paste path relies on.
# This both improves reliability here and exercises that code for real.
for _ in range(5):
    if we_have_focus():
        break
    winapi.focus_window(winapi.root_window(win.winfo_id()))
    pump(root, 0.25)

if not we_have_focus():
    # Windows refuses SetForegroundWindow to a process the user is not
    # interacting with (the foreground lock). In the real app the hotkey press
    # grants us that right; a test launched in the background has no such
    # claim, so skip rather than report a defect that is not there.
    reason = "Windows foreground lock — run this test with no other window active"
    skip("synthetic copy", reason)
    skip("synthetic paste", reason)
else:
    box.tag_add("sel", "1.0", "end-1c")
    box.mark_set("insert", "end-1c")
    pump(root, 0.2)

    saved_clipboard = winapi.get_clipboard_text()
    seq_before = winapi.clipboard_sequence()

    winapi.release_modifiers()
    # The return value is the contract test_core.py cannot exercise without a
    # window of its own: here there is one, and it has focus.
    check("send_ctrl reports the copy as delivered", winapi.send_ctrl("c") is True)

    deadline = time.time() + 1.5
    copied = False
    while time.time() < deadline:
        root.update()
        if winapi.clipboard_sequence() != seq_before:
            copied = True
            break
        time.sleep(0.02)

    check("Ctrl+C changed the clipboard", copied)
    grabbed = winapi.get_clipboard_text() if copied else None
    check("copied exactly the selection",
          (grabbed or "").strip() == "teh cat sat on teh mat", repr(grabbed))

    # Now the paste half: replace the selection with a corrected version.
    if not we_have_focus():
        skip("synthetic paste", "focus moved away mid-test")
    else:
        rewritten = "The cat sat on the mat."
        winapi.set_clipboard_text(rewritten)
        box.tag_add("sel", "1.0", "end-1c")
        pump(root, 0.15)

        winapi.release_modifiers()
        check("and reports the paste as delivered", winapi.send_ctrl("v") is True)
        pump(root, 0.8)

        content = box.get("1.0", "end-1c")
        check("Ctrl+V replaced the text in the live window",
              content.strip() == rewritten, repr(content))

    if saved_clipboard is not None:
        winapi.set_clipboard_text(saved_clipboard)
    else:
        winapi.set_clipboard_text("")

try:
    win.destroy()
    root.destroy()
except Exception:
    pass

print(f"\n{passed} passed, {failed} failed, {skipped} skipped")
sys.exit(1 if failed else 0)
