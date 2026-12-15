"""The little window that offers the fix.

It appears under an underlined word when the pointer rests on it, shows what
is wrong and up to three corrections, and puts the chosen one into the
document. Grammarly's card, in other words, and it has to obey the same rule
the overlay does with one exception:

  * it must NOT take focus -- the document has to keep the caret, or typing a
    correction would go to the wrong place, and the person's own typing would
    be interrupted every time a card appeared;
  * but it MUST receive clicks, which is the exception. WS_EX_NOACTIVATE gives
    exactly that pair: a window that is clickable but never activated. The
    overlay's WS_EX_TRANSPARENT is deliberately absent here.

Everything in this file runs on Tk's thread. The watcher thread reads one
thing from it, `bounds`, to know whether the pointer is over the card; that is
a plain tuple, replaced rather than mutated.
"""

from __future__ import annotations

import ctypes
import tkinter as tk
from ctypes import wintypes

import winapi

user32 = ctypes.WinDLL("user32", use_last_error=True)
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
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000

PARKED = (-32000, -32000)

# Clear of the underline, so the card does not cover the word it is about.
GAP = 6
# Three is what the extension offers, and more than three is a menu to read
# rather than a correction to take.
MAX_FIXES = 3


def place(rect, size, work_area):
    """Where to put a card of `size` under `rect`, inside `work_area`.

    Below the word by preference, above it when there is no room below, and
    never off the side of the screen. Pure arithmetic, so it can be tested
    without a monitor.
    """
    mark_left, mark_top, mark_width, mark_height = rect
    card_width, card_height = size
    left_edge, top_edge, right_edge, bottom_edge = work_area

    x = int(mark_left)
    if x + card_width > right_edge:
        x = right_edge - card_width
    x = max(left_edge, x)

    below = int(mark_top + mark_height) + GAP
    if below + card_height <= bottom_edge:
        return x, below
    above = int(mark_top) - GAP - card_height
    if above >= top_edge:
        return x, above
    # Neither fits: keep it on screen and let it overlap the word.
    return x, max(top_edge, bottom_edge - card_height)


class Floating:
    """A window that is clickable but never activated, and never unmapped.

    Everything learned the hard way about putting a window over somebody
    else's application lives here, so that there is one copy of it:

      * mapped once, by Windows (SW_SHOWNOACTIVATE), because Tk's deiconify()
        takes the foreground and does it a moment later, where catching it
        afterwards does not work;
      * hidden by being parked off screen, for the same reason;
      * sized by Tk, but MOVED by Windows -- Tk applies the size of a window
        it believes is withdrawn and files the position away until it maps it,
        which it never will, so a card placed only with geometry() sits in the
        corner of the screen for ever. It did.

    `bounds` is published for the watcher thread to hit-test against. It is a
    plain tuple, replaced rather than edited.
    """

    def __init__(self, root: tk.Misc, theme):
        self._root = root
        self._theme = theme
        self._window = None
        self._hwnd = None
        self._ready = False
        self.bounds: tuple[int, int, int, int] | None = None

    # -- lifetime ----------------------------------------------------------

    def start(self) -> bool:
        if self._ready:
            return True
        try:
            self._build()
        except tk.TclError:
            return False
        return self._ready

    def _build(self) -> None:
        win = tk.Toplevel(self._root)
        win.withdraw()
        win.overrideredirect(True)
        win.attributes("-topmost", True)
        win.configure(bg=self._theme.border)
        self._window = win
        self._fill(win)
        win.update_idletasks()

        hwnd = self._hwnd = user32.GetAncestor(
            wintypes.HWND(int(win.winfo_id())), GA_ROOT)
        style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        # Clickable, but never activated, and never in Alt-Tab. No
        # WS_EX_TRANSPARENT: these windows are the ones the pointer is meant
        # to hit.
        user32.SetWindowLongW(hwnd, GWL_EXSTYLE,
                              style | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
        before = winapi.get_foreground_window()
        user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
        win.update_idletasks()
        self._park()
        after = winapi.get_foreground_window()
        if before and after and after != before:
            winapi.focus_window(before)
        self._ready = True

    def _fill(self, win) -> None:
        """Build the contents. Subclasses override."""

    def _park(self) -> None:
        self._window.geometry("1x1")
        self._move(PARKED[0], PARKED[1])
        self.bounds = None

    def _move(self, x: int, y: int) -> None:
        user32.SetWindowPos(self._hwnd, wintypes.HWND(HWND_TOPMOST), x, y,
                            0, 0, SWP_NOSIZE | SWP_NOACTIVATE)

    def _put(self, x: int, y: int, width: int, height: int) -> None:
        """Size with Tk, move with Windows. See the class docstring."""
        self._window.geometry(f"{width}x{height}")
        self._window.update_idletasks()
        self._move(x, y)
        self.bounds = (x, y, width, height)

    def destroy(self) -> None:
        if self._window is not None:
            try:
                self._window.destroy()
            except tk.TclError:
                pass
        self._window = None
        self._hwnd = None
        self._ready = False
        self.bounds = None

    def hide(self) -> None:
        if self._window is None or not self._ready:
            self.bounds = None
            return
        try:
            self._park()
        except tk.TclError:
            self.destroy()


class Card(Floating):
    """The suggestion card: what is wrong, and up to three corrections."""

    def __init__(self, root: tk.Misc, theme):
        super().__init__(root, theme)
        self._message = None
        self._row = None
        self.issue = None

    def _fill(self, win) -> None:
        t = self._theme
        frame = tk.Frame(win, bg=t.card, padx=10, pady=8)
        frame.pack(fill="both", expand=True, padx=1, pady=1)
        self._message = tk.Label(frame, text="", bg=t.card, fg=t.text,
                                 font=("Segoe UI", 9), anchor="w",
                                 justify="left", wraplength=320)
        self._message.pack(anchor="w")
        self._row = tk.Frame(frame, bg=t.card)
        self._row.pack(anchor="w", pady=(6, 0))

    def destroy(self) -> None:
        super().destroy()
        self._message = self._row = None
        self.issue = None

    @property
    def visible(self) -> bool:
        return self.issue is not None

    # -- showing -----------------------------------------------------------

    def show(self, issue, rect, actions) -> bool:
        """Put the card under `rect`.

        `actions` is a list of (label, is_fix, callback). The callbacks run on
        Tk's thread, which is where the click arrives.
        """
        if not self.start():
            return False
        t = self._theme
        for child in self._row.winfo_children():
            child.destroy()
        self._message.configure(text=issue.get("message") or "Suggestion")
        for label, is_fix, command in actions[:MAX_FIXES + 2]:
            self._button(label, is_fix, command).pack(side="left", padx=(0, 6))
        self._window.update_idletasks()

        width = max(self._window.winfo_reqwidth(), 140)
        height = self._window.winfo_reqheight()
        x, y = place(rect, (width, height),
                     winapi.work_area_at(int(rect[0]), int(rect[1])))
        # Tk applies the SIZE of a window it thinks is withdrawn, and files
        # the POSITION away until it maps it -- which it never will, because
        # this window is mapped by Windows. So Tk sizes it and Windows moves
        # it. Without the second half the card stays in the corner of the
        # screen, visibly and uselessly; test_card.py asserts where Windows
        # actually put it, not where we asked.
        self._window.geometry(f"{width}x{height}")
        self._window.update_idletasks()
        user32.SetWindowPos(self._hwnd, wintypes.HWND(HWND_TOPMOST), x, y,
                            0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
        self.issue = issue
        self.bounds = (x, y, width, height)
        return True

    def _button(self, label, is_fix, command):
        t = self._theme
        return tk.Button(
            self._row, text=label, command=command, relief="flat", bd=0,
            highlightthickness=1, cursor="hand2", padx=10, pady=3,
            font=("Segoe UI", 9, "bold" if is_fix else "normal"),
            bg=t.accent if is_fix else t.chip,
            fg=t.accent_text if is_fix else t.muted,
            activebackground=t.accent if is_fix else t.border,
            activeforeground=t.accent_text if is_fix else t.text,
            highlightbackground=t.border, highlightcolor=t.border)

    def hide(self) -> None:
        self.issue = None
        super().hide()
