"""The dot in the corner of the box, and the list it opens.

Three things matter and are checked against Windows rather than against what
this code asked for:

  * the dot lands inside the bottom-right of the field, and is absent when
    the field is too small or off screen -- a counter floating over unrelated
    content points at something the person cannot see;
  * the pointer hits the dot, so it can be clicked, while the foreground
    never moves;
  * clicking a row in the list runs that row's fix.
"""

import ctypes
import random
import string
import sys
import time
import tkinter as tk
from ctypes import wintypes

import badge as badgewin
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
S = badgewin.SIZE


def issue(kind, text="teh", fixes=("the",), message="Spelling"):
    return {"type": kind, "text": text, "start": 0, "end": len(text),
            "replacements": list(fixes), "message": message}


print("\n1. what the dot says and what colour it is")
count, colour, counts = badgewin.summarise([])
check("nothing wrong is green", colour == badgewin.CLEAN and count == 0)
count, colour, _ = badgewin.summarise([issue("spelling")])
check("one mistake is red", (count, colour) == (1, "#e5484d"), f"{count},{colour}")
count, colour, _ = badgewin.summarise([issue("clarity"), issue("delivery")])
check("clarity beats delivery", colour == "#3b82f6", colour)
count, colour, _ = badgewin.summarise([issue("delivery"), issue("spelling")])
check("a mistake beats everything", colour == "#e5484d", colour)
check("the count is every issue, not the worst category's",
      badgewin.summarise([issue("delivery"), issue("spelling")])[0] == 2)
_, _, counts = badgewin.summarise([issue("spelling"), issue("grammar"),
                                   issue("style")])
check("spelling and grammar are both correctness",
      counts == {"correctness": 2, "clarity": 1}, str(counts))
check("an unknown type still counts as something to fix",
      badgewin.category_of({"type": "nonsense"}) == "correctness")
check("a missing type does not crash it",
      badgewin.category_of({}) == "correctness")
check("the colours match the underlines they stand for",
      all(badgewin.COLORS[k] == overlay.COLORS[k]
          for k in ("correctness", "clarity", "engagement", "delivery")))

print("\n2. where the dot goes")
spot = badgewin.dot_spot((100, 200, 400, 120), WORK)
check("inside the bottom-right corner of the field",
      spot == (100 + 400 - S - badgewin.MARGIN,
               200 + 120 - S - badgewin.MARGIN), str(spot))
check("a field too short for it gets none",
      badgewin.dot_spot((100, 200, 400, 10), WORK) is None)
check("a field too narrow for it gets none",
      badgewin.dot_spot((100, 200, 10, 200), WORK) is None)
check("a field with no size at all gets none",
      badgewin.dot_spot((100, 200, 0, 0), WORK) is None)
check("a field off the bottom of the screen gets none",
      badgewin.dot_spot((100, 1200, 400, 120), WORK) is None)
check("a field off to the right gets none",
      badgewin.dot_spot((2000, 200, 400, 120), WORK) is None)
half = badgewin.dot_spot((100, 980, 400, 200), WORK)
check("a half-visible field gets one in the visible part",
      half is not None and half[1] + S <= WORK[3], str(half))
wide = badgewin.dot_spot((1700, 200, 400, 120), WORK)
check("and never off the right edge",
      wide is not None and wide[0] + S <= WORK[2], str(wide))
check("a window-sized field still gets one inside itself",
      badgewin.dot_spot((0, 0, 1920, 1040), WORK)
      == (1920 - S - badgewin.MARGIN, 1040 - S - badgewin.MARGIN))

print("\n3. where the list goes")
dot = (500, 600, S, S)
x, y = badgewin.panel_spot(dot, (240, 120), WORK)
check("above the dot by default", y == 600 - badgewin.GAP - 120, str(y))
check("right edges aligned, so it opens away from the corner",
      x + 240 == 500 + S, str(x))
x, y = badgewin.panel_spot((500, 10, S, S), (240, 120), WORK)
check("below it when there is no room above",
      y == 10 + S + badgewin.GAP, str(y))
x, y = badgewin.panel_spot((30, 600, S, S), (240, 120), WORK)
check("never off the left edge", x >= WORK[0], str(x))
x, y = badgewin.panel_spot((500, 10, S, S), (240, 1030), WORK)
check("still on screen when it fits neither way",
      WORK[1] <= y <= WORK[3] - 1030 or y == WORK[1], str(y))

# ------------------------------------------------------------- real window --

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.GetAncestor.restype = wintypes.HWND
user32.GetAncestor.argtypes = [wintypes.HWND, ctypes.c_uint]
user32.WindowFromPoint.restype = wintypes.HWND
user32.WindowFromPoint.argtypes = [wintypes.POINT]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsWindowVisible.argtypes = [wintypes.HWND]

GWL_EXSTYLE = -20
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TRANSPARENT = 0x00000020


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(RECT)]


def real_rect(hwnd):
    r = RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(r))
    return (r.left, r.top, r.right - r.left, r.bottom - r.top)


print("\n4. the real dot")
root = tk.Tk()
root.withdraw()
victim = tk.Toplevel(root)
victim.title("RewriteBuddy BadgeTest "
             + "".join(random.choices(string.ascii_uppercase, k=8)))
victim.geometry("400x200+200+200")
root.update()
time.sleep(0.4)
root.update()
winapi.focus_window(user32.GetAncestor(wintypes.HWND(victim.winfo_id()), 2))
time.sleep(0.4)
root.update()

theme = ui.Theme.current()
clicks = []
dot_window = badgewin.Badge(root, theme, on_click=lambda: clicks.append(1))
before_fg = winapi.get_foreground_window()
started = dot_window.start()
root.update()
time.sleep(0.3)
root.update()
check("it can be created", started)

if not started:
    skip("the rest of the real-window checks", "no badge window")
else:
    hwnd = dot_window._hwnd
    check("creating it did not move the foreground",
          winapi.get_foreground_window() == before_fg,
          winapi.window_title(winapi.get_foreground_window()))
    style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    check("it can never be activated", bool(style & WS_EX_NOACTIVATE))
    check("but clicks are NOT passed through it",
          not style & WS_EX_TRANSPARENT)
    check("it starts hidden", dot_window.bounds is None
          and not dot_window.visible)

    field = (220, 220, 360, 160)
    shown = dot_window.show([issue("spelling"), issue("clarity")], field)
    root.update()
    time.sleep(0.2)
    root.update()
    check("it goes up over a field", shown and dot_window.visible)
    check("counting what was found", dot_window.count == 2,
          str(dot_window.count))
    check("the foreground still has not moved",
          winapi.get_foreground_window() == before_fg)
    where = real_rect(hwnd)
    check("and the window really is where it says it is",
          dot_window.bounds is not None
          and abs(where[0] - dot_window.bounds[0]) <= 2
          and abs(where[1] - dot_window.bounds[1]) <= 2,
          f"asked for {dot_window.bounds}, Windows says {where}")
    check("it is round, not square", where[2] == S and where[3] == S,
          str(where))
    check("sitting inside the field it belongs to",
          dot_window.bounds is not None
          and field[0] <= dot_window.bounds[0] <= field[0] + field[2]
          and field[1] <= dot_window.bounds[1] <= field[1] + field[3],
          str(dot_window.bounds))

    if dot_window.bounds:
        bx, by, bw, bh = dot_window.bounds
        point = wintypes.POINT(int(bx + bw / 2), int(by + bh / 2))
        under = user32.WindowFromPoint(point)
        root_of = winapi.root_window(int(under)) if under else 0
        check("the pointer hits the dot, so it can be clicked",
              root_of == int(hwnd), f"0x{root_of:X} vs 0x{int(hwnd):X}")

    dot_window._clicked()
    check("a click runs the handler", clicks == [1], str(clicks))

    dot_window.show([], field)
    root.update()
    check("a clean field keeps the dot, in green",
          dot_window.visible and dot_window.count == 0)

    check("a field too small for a dot gets none",
          not dot_window.show([issue("spelling")], (0, 0, 8, 8)))
    check("and the dot is put away when that happens",
          dot_window.bounds is None)
    check("no field at all is the same",
          not dot_window.show([issue("spelling")], None))

    print("\n5. the list it opens")
    panel = badgewin.Panel(root, theme)
    if not panel.start():
        skip("the list checks", "no panel window")
    else:
        root.update()
        ran = []
        issues = [issue("spelling"), issue("clarity", "very unique", ("unique",),
                                           "Wordy")]
        actions = [lambda: ran.append("fix-0"), lambda: ran.append("fix-1")]
        dot_window.show(issues, field)
        root.update()
        opened = panel.show(issues, actions, dot_window.bounds)
        root.update()
        time.sleep(0.2)
        root.update()
        check("it opens", opened and panel.open)
        check("one row per suggestion", len(panel.rows) == 2, str(panel.rows))
        check("a row reads as the fix it would make",
              panel.rows[0] == "teh \u2192 the", str(panel.rows[:1]))
        check("the foreground still has not moved",
              winapi.get_foreground_window() == before_fg)
        pwhere = real_rect(panel._hwnd)
        check("and the window really is where it says it is",
              panel.bounds is not None
              and abs(pwhere[0] - panel.bounds[0]) <= 2
              and abs(pwhere[1] - panel.bounds[1]) <= 2,
              f"asked for {panel.bounds}, Windows says {pwhere}")
        check("it is near the dot it came from",
              panel.bounds is not None and dot_window.bounds is not None
              and abs(panel.bounds[0] + panel.bounds[2]
                      - dot_window.bounds[0] - S) <= 2,
              f"{panel.bounds} vs {dot_window.bounds}")

        rows = [w for w in panel._body.winfo_children()
                if isinstance(w, tk.Frame)]
        clickable = [w for w in rows if w.bind("<Button-1>")]
        check("the rows are the clickable part", len(clickable) == 2,
              str(len(clickable)))
        if clickable:
            clickable[0].event_generate("<Button-1>")
            root.update()
            check("clicking one runs its fix", ran == ["fix-0"], str(ran))
            check("and closes the list, because the offsets have moved",
                  not panel.open)

        panel.show(issues, [None, None], dot_window.bounds)
        root.update()
        plain = [w for w in panel._body.winfo_children()
                 if isinstance(w, tk.Frame) and w.bind("<Button-1>")]
        check("a suggestion with no fix is listed but not clickable",
              plain == [], str(plain))

        panel.show([], [], dot_window.bounds)
        root.update()
        check("a clean field says so", panel.rows == [] and panel.open)

        many = [issue("spelling", f"w{n}", (f"x{n}",)) for n in range(12)]
        panel.show(many, [None] * 12, dot_window.bounds)
        root.update()
        check("a long list is capped", len(panel.rows) == badgewin.MAX_ROWS,
              str(len(panel.rows)))

        panel.hide()
        root.update()
        check("hiding closes it and forgets where it was",
              not panel.open and panel.bounds is None)
        check("but the window stays mapped, parked off screen",
              user32.IsWindowVisible(panel._hwnd))
        panel.destroy()
        check("destroying it is clean", panel._window is None)

    dot_window.hide()
    root.update()
    check("hiding the dot forgets the count and the bounds",
          not dot_window.visible and dot_window.bounds is None)
    check("but its window stays mapped too", user32.IsWindowVisible(hwnd))
    dot_window.destroy()
    check("destroying it is clean", dot_window._window is None)

try:
    victim.destroy()
    root.destroy()
except (tk.TclError, NameError):
    pass

print(f"\n{passed} passed, {failed} failed"
      + (f", {skipped} skipped" if skipped else ""))
sys.exit(1 if failed else 0)
