"""The overlay window: where the squiggles go, and what they must never do.

Two of these tests are the whole point of the file. The window must stay
click-through, or the application underneath stops receiving the mouse; and it
must never take the foreground, or it interrupts the typing it is supposed to
be helping with. Both are checked against the real window styles Windows
reports, not against what this code believes it asked for.
"""

import ctypes
import re
import sys
import tkinter as tk
from ctypes import wintypes
from pathlib import Path

import overlay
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


print("\n1. marks are trimmed to the control they belong to")
box = (100.0, 100.0, 200.0, 100.0)
check("one that fits is untouched",
      overlay.clip((110.0, 110.0, 40.0, 10.0), box) == (110.0, 110.0, 40.0, 10.0))
check("one that hangs off the right is cut",
      overlay.clip((280.0, 110.0, 40.0, 10.0), box) == (280.0, 110.0, 20.0, 10.0))
check("one that scrolled above the box is dropped",
      overlay.clip((110.0, 50.0, 40.0, 10.0), box) is None)
check("one scrolled below is dropped",
      overlay.clip((110.0, 250.0, 40.0, 10.0), box) is None)
check("a sliver left over is not worth drawing",
      overlay.clip((299.0, 110.0, 40.0, 10.0), box) is None)
check("no box means no clipping",
      overlay.clip((1.0, 2.0, 3.0, 4.0), None) == (1.0, 2.0, 3.0, 4.0))

print("\n2. the squiggle")
points = overlay._squiggle_points(0.0, 10.0, 20.0)
xs, ys = points[0::2], points[1::2]
check("it starts at the left", xs[0] == 0.0)
check("it ends at the right", xs[-1] == 10.0)
check("it never goes backwards", all(b >= a for a, b in zip(xs, xs[1:])))
check("it alternates above and below", len(set(ys)) == 2, str(set(ys)))
check("it stays within its own two pixels",
      max(ys) - min(ys) == overlay.WAVE_HEIGHT, str(sorted(set(ys))))
check("a one-pixel span still draws something",
      len(overlay._squiggle_points(5.0, 6.0, 9.0)) >= 4)

print("\n3. the window is only as big as the marks")
marks = [(100.0, 50.0, 30.0, 18.0, "spelling"), (200.0, 90.0, 40.0, 18.0, "clarity")]
left, top, width, height = overlay.Overlay._area(marks, None)
check("it starts at the leftmost, topmost mark", (left, top) == (100, 50))
check("and covers the furthest one", left + width >= 240 and top + height >= 108,
      f"{width}x{height}")
clipped = overlay.Overlay._area(marks, (0.0, 0.0, 150.0, 200.0))
check("the control's bounds cut it down", clipped[2] <= 51, str(clipped))

print("\n4. the colours are the extension's colours")
src = (Path(__file__).resolve().parent.parent / "extension" / "content"
       / "underline.js").read_text(encoding="utf-8")
block = src[src.index("const COLORS = {"):]
block = block[:block.index("}")]
from_js = dict(re.findall(r"(\w+):\s*'(#[0-9a-fA-F]{6})'", block))
check("the extension still declares colours", len(from_js) >= 6, str(from_js))
for kind, colour in from_js.items():
    check(f"{kind} matches the browser ({colour})",
          overlay.COLORS.get(kind) == colour, str(overlay.COLORS.get(kind)))
check("and nothing extra was invented here",
      set(overlay.COLORS) == set(from_js),
      str(set(overlay.COLORS) ^ set(from_js)))

# ------------------------------------------------------------- real window --

GWL_EXSTYLE = -20
user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.GetAncestor.restype = wintypes.HWND
user32.GetAncestor.argtypes = [wintypes.HWND, ctypes.c_uint]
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

print("\n5. the real window")
root = tk.Tk()
root.withdraw()
# A stand-in for the window someone is typing in. Tk takes the foreground
# when a root is created, and does it a beat later, so this is given time to
# settle BEFORE the overlay is built -- otherwise the test would blame the
# overlay for the root's own theft.
import random
import string
import time
victim = tk.Toplevel(root)
victim.title("RewriteBuddy OverlayTest "
             + "".join(random.choices(string.ascii_uppercase, k=8)))
victim.geometry("360x160+150+150")
root.update()
time.sleep(0.4)
root.update()
winapi.focus_window(user32.GetAncestor(wintypes.HWND(victim.winfo_id()), 2))
time.sleep(0.4)
root.update()

layer = overlay.Overlay(root)
before_fg = winapi.get_foreground_window()
started = layer.start()
root.update()
time.sleep(0.4)
root.update()
check("it can be created", started)

if not started:
    skip("the window's behaviour", "it was not created")
else:
    hwnd = user32.GetAncestor(wintypes.HWND(layer._window.winfo_id()), 2)
    style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    check("clicks pass through it", bool(style & overlay.WS_EX_TRANSPARENT))
    check("it cannot be activated", bool(style & overlay.WS_EX_NOACTIVATE))
    check("it is not in Alt-Tab", bool(style & overlay.WS_EX_TOOLWINDOW))
    check("it is layered, so one colour can be punched out",
          bool(style & overlay.WS_EX_LAYERED))
    after_fg = winapi.get_foreground_window()
    check("creating it did not change which window is in front",
          after_fg == before_fg,
          f"{winapi.window_title(before_fg)!r} -> {winapi.window_title(after_fg)!r}")

    drawn = layer.show([(300.0, 300.0, 40.0, 18.0, "spelling")], None)
    root.update()
    time.sleep(0.3)
    root.update()
    check("a mark is drawn", drawn == 1, str(drawn))
    # Not "did we ask for the right geometry" but "did the window go there".
    # A window that reports one position and occupies another draws every
    # underline in the wrong place while every other check still passes.
    where = real_rect(hwnd)
    check("the window really is where the mark is",
          abs(where[0] - 300) <= 2 and abs(where[1] - 300) <= 2,
          f"asked for 300,300; Windows says {where}")
    check("and the foreground still has not moved",
          winapi.get_foreground_window() == before_fg)
    style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    check("drawing did not undo the click-through",
          bool(style & overlay.WS_EX_TRANSPARENT))

    many = [(float(i * 5), 400.0, 4.0, 18.0, "spelling") for i in range(500)]
    check(f"no more than {overlay.MAX_MARKS} marks are ever drawn",
          layer.show(many, None) == overlay.MAX_MARKS, str(layer.show(many, None)))
    root.update()

    check("an empty list hides it instead of showing an empty window",
          layer.show([], None) == 0)
    root.update()
    check("hiding parks it off screen rather than unmapping it",
          user32.IsWindowVisible(hwnd) and layer._geometry[0] == overlay.PARKED[0],
          str(layer._geometry))
    parked = real_rect(hwnd)
    check("and Windows really did park it, not just Tk",
          parked[0] <= -30000, str(parked))

    # The bug this pair of checks exists for: after a hide, Tk applied the
    # SIZE of the next show but kept the parked POSITION, so the overlay
    # reported itself drawn, at the right size, with the right marks on it,
    # from -32000,-32000. Every check above still passed.
    drawn = layer.show([(640.0, 420.0, 40.0, 18.0, "spelling")], None)
    root.update()
    time.sleep(0.3)
    root.update()
    back = real_rect(hwnd)
    check("drawing again after a hide comes back from the parking space",
          drawn == 1 and abs(back[0] - 640) <= 2 and abs(back[1] - 420) <= 2,
          f"asked for 640,420; Windows says {back}")
    check("and it is the size of the mark, not one pixel",
          back[2] >= 40 and back[3] >= 18, str(back))

    marks_outside = [(10.0, 10.0, 20.0, 10.0, "spelling")]
    check("a mark entirely outside its control draws nothing",
          layer.show(marks_outside, (500.0, 500.0, 100.0, 100.0)) == 0)

    layer.destroy()
    check("destroying it is clean", layer._window is None)

try:
    victim.destroy()
    root.destroy()
except (tk.TclError, NameError):
    pass

print(f"\n{passed} passed, {failed} failed" + (f", {skipped} skipped" if skipped else ""))
sys.exit(1 if failed else 0)
