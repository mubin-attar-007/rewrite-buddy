"""The suggestion card: where it lands, and the one style it must not have.

The card is the only part of live underlining that the pointer is meant to
hit, so it is the one window here WITHOUT WS_EX_TRANSPARENT -- and it still
must never take focus, or the correction it types would go somewhere else.
Both are asserted against what Windows reports, not what this code asked for.
"""

import ctypes
import random
import string
import sys
import time
import tkinter as tk
from ctypes import wintypes

import card as cardwin
import overlay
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


WORK = (0, 0, 1920, 1040)      # left, top, right, bottom

print("\n1. where the card lands")
x, y = cardwin.place((100, 200, 40, 18), (240, 70), WORK)
check("under the word by default", (x, y) == (100, 200 + 18 + cardwin.GAP),
      f"{x},{y}")
x, y = cardwin.place((100, 1000, 40, 18), (240, 70), WORK)
check("above it when there is no room below", y == 1000 - cardwin.GAP - 70,
      str(y))
x, y = cardwin.place((1800, 200, 40, 18), (240, 70), WORK)
check("never off the right edge", x + 240 <= WORK[2], str(x))
x, y = cardwin.place((-50, 200, 40, 18), (240, 70), WORK)
check("never off the left edge", x >= WORK[0], str(x))
x, y = cardwin.place((100, 10, 40, 1020), (240, 70), WORK)
check("still on screen when it fits neither above nor below",
      WORK[1] <= y <= WORK[3] - 70, str(y))
x, y = cardwin.place((100, 200, 40, 18), (240, 70), (0, 0, 300, 400))
check("a small work area is respected too", x + 240 <= 300 and y + 70 <= 400,
      f"{x},{y}")

print("\n2. the card never covers the word it is about")
rect = (100, 200, 40, 18)
x, y = cardwin.place(rect, (240, 70), WORK)
check("it starts below the underline", y >= rect[1] + rect[3])

# ------------------------------------------------------------- real window --

GWL_EXSTYLE = -20
user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.GetAncestor.restype = wintypes.HWND
user32.GetAncestor.argtypes = [wintypes.HWND, ctypes.c_uint]
user32.WindowFromPoint.restype = wintypes.HWND
user32.WindowFromPoint.argtypes = [wintypes.POINT]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsWindowVisible.argtypes = [wintypes.HWND]


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(RECT)]


def real_rect(hwnd):
    """Where Windows says the window is -- not where we asked for it."""
    r = RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(r))
    return (r.left, r.top, r.right - r.left, r.bottom - r.top)

print("\n3. the real window")
root = tk.Tk()
root.withdraw()
victim = tk.Toplevel(root)
victim.title("RewriteBuddy CardTest "
             + "".join(random.choices(string.ascii_uppercase, k=8)))
victim.geometry("360x160+150+150")
root.update()
time.sleep(0.4)
root.update()
winapi.focus_window(user32.GetAncestor(wintypes.HWND(victim.winfo_id()), 2))
time.sleep(0.4)
root.update()

theme = ui.Theme.current()
card = cardwin.Card(root, theme)
before_fg = winapi.get_foreground_window()
started = card.start()
root.update()
time.sleep(0.4)
root.update()
check("it can be created", started)

if not started:
    skip("the card's behaviour", "it was not created")
else:
    hwnd = user32.GetAncestor(wintypes.HWND(card._window.winfo_id()), 2)
    style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    check("it cannot be activated", bool(style & cardwin.WS_EX_NOACTIVATE))
    check("it is not in Alt-Tab", bool(style & cardwin.WS_EX_TOOLWINDOW))
    # The whole point: unlike the overlay, clicks must land ON this window.
    check("clicks do NOT pass through it",
          not (style & overlay.WS_EX_TRANSPARENT))
    check("creating it did not move the foreground",
          winapi.get_foreground_window() == before_fg,
          winapi.window_title(winapi.get_foreground_window()))

    fired = []
    issue = {"type": "spelling", "text": "teh",
             "message": "Spelling: \u201cthe\u201d",
             "replacements": ["the", "tech", "ten"]}
    actions = [("the", True, lambda: fired.append("the")),
               ("tech", True, lambda: fired.append("tech")),
               ("Ignore", False, lambda: fired.append("ignore"))]
    shown = card.show(issue, (400.0, 400.0, 40.0, 18.0), actions)
    root.update()
    time.sleep(0.3)
    root.update()
    check("it shows", shown and card.visible)
    check("the foreground still has not moved",
          winapi.get_foreground_window() == before_fg)
    check("it says what is wrong",
          card._message.cget("text") == issue["message"],
          card._message.cget("text"))
    buttons = card._row.winfo_children()
    check("every action became a button", len(buttons) == 3, str(len(buttons)))
    check("the corrections come first",
          [b.cget("text") for b in buttons] == ["the", "tech", "Ignore"],
          str([b.cget("text") for b in buttons]))
    buttons[0].invoke()
    check("clicking one runs its action", fired == ["the"], str(fired))

    check("it publishes where it is, for the hover check",
          card.bounds is not None and len(card.bounds) == 4, str(card.bounds))
    # The assertion that matters most in this file. `bounds` is what the
    # watcher hover-tests against and what the user has to be able to click;
    # if the window is anywhere else, the card is unusable and every other
    # check here still passes. It was 1,000 pixels out when this was written.
    where = real_rect(hwnd)
    check("and the window really is there",
          card.bounds is not None
          and abs(where[0] - card.bounds[0]) <= 2
          and abs(where[1] - card.bounds[1]) <= 2,
          f"asked for {card.bounds}, Windows says {where}")
    if card.bounds:
        bx, by, bw, bh = card.bounds
        check("and that is under the word, on screen",
              by >= 418 and bw > 50 and bh > 20, str(card.bounds))
        point = wintypes.POINT(int(bx + bw / 2), int(by + bh / 2))
        under = user32.WindowFromPoint(point)
        root_of = winapi.root_window(int(under)) if under else 0
        check("the pointer really does hit the card there",
              root_of == int(hwnd), f"0x{root_of:X} vs 0x{int(hwnd):X}")

    check("more corrections than fit are capped",
          cardwin.MAX_FIXES == 3)

    card.hide()
    root.update()
    check("hiding forgets the issue and the bounds",
          not card.visible and card.bounds is None)
    check("but the window stays mapped, parked off screen",
          user32.IsWindowVisible(hwnd))

    card.destroy()
    check("destroying it is clean", card._window is None)

try:
    victim.destroy()
    root.destroy()
except (tk.TclError, NameError):
    pass

print(f"\n{passed} passed, {failed} failed" + (f", {skipped} skipped" if skipped else ""))
sys.exit(1 if failed else 0)
