"""The squiggles: a see-through window that draws on top of other apps.

Rules this window has to obey, in order of how badly breaking them hurts:

  1. Clicks must pass straight through it. If they do not, the window the
     person is actually typing in stops receiving the mouse, which is worse
     than having no underlines at all. WS_EX_TRANSPARENT does this.
  2. It must never take focus. Taking focus from the app being typed in would
     interrupt typing and, in Word, close menus. WS_EX_NOACTIVATE is necessary
     but NOT sufficient: Tk's deiconify() takes the foreground anyway, and it
     does it a moment later, so even checking afterwards and putting the old
     window back does not catch it. So the window is mapped exactly once, by
     Windows rather than by Tk (ShowWindow with SW_SHOWNOACTIVATE), and after
     that it is hidden by being parked off screen rather than unmapped. Tk
     goes on managing its geometry perfectly well afterwards; that was
     measured rather than assumed.
  3. It must not appear in Alt-Tab or the taskbar. WS_EX_TOOLWINDOW.
  4. Everything except the marks must be invisible, which is what
     -transparentcolor gives us: one colour is punched out of the window.

Drawing happens on Tk's thread, so every public method here must be called
from it — the watcher hands work over with root.after().
"""

from __future__ import annotations

import ctypes
import tkinter as tk
from ctypes import wintypes

import winapi

user32 = ctypes.WinDLL("user32", use_last_error=True)

# Without explicit types ctypes assumes c_int and truncates the window handle,
# which here would mean setting the styles on nothing at all.
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.SetWindowLongW.restype = ctypes.c_long
user32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
user32.GetAncestor.restype = wintypes.HWND
user32.GetAncestor.argtypes = [wintypes.HWND, ctypes.c_uint]
user32.ShowWindow.restype = wintypes.BOOL
user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.SetWindowPos.restype = wintypes.BOOL
user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int,
                                ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                ctypes.c_uint]

GA_ROOT = 2
SW_SHOWNOACTIVATE = 4
HWND_TOPMOST = -1
SWP_NOSIZE = 0x0001
SWP_NOACTIVATE = 0x0010
GWL_EXSTYLE = -20
WS_EX_TRANSPARENT = 0x00000020
WS_EX_LAYERED = 0x00080000
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000

# A colour nothing will ever legitimately draw, so punching it out is safe.
CHROMA = "#010203"

# Where the window waits when there is nothing to draw: one pixel, far off the
# left of the virtual screen. Parking beats hiding, because un-hiding a Tk
# window takes the foreground.
PARKED = (-32000, -32000)

# Mirrors extension/content/underline.js, so the two halves of the product
# speak the same colour language: red is wrong, blue is hard to read, green is
# bland, purple is the wrong register.
COLORS = {
    "spelling": "#e5484d",
    "grammar": "#e5484d",
    "correctness": "#e5484d",
    "clarity": "#3b82f6",
    "engagement": "#30a46c",
    "delivery": "#8e4ec6",
    "style": "#3b82f6",
}
DEFAULT_COLOR = COLORS["grammar"]

# The wave: 2px period either side of centre. Smaller looks like a dotted
# line at 100% scaling; larger looks like a decoration rather than an error.
WAVE_STEP = 2
WAVE_HEIGHT = 2
# Drawing thousands of line segments freezes Tk. Nobody can read that many
# underlines at once anyway, so stop early and keep the window responsive.
MAX_MARKS = 120


def _squiggle_points(left: float, right: float, baseline: float) -> list[float]:
    """A zigzag from left to right, alternating side of the baseline."""
    points: list[float] = []
    x = left
    up = True
    while x < right:
        points.extend((x, baseline - WAVE_HEIGHT if up else baseline))
        up = not up
        x += WAVE_STEP
    points.extend((right, baseline - WAVE_HEIGHT if up else baseline))
    return points


def clip(mark: tuple[float, float, float, float],
         box: tuple[float, float, float, float] | None
         ) -> tuple[float, float, float, float] | None:
    """Trim a mark to the control it belongs to; None if nothing is left.

    This is what stops an underline hanging in mid-air over a toolbar after
    the line it belongs to has scrolled out of the text box.
    """
    if box is None:
        return mark
    left, top, width, height = mark
    bl, bt, bw, bh = box
    right, bottom = left + width, top + height
    left, top = max(left, bl), max(top, bt)
    right, bottom = min(right, bl + bw), min(bottom, bt + bh)
    if right - left < 2 or bottom - top < 2:
        return None
    return left, top, right - left, bottom - top


class Overlay:
    """A transparent, click-through window of underlines."""

    def __init__(self, root: tk.Misc):
        self._root = root
        self._window: tk.Toplevel | None = None
        self._canvas: tk.Canvas | None = None
        self._hwnd = None
        self._geometry: tuple[int, int, int, int] | None = None
        self._shown = False
        self._ready = False

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> bool:
        """Create the window, once, at a moment when a focus blip is harmless.

        Call this when live underlining is switched on — not when the first
        underline is needed, because mapping the window briefly takes the
        foreground and whoever is typing would feel it.
        """
        if self._ready:
            return True
        try:
            self._build()
        except tk.TclError:
            return False
        return self._ready

    def _build(self) -> None:
        if self._window is not None:
            return
        win = tk.Toplevel(self._root)
        win.withdraw()
        win.overrideredirect(True)
        win.attributes("-topmost", True)
        win.configure(bg=CHROMA)
        try:
            win.attributes("-transparentcolor", CHROMA)
        except tk.TclError:
            # Only Windows has this. Without it the window would be an opaque
            # grey slab over someone's document, so refuse to show anything.
            win.destroy()
            raise
        canvas = tk.Canvas(win, bg=CHROMA, highlightthickness=0, bd=0)
        canvas.pack(fill="both", expand=True)
        win.update_idletasks()
        self._window, self._canvas = win, canvas
        self._make_click_through(win)

        # Map it now and never unmap it again -- and map it with Windows,
        # not with Tk, so nothing takes the foreground away from whoever is
        # typing. Tk still moves and resizes it afterwards.
        before = winapi.get_foreground_window()
        root_hwnd = user32.GetAncestor(wintypes.HWND(int(win.winfo_id())), GA_ROOT)
        self._hwnd = root_hwnd or wintypes.HWND(int(win.winfo_id()))
        user32.ShowWindow(self._hwnd, SW_SHOWNOACTIVATE)
        win.update_idletasks()
        self._put(PARKED[0], PARKED[1], 1, 1)
        # Belt and braces: if some future Tk maps it differently and the
        # foreground does move, put it back rather than leave it stolen.
        after = winapi.get_foreground_window()
        if before and after and after != before:
            winapi.focus_window(before)
        self._ready = True

    def _put(self, left: int, top: int, width: int, height: int) -> None:
        """Size with Tk, move with Windows.

        Not one geometry() call, because Tk applies the size of a window it
        believes is withdrawn but files the position away until it maps it --
        and this window is mapped by Windows, so Tk never will. The symptom
        is the worst kind: the overlay reports itself drawn, at the right
        size, with the right marks on it, while sitting at -32000,-32000
        where nobody can see it. The card learned this first; this is the
        same lesson, in the window it matters most for.
        """
        self._window.geometry(f"{width}x{height}")
        self._window.update_idletasks()
        user32.SetWindowPos(self._hwnd, wintypes.HWND(HWND_TOPMOST),
                            int(left), int(top), 0, 0,
                            SWP_NOSIZE | SWP_NOACTIVATE)
        self._geometry = (int(left), int(top), int(width), int(height))

    @staticmethod
    def _make_click_through(win: tk.Toplevel) -> None:
        hwnd = int(win.winfo_id())
        # Tk's toplevel is a child of a wrapper window; the extended styles
        # have to go on the top-level one or the clicks still land here.
        root_hwnd = user32.GetAncestor(wintypes.HWND(hwnd), GA_ROOT) or hwnd
        current = user32.GetWindowLongW(root_hwnd, GWL_EXSTYLE)
        user32.SetWindowLongW(
            root_hwnd, GWL_EXSTYLE,
            current | WS_EX_TRANSPARENT | WS_EX_LAYERED
            | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)

    def destroy(self) -> None:
        if self._window is not None:
            try:
                self._window.destroy()
            except tk.TclError:
                pass
        self._window = self._canvas = None
        self._shown = False
        self._ready = False
        self._geometry = None
        self._hwnd = None

    # -- drawing -----------------------------------------------------------

    def hide(self) -> None:
        """Stop drawing. The window stays mapped, empty, one pixel, off screen."""
        if self._window is None or not self._shown:
            return
        try:
            self._canvas.delete("all")
            self._put(PARKED[0], PARKED[1], 1, 1)
        except tk.TclError:
            self.destroy()
        self._shown = False

    def show(self, marks, box=None) -> int:
        """Draw `marks` — (left, top, width, height, type) in screen pixels.

        Returns how many were actually drawn. An empty list hides the window
        rather than showing an empty one, so there is never an invisible
        topmost window sitting over someone's screen for no reason.
        """
        trimmed = []
        for left, top, width, height, kind in marks:
            fitted = clip((left, top, width, height), box)
            if fitted is None:
                continue
            trimmed.append((*fitted, kind))
            if len(trimmed) >= MAX_MARKS:
                break
        if not trimmed:
            self.hide()
            return 0

        if not self.start():
            return 0
        area = self._area(trimmed, box)
        left, top, width, height = area
        if area != self._geometry:
            self._put(left, top, width, height)
        canvas = self._canvas
        canvas.delete("all")
        canvas.configure(width=width, height=height)
        for ml, mt, mw, mh, kind in trimmed:
            baseline = mt - top + mh - 1
            canvas.create_line(
                *_squiggle_points(ml - left, ml - left + mw, baseline),
                fill=COLORS.get(kind, DEFAULT_COLOR), width=1)
        self._shown = True
        # Other topmost windows (a notification, another overlay) can end up
        # above this one; lifting on every draw is cheap and keeps the marks
        # where they can be seen.
        self._window.lift()
        return len(trimmed)

    @staticmethod
    def _area(marks, box) -> tuple[int, int, int, int]:
        """The smallest window that holds every mark.

        Covering only the marks, rather than the whole screen, keeps the
        layered window small, which is what keeps redrawing cheap.
        """
        left = min(m[0] for m in marks)
        top = min(m[1] for m in marks)
        right = max(m[0] + m[2] for m in marks)
        bottom = max(m[1] + m[3] for m in marks)
        if box is not None:
            left, top = max(left, box[0]), max(top, box[1])
            right = min(right, box[0] + box[2])
            bottom = min(bottom, box[1] + box[3])
        return (int(left), int(top),
                max(1, int(right - left) + 1), max(1, int(bottom - top) + 1))
