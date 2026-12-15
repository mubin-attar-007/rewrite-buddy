"""The circle in the corner of the box you are typing in.

Grammarly puts a small round button at the bottom-right of whatever field has
the caret: green when the writing is clean, and a coloured count when it is
not. Clicking it opens the list of what it found. This is that, for every
Windows application, built on the same window plumbing as the card -- see
`card.Floating`, which holds the hard-won rules about never taking focus.

Two windows live here:

  * `Badge`, the dot itself. It is round because the corners are painted in a
    colour Windows has been told to treat as transparent, which also makes
    them click through to the application underneath, so only the circle
    itself catches the pointer.
  * `Panel`, the list that opens when the dot is clicked: one row per
    suggestion, each row applying its fix.

The arithmetic -- where the dot goes, where the panel goes, what colour the
dot is -- is pure, and tested without a monitor.
"""

from __future__ import annotations

import tkinter as tk

import winapi
from card import Floating

# The dot's diameter. The extension uses 30 CSS pixels; 26 device pixels is
# the same apparent size at the 125% scaling most of these laptops run, and
# small enough to sit inside a one-line field without hiding the text.
SIZE = 26
# Clear of the field's own border.
MARGIN = 6
# Between the dot and the panel it opens.
GAP = 6
# A panel is a glance, not a report. Six rows covers the overwhelming
# majority of fields; beyond that the footer says how many are left.
MAX_ROWS = 6

# The colour Windows paints as nothing. Chosen so it cannot be mistaken for
# black, which the panel's text legitimately uses.
CHROMA = "#010203"

CLEAN = "#30a46c"
# What a tick looks like in a font we can rely on being installed.
TICK = "\u2713"

# Which bucket each issue type belongs in, mirroring extension/content/badge.js.
CATEGORY = {
    "spelling": "correctness",
    "grammar": "correctness",
    "correctness": "correctness",
    "clarity": "clarity",
    "style": "clarity",
    "engagement": "engagement",
    "delivery": "delivery",
}
# Worst first: the dot takes the colour of the most serious thing it found.
ORDER = ("correctness", "clarity", "engagement", "delivery")
COLORS = {
    "correctness": "#e5484d",
    "clarity": "#3b82f6",
    "engagement": "#30a46c",
    "delivery": "#8e4ec6",
}
LABELS = {
    "correctness": "Correctness",
    "clarity": "Clarity",
    "engagement": "Engagement",
    "delivery": "Delivery",
}


def category_of(issue) -> str:
    """The bucket an issue belongs in. Anything unknown counts as a mistake."""
    return CATEGORY.get((issue.get("type") or "").lower(), "correctness")


def summarise(issues):
    """(count, colour, {category: count}) for a list of issues."""
    counts = {}
    for issue in issues:
        key = category_of(issue)
        counts[key] = counts.get(key, 0) + 1
    for key in ORDER:
        if counts.get(key):
            return len(issues), COLORS[key], counts
    return 0, CLEAN, counts


def dot_spot(rect, work_area, size: int = SIZE):
    """Where the dot goes for a field at `rect`, or None for no dot.

    Inside the bottom-right corner of the part of the field that is actually
    on screen, so a field half scrolled out still gets a sensibly placed dot.
    A field too small to hold the dot, or one entirely off screen, gets none:
    a counter floating over unrelated content points at a field the person
    cannot see, which the extension learned the hard way.
    """
    left, top, width, height = (int(v) for v in rect)
    if width <= 0 or height <= 0:
        return None
    work_left, work_top, work_right, work_bottom = work_area

    visible_left = max(left, work_left)
    visible_top = max(top, work_top)
    visible_right = min(left + width, work_right)
    visible_bottom = min(top + height, work_bottom)
    if visible_right - visible_left < size + 2:
        return None
    if visible_bottom - visible_top < size + 2:
        return None

    x = min(visible_right - size - MARGIN, work_right - size)
    y = min(visible_bottom - size - MARGIN, work_bottom - size)
    return max(work_left, x), max(work_top, y)


def panel_spot(dot_rect, size, work_area):
    """Where the panel goes relative to the dot. Pure arithmetic."""
    dot_x, dot_y, dot_width, dot_height = (int(v) for v in dot_rect)
    width, height = size
    work_left, work_top, work_right, work_bottom = work_area

    # Right edges aligned, so the panel grows away from the field's corner.
    x = dot_x + dot_width - width
    x = min(x, work_right - width)
    x = max(work_left, x)

    above = dot_y - GAP - height
    if above >= work_top:
        return x, above
    below = dot_y + dot_height + GAP
    if below + height <= work_bottom:
        return x, below
    return x, max(work_top, work_bottom - height)


class Badge(Floating):
    """The dot. Clickable, never activated, round."""

    def __init__(self, root: tk.Misc, theme, on_click=None):
        super().__init__(root, theme)
        self._on_click = on_click or (lambda: None)
        self._canvas = None
        self._circle = None
        self._label = None
        self.count = None            # None when hidden, else the issue count

    def _fill(self, win) -> None:
        win.configure(bg=CHROMA)
        try:
            win.attributes("-transparentcolor", CHROMA)
        except tk.TclError:
            # No colour-key transparency: a square badge is worse-looking but
            # perfectly usable, so carry on rather than lose the feature.
            pass
        canvas = tk.Canvas(win, width=SIZE, height=SIZE, bg=CHROMA,
                           highlightthickness=0, bd=0, cursor="hand2")
        canvas.pack()
        self._circle = canvas.create_oval(1, 1, SIZE - 2, SIZE - 2,
                                          fill=CLEAN, outline="#ffffff",
                                          width=1)
        self._label = canvas.create_text(SIZE / 2, SIZE / 2 + 1, text=TICK,
                                         fill="#ffffff",
                                         font=("Segoe UI", 9, "bold"))
        canvas.bind("<Button-1>", lambda _event: self._clicked())
        self._canvas = canvas

    def when_clicked(self, handler) -> None:
        """Set what a click does. The loop that owns the panel is built
        after the window is, so the handler arrives later than the badge."""
        self._on_click = handler or (lambda: None)

    def _clicked(self) -> None:
        try:
            self._on_click()
        except Exception:                                   # noqa: BLE001
            # A failing handler must not take the badge down with it.
            pass

    @property
    def visible(self) -> bool:
        return self.count is not None

    def show(self, issues, rect) -> bool:
        """Put the dot in the corner of `rect`. False if it does not fit."""
        if not self.start():
            return False
        if rect is None:
            self.hide()
            return False
        spot = dot_spot(rect, winapi.work_area_at(int(rect[0]), int(rect[1])))
        if spot is None:
            self.hide()
            return False

        count, colour, _ = summarise(issues)
        text = TICK if not count else ("9+" if count > 9 else str(count))
        try:
            self._canvas.itemconfigure(self._circle, fill=colour)
            self._canvas.itemconfigure(self._label, text=text)
            self._put(spot[0], spot[1], SIZE, SIZE)
            self._window.lift()
        except tk.TclError:
            self.destroy()
            return False
        self.count = count
        return True

    def hide(self) -> None:
        self.count = None
        super().hide()

    def destroy(self) -> None:
        super().destroy()
        self._canvas = self._circle = self._label = None
        self.count = None


class Panel(Floating):
    """The list the dot opens: one row per suggestion."""

    def __init__(self, root: tk.Misc, theme, on_close=None):
        super().__init__(root, theme)
        self._on_close = on_close or (lambda: None)
        self._body = None
        self.rows = []               # the labels on screen, for tests
        self.open = False

    def _fill(self, win) -> None:
        self._body = tk.Frame(win, bg=self._theme.card, padx=10, pady=8)
        self._body.pack(fill="both", expand=True, padx=1, pady=1)

    def _clear(self) -> None:
        for child in list(self._body.winfo_children()):
            child.destroy()
        self.rows = []

    def show(self, issues, actions, dot_rect) -> bool:
        """`actions` is one callable (or None) per issue, in the same order."""
        if not self.start() or dot_rect is None:
            return False
        try:
            self._build_rows(issues, actions)
            self._window.update_idletasks()
            width = max(self._window.winfo_reqwidth(), 200)
            height = self._window.winfo_reqheight()
            x, y = panel_spot(dot_rect, (width, height),
                              winapi.work_area_at(int(dot_rect[0]),
                                                  int(dot_rect[1])))
            self._put(x, y, width, height)
            self._window.lift()
        except tk.TclError:
            self.destroy()
            return False
        self.open = True
        return True

    def _build_rows(self, issues, actions) -> None:
        t = self._theme
        self._clear()
        count, _, counts = summarise(issues)

        head = tk.Frame(self._body, bg=t.card)
        head.pack(fill="x")
        title = ("No suggestions" if not count
                 else f"{count} suggestion" + ("" if count == 1 else "s"))
        tk.Label(head, text=title, bg=t.card, fg=t.text,
                 font=("Segoe UI", 9, "bold")).pack(side="left")
        close = tk.Label(head, text="\u2715", bg=t.card, fg=t.muted,
                         font=("Segoe UI", 9), cursor="hand2")
        close.pack(side="right")
        close.bind("<Button-1>", lambda _event: self._closed())

        if count:
            chips = tk.Frame(self._body, bg=t.card)
            chips.pack(fill="x", pady=(4, 0))
            for key in ORDER:
                if not counts.get(key):
                    continue
                tk.Label(chips, text="\u25cf", bg=t.card, fg=COLORS[key],
                         font=("Segoe UI", 8)).pack(side="left")
                tk.Label(chips, text=f"{LABELS[key]} {counts[key]}",
                         bg=t.card, fg=t.muted,
                         font=("Segoe UI", 8)).pack(side="left", padx=(2, 8))

        shown = list(zip(issues, actions))[:MAX_ROWS]
        for issue, action in shown:
            self._row(issue, action)
        if len(issues) > len(shown):
            tk.Label(self._body, text=f"and {len(issues) - len(shown)} more",
                     bg=t.card, fg=t.muted, font=("Segoe UI", 8),
                     anchor="w").pack(fill="x", pady=(4, 0))
        if not count:
            tk.Label(self._body, text="Nothing to fix here.", bg=t.card,
                     fg=t.muted, font=("Segoe UI", 9),
                     anchor="w").pack(fill="x", pady=(4, 0))

    def _row(self, issue, action) -> None:
        t = self._theme
        colour = COLORS[category_of(issue)]
        row = tk.Frame(self._body, bg=t.card, cursor=
                       "hand2" if action else "arrow")
        row.pack(fill="x", pady=(5, 0))
        tk.Label(row, text="\u25cf", bg=t.card, fg=colour,
                 font=("Segoe UI", 8)).pack(side="left", padx=(0, 5))

        original = (issue.get("text") or "").strip()
        fixes = issue.get("replacements") or []
        if action and fixes:
            text = f"{original} \u2192 {fixes[0]}"
        else:
            text = original or (issue.get("message") or "")
        label = tk.Label(row, text=text, bg=t.card,
                         fg=t.text if action else t.muted,
                         font=("Segoe UI", 9), anchor="w", justify="left",
                         wraplength=260, cursor="hand2" if action else "arrow")
        label.pack(side="left", fill="x", expand=True)
        self.rows.append(text)

        if action:
            def run(_event=None, action=action):
                self._closed()
                action()
            for widget in (row, label):
                widget.bind("<Button-1>", run)

    def _closed(self) -> None:
        self.hide()
        try:
            self._on_close()
        except Exception:                                   # noqa: BLE001
            pass

    def hide(self) -> None:
        self.open = False
        super().hide()

    def destroy(self) -> None:
        super().destroy()
        self._body = None
        self.rows = []
        self.open = False
