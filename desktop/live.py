"""Live underlining: the loop that joins the three halves together.

Reads what is being typed (uia.py), checks it (jsengine.py), and draws under
the mistakes (overlay.py). Nothing here talks to the network, and nothing here
is ever sent anywhere: the text of other people's documents is read, checked
in this process, and forgotten.

The loop is deliberately boring, because it runs four times a second against
whatever application happens to have focus:

  * every tick costs one accessibility call, and only a change costs more;
  * a check happens once typing has stopped, not on every keystroke;
  * underlines already on screen are kept while someone types past them, and
    dropped the moment an edit lands in front of them, because an underline
    that has shifted sideways is worse than no underline at all;
  * one cheap probe per tick notices scrolling and window moves.

`Watcher.tick()` is a single step with no threads and no timers in it, so the
whole of this behaviour can be tested with fakes. `LiveChecker` is the thin
wrapper that runs it on a thread and hands drawing back to Tk.
"""

from __future__ import annotations

import queue
import re
import threading
import time

from jsengine import common_prefix16, len16, slice16

# How often the foreground is looked at. Four times a second is fast enough
# that underlines feel attached to the text, and slow enough to be invisible
# in Task Manager.
# Every window the watcher can order redrawn. _drain walks this, so a window
# missing from it would have its orders thrown away without a word.
SLOTS = ("overlay", "badge", "card")

POLL_SECONDS = 0.25
# How long typing has to stop before checking. The same number the extension
# uses, so the two halves feel identical.
IDLE_SECONDS = 0.55
# More underlines than this on one screen is noise, and every one of them
# costs an accessibility round trip to place.
MAX_ISSUES = 60
# How often Tk looks for a drawing order. Faster than the eye, slower than
# anything that would show up as work being done.
DRAW_EVERY_MS = 40
# How long the pointer may be off both the word and the card before the card
# closes. Long enough to cross the gap between them without it vanishing.
CARD_GRACE = 0.6
# The word's rectangle, grown slightly, is the thing you hover over. A few
# pixels of slack is the difference between "hover a word" and "hit a line
# two pixels tall".
HOVER_SLACK = 2
# A card opened with a key stays open until the pointer really moves. Mice
# drift a pixel or two on their own, and an optical mouse on a soft surface
# reports movement from a desk being leaned on.
PIN_SLACK = 6
# How long a "next suggestion" key waits for underlines that are still being
# worked out. Long enough to cover a re-check after a correction (about a
# second), short enough that it cannot be mistaken for a later key press.
CYCLE_PATIENCE = 3.0


def key_of(issue: dict) -> str:
    """The identity the extension gives an issue, so that "ignore" means the
    same thing in both halves of the product."""
    return (f"{issue.get('rule') or issue.get('type')}:"
            f"{(issue.get('text') or '').strip().lower()}")


def _signature(issues) -> tuple:
    """What is drawn, reduced to what a redraw would change."""
    return tuple((i["start"], i["end"], i.get("rule") or i.get("type"))
                 for i in issues)


class _NoModel:
    """Stands in when there is no model: the app behaves exactly as before."""

    def want(self, text, settled):
        return None

    def issues_for(self, text):
        return None

    def forget(self):
        return None


def inside(point, rect, slack: int = 0) -> bool:
    """Is the pointer on this rectangle?"""
    if rect is None:
        return False
    x, y = point
    left, top, width, height = rect
    return (left - slack <= x <= left + width + slack
            and top - slack <= y <= top + height + slack)


class Watcher:
    """One step of the live loop, with every dependency injected."""

    def __init__(self, reader, engine, show, hide, *, foreground=None,
                 root_of=None, pid_of=None, our_pids=(), options=None,
                 skip_windows=(), cursor=None, open_card=None,
                 close_card=None, card_bounds=None, typist=None,
                 badge=None, close_panel=None, ai=None):
        self._reader = reader
        self._engine = engine
        self._show = show
        self._hide = hide
        self._foreground = foreground or (lambda: 0)
        self._root_of = root_of or (lambda h: h)
        self._pid_of = pid_of or (lambda h: 0)
        self._our_pids = set(our_pids)
        self._skip = tuple(s.lower() for s in skip_windows)
        self._cursor = cursor or (lambda: (-1, -1))
        self._open_card = open_card or (lambda issue, rect: None)
        self._close_card = close_card or (lambda: None)
        self._card_bounds = card_bounds or (lambda: None)
        self._type = typist or (lambda text: False)
        self._ai = ai or _NoModel()
        self._badge = badge or (lambda issues, rect: None)
        self._close_panel = close_panel or (lambda: None)
        self.options = dict(options or {})

        self.text = ""           # what the control held at the last tick
        self.checked = None      # what we last ran the checker over
        self.issues = []         # what is on screen: local plus the model's
        self.local = []          # what the offline checker found
        self.signature = None    # so a redraw happens only when it must
        self.marks = []
        self.anchor = None       # rectangles of the first mark, to spot scrolling
        self.changed_at = 0.0
        self.drawn = False
        self.last_reason = ""
        self.placed = []         # (rect, issue) for everything on screen
        self.hovered = None      # the issue the card is open for
        self.pinned_at = None    # where the pointer was when a key opened it
        self.cycle_wanted = None  # (step, when) a key asked for before a draw
        self.left_at = 0.0       # when the pointer last left card and word
        self.ignored = set()     # key_of(...) the user has dismissed
        self.applied = 0         # corrections actually typed, for tests
        self.badge_at = None     # the field the badge was last put on

    # -- the step ----------------------------------------------------------

    def tick(self, now: float | None = None) -> str:
        """Do one round. Returns a short word saying what happened, for tests."""
        now = time.monotonic() if now is None else now
        try:
            self.last_reason = self._tick(now)
            self._hover(now)
        except Exception as exc:                    # noqa: BLE001
            # The other application can disappear mid-call. That is not an
            # error worth stopping for; it is Tuesday.
            self._forget()
            self.last_reason = f"error:{type(exc).__name__}"
        return self.last_reason

    def _tick(self, now: float) -> str:
        if not self._engine.ready:
            self._forget()
            return "no-engine"

        doc = self._reader.focused()
        if doc is None:
            self._forget()
            return "no-document"

        window = self._root_of(doc.hwnd) if doc.hwnd else 0
        if window and self._pid_of(window) in self._our_pids:
            # Our own rewrite window. Underlining it would be absurd.
            self._forget()
            return "ours"
        if window and self._foreground() not in (0, window):
            self._forget()
            return "not-foreground"
        if self._skip and any(s in (doc.class_name or "").lower() for s in self._skip):
            self._forget()
            return "skipped"

        text = doc.text()
        if text != self.text:
            kept = self._keep_marks(self.text, text)
            self.text = text
            self.changed_at = now
            if not kept:
                return "typing"

        settled = now - self.changed_at
        if self.checked != text and settled >= IDLE_SECONDS:
            self.local = self._engine.check(text, self.options)[:MAX_ISSUES]
            self.checked = text

        if self.checked == text:
            # The model is asked only once the typing has actually stopped,
            # and answers on its own thread; until it does, what is drawn is
            # exactly what the offline checker found.
            self._ai.want(text, settled)
            merged = self._merged(text)
            if _signature(merged) != self.signature:
                self.issues = merged
                return self._draw(doc)

        if self.drawn and self._moved(doc):
            return self._draw(doc)

        return "idle"

    # -- drawing -----------------------------------------------------------

    def _draw(self, doc) -> str:
        marks = []
        placed = []
        for issue in self.issues:
            start, end = issue["start"], issue["end"]
            if end > len16(self.text):
                continue
            for rect in doc.rects(start, end, slice16(self.text, start, end)):
                marks.append((*rect, issue.get("type", "grammar")))
                # Kept beside its rectangle, so a pointer landing on the
                # underline can be turned back into the issue it belongs to.
                placed.append((rect, issue))
        self.marks = marks
        self.placed = placed
        # The dot goes on the field itself, not on a word, so it appears even
        # when nothing is wrong -- a green tick is the answer to "did it look
        # at this box?", and the only way to tell a clean document from a
        # checker that has quietly stopped.
        box = doc.bounds()
        self.badge_at = box
        self._badge(list(self.issues), box)
        if self.hovered is not None and not any(i is self.hovered
                                                for _, i in placed):
            # The card is open on something this check no longer finds.
            self._drop_card()
        if not marks:
            self._hide()
            self.drawn = False
            self.anchor = None
            self.signature = _signature(self.issues)
            self._pending_cycle()
            return "nothing-to-draw"
        self._show(marks, box)
        self.drawn = True
        self.signature = _signature(self.issues)
        self.anchor = self._probe(doc)
        self._pending_cycle()
        return "drawn"

    def _pending_cycle(self) -> None:
        """Carry out a key press that arrived before there was anything open.

        Called at the end of a draw, which is the moment the list it walks
        exists again.
        """
        if self.cycle_wanted is None:
            return
        step, asked = self.cycle_wanted
        self.cycle_wanted = None
        # Only while it is still plausibly the same gesture: a request kept
        # from a minute ago would open a card out of nowhere. And only when
        # there is something to open -- with an empty list cycle() would
        # simply ask again, for ever.
        if self.placed and time.monotonic() - asked <= CYCLE_PATIENCE:
            self.cycle(step)

    def _merged(self, text: str) -> list:
        """The offline checker's issues, plus whatever the model adds.

        Local first: it is instant, needs no network, and offers three
        spellings where the model offers one. The model fills the gaps it
        cannot reach -- the commas, the verb tenses, the articles -- and any
        issue of its that lands on a span the local checker has already
        claimed is dropped, so one mistake is never underlined twice.

        Dismissals are applied at the end, after the two sets have been
        merged, and that order matters. Taking them out first left the span
        of a dismissed word free, so the model's own suggestion for the very
        same word -- which the merge would otherwise have dropped as a
        duplicate -- moved in and underlined it again. "Ignore" has to
        dismiss the mistake, not one engine's opinion of it.
        """
        out = list(self.local)
        for issue in self._ai.issues_for(text) or []:
            clash = [seen for seen in out
                     if issue["start"] < seen["end"]
                     and seen["start"] < issue["end"]]
            if not clash:
                out.append(issue)
                continue
            # The model is correcting a longer stretch than the local rule
            # spotted -- "i has went" where the rule only saw "i". That is the
            # whole reason the model is here, so it takes the span.
            wider = (all(issue["start"] <= seen["start"]
                         and seen["end"] <= issue["end"] for seen in clash)
                     and issue["end"] - issue["start"]
                     > max(seen["end"] - seen["start"] for seen in clash))
            if wider:
                for seen in clash:
                    out.remove(seen)
                out.append(issue)
        out.sort(key=lambda i: i["start"])
        return [i for i in out if key_of(i) not in self.ignored][:MAX_ISSUES]

    def _probe(self, doc):
        """Where the first underlined word is, so a move can be noticed."""
        for issue in self.issues:
            start, end = issue["start"], issue["end"]
            if end <= len16(self.text):
                return (start, end, tuple(
                    doc.rects(start, end, slice16(self.text, start, end))))
        return None

    def _moved(self, doc) -> bool:
        if self.anchor is None:
            return False
        start, end, before = self.anchor
        if end > len16(self.text):
            return False
        now_rects = tuple(doc.rects(start, end, slice16(self.text, start, end)))
        return now_rects != before

    # -- the card ----------------------------------------------------------

    def _hover(self, now: float) -> None:
        """Open, keep or close the suggestion card.

        The card stays while the pointer is on the word OR on the card, and
        for a moment afterwards, because getting from one to the other means
        crossing a gap where it is on neither.
        """
        if not self.drawn or not self.placed:
            self._drop_card()
            return
        point = self._cursor()
        if point[0] < 0:
            return

        # A card opened from the keyboard is not under the pointer, so the
        # rules below would close it again within the grace period. It stays
        # until the pointer actually moves, which is the moment the user has
        # gone back to the mouse and means something else by hovering.
        if self.pinned_at is not None:
            if abs(point[0] - self.pinned_at[0]) + abs(point[1] - self.pinned_at[1]) <= PIN_SLACK:
                return
            self.pinned_at = None

        under = None
        for rect, issue in self.placed:
            if inside(point, rect, HOVER_SLACK):
                under = (rect, issue)
                break

        if under is None and self.hovered is not None:
            if inside(point, self._card_bounds(), HOVER_SLACK):
                self.left_at = 0.0
                return
            if not self.left_at:
                self.left_at = now
            elif now - self.left_at >= CARD_GRACE:
                self._drop_card()
            return

        if under is None:
            return

        self.left_at = 0.0
        rect, issue = under
        if issue is self.hovered:
            return
        self.hovered = issue
        self._open_card(issue, rect)

    def _drop_card(self) -> None:
        if self.hovered is not None:
            self.hovered = None
            self.pinned_at = None
            self.left_at = 0.0
            self._close_card()

    # -- the keyboard route -------------------------------------------------

    def cycle(self, step: int) -> bool:
        """Open the card on the next (or previous) suggestion.

        The pointer route is the fast one, but it is the only one there was:
        a keyboard user could see the underlines and reach none of them. This
        walks the same list the pointer picks from, in the order the words
        appear, and pins the card open so that sitting still does not close
        it. Wrapping round is deliberate -- the alternative is a key that
        silently does nothing at one end of the document.
        """
        order = []
        for rect, issue in self.placed:
            if not any(issue is seen for _, seen in order):
                order.append((rect, issue))
        if not order:
            # Nothing is on screen yet. That is almost always the second
            # after a correction was applied: the offsets everything was
            # drawn at have just moved, and the next check is a fraction of
            # a second away. Doing nothing here is what a keyboard user
            # reads as a key that works every other time, so the request is
            # kept and carried out by the next draw instead.
            self.cycle_wanted = (step, time.monotonic())
            return False

        here = None
        if self.hovered is not None:
            for i, (_, issue) in enumerate(order):
                if issue is self.hovered:
                    here = i
                    break
        if here is None:
            index = 0 if step >= 0 else len(order) - 1
        else:
            index = (here + step) % len(order)

        rect, issue = order[index]
        self.hovered = issue
        self.left_at = 0.0
        self.pinned_at = self._cursor()
        self._open_card(issue, rect)
        return True

    def apply_shown(self) -> bool:
        """Take the first correction on the card that is open."""
        issue = self.hovered
        if issue is None:
            return False
        replacements = issue.get("replacements") or []
        if not replacements:
            return False
        return self.apply(issue, replacements[0])

    def ignore_shown(self) -> bool:
        """Dismiss the suggestion the card is open on."""
        issue = self.hovered
        if issue is None:
            return False
        self.ignore(issue)
        return True

    # -- changing the document ----------------------------------------------

    def apply(self, issue: dict, replacement: str) -> bool:
        """Put `replacement` where `issue` is. Runs on the watcher's thread.

        Four things are checked before a single keystroke is sent, because
        synthetic typing goes wherever Windows decides focus is, and a
        correction typed into the wrong window is the worst thing this
        program could do:

          1. the issue is one we actually have on screen;
          2. the control that has focus is still the one we checked;
          3. that window is still the foreground window;
          4. the characters about to be replaced still read back as the ones
             that were checked -- that is `select()`'s own guarantee.
        """
        start, end = issue.get("start"), issue.get("end")
        if not isinstance(start, int) or not isinstance(end, int) or end <= start:
            return False
        # Identity, not equality: two issues with the same words at the same
        # offsets are equal dicts, and accepting one of those would mean
        # accepting a correction from a card that belongs to an older check.
        if not any(i is issue for i in self.issues):
            return False
        expect = slice16(self.text, start, end)
        if not expect:
            return False

        doc = self._reader.focused()
        if doc is None:
            return False
        window = self._root_of(doc.hwnd) if doc.hwnd else 0
        if window and self._foreground() not in (0, window):
            return False
        if doc.text() != self.text:
            return False
        if not doc.selectable():
            return False
        if not doc.select(start, end, expect):
            return False
        if not self._type(replacement):
            return False

        self.applied += 1
        self._drop_card()
        # The document just changed under us. Forget what was drawn rather
        # than leave underlines sitting at offsets that have moved.
        self.checked = None
        self.text = ""
        self.marks = []
        self.placed = []
        self.issues = [i for i in self.issues if i is not issue]
        self._hide()
        self.drawn = False
        self.anchor = None
        return True

    def ignore(self, issue: dict) -> None:
        """Stop showing this issue, here and everywhere, until it is cleared."""
        self.ignored.add(key_of(issue))
        self.issues = [i for i in self.issues if key_of(i) not in self.ignored]
        self._drop_card()
        self.checked = None

    # -- keeping what is still true ----------------------------------------

    def _keep_marks(self, before: str, after: str) -> bool:
        """Drop the underlines an edit has invalidated; keep the rest.

        Typing at the end of a paragraph leaves everything before the caret
        exactly where it was, so those underlines stay put instead of blinking
        off and on again half a second later.
        """
        if not self.drawn or not self.issues:
            return False
        shared = common_prefix16(before, after)
        survivors = [i for i in self.issues if i["end"] <= shared]
        if len(survivors) == len(self.issues):
            return True
        self.issues = survivors
        if not survivors:
            self._hide()
            self.drawn = False
            self.anchor = None
            return False
        # The surviving marks are the ones that were drawn before the edit;
        # their rectangles have not moved, so there is nothing to redraw.
        self.marks = self.marks[:len(survivors)]
        return True

    def _forget(self) -> None:
        if self.drawn:
            self._hide()
        self.drawn = False
        self.text = ""
        self.checked = None
        self.issues = []
        self.local = []
        self.signature = None
        self._ai.forget()
        self.marks = []
        self.placed = []
        self.anchor = None
        self.cycle_wanted = None
        self._drop_card()
        if self.badge_at is not None:
            self.badge_at = None
            self._badge([], None)
            self._close_panel()


class LiveChecker:
    """Runs a Watcher on its own thread and draws on Tk's."""

    def __init__(self, root, engine, overlay, *, reader_factory=None,
                 winapi_module=None, our_pids=(), options=None,
                 poll=POLL_SECONDS, on_problem=None, card=None,
                 on_ignore=None, on_learn=None, ignored=(), badge=None,
                 panel=None, ai=None):
        self._root = root
        self._engine = engine
        self._overlay = overlay
        self._reader_factory = reader_factory
        self._winapi = winapi_module
        self._our_pids = our_pids
        self._options = dict(options or {})
        self._poll = poll
        self._on_problem = on_problem or (lambda msg: None)
        self._card = card
        self._badge = badge
        self._panel = panel
        self._ai = ai
        self._on_ignore = on_ignore or (lambda issue: None)
        self._on_learn = on_learn or (lambda word: None)
        self._ignored = set(ignored or ())
        # What the dot is currently counting, for the panel to list. Written
        # on Tk's thread by _show_badge and read there by _toggle_panel, so
        # it needs no lock.
        self._issues = []
        self._thread = None
        self._stop = threading.Event()
        self._watcher = None
        self.post_failures = 0
        # Drawing orders from the watcher thread to Tk's. A queue rather than
        # root.after(): calling into Tcl from another thread only works while
        # mainloop() happens to be running, and raises "main thread is not in
        # main loop" when it is not -- which is silent, and looks exactly like
        # a checker that finds nothing.
        self._orders = queue.SimpleQueue()
        self._drain_id = None
        # Work for the watcher's thread, put there by a click on the card.
        self._jobs = queue.SimpleQueue()

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def forget_ignored(self) -> None:
        """Show everything again -- the user cleared their dismissals."""
        self._ignored = set()
        if self._watcher is not None:
            self._watcher.ignored = set()
            self._watcher.checked = None

    def set_options(self, options: dict) -> None:
        self._options = dict(options or {})
        if self._watcher is not None:
            self._watcher.options = dict(self._options)
            # Force a fresh check: the rules just changed.
            self._watcher.checked = None

    def start(self) -> bool:
        """Begin watching. Must be called from Tk's thread."""
        if self.running:
            return True
        if not self._overlay.start():
            self._on_problem("the overlay window could not be created")
            return False
        if self._card is not None and not self._card.start():
            # Underlining without a card is still worth having, so this is a
            # degraded start rather than a refusal.
            self._on_problem("the suggestion card could not be created")
            self._card = None
        if self._badge is not None and not self._badge.start():
            self._on_problem("the status badge could not be created")
            self._badge = None
        if self._badge is not None:
            self._badge.when_clicked(self._toggle_panel)
        if self._panel is not None and not self._panel.start():
            self._on_problem("the suggestion list could not be created")
            self._panel = None
        if self._ai is not None:
            self._ai.start()
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="live", daemon=True)
        self._thread.start()
        self._schedule()
        return True

    def stop(self) -> None:
        self._stop.set()
        if self._ai is not None:
            self._ai.stop()
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join(timeout=2.0)
        if self._drain_id is not None:
            try:
                self._root.after_cancel(self._drain_id)
            except Exception:                       # noqa: BLE001
                pass
            self._drain_id = None
        for window in (self._overlay, self._card, self._panel, self._badge):
            if window is None:
                continue
            try:
                window.hide()
            except Exception as exc:                # noqa: BLE001
                self._on_problem(f"a window would not hide ({exc})")

    def _post(self, slot: str, fn, *args) -> None:
        """Queue a drawing order. Safe from any thread.

        `slot` names one of the windows in SLOTS: each order is the whole
        state of that window, so only the newest of each needs carrying out,
        but one must never cancel the other. An unknown slot is a programming
        mistake and says so here, because the alternative is an order that is
        queued, dequeued and quietly dropped -- which is indistinguishable
        from a feature that does not work.
        """
        if slot not in SLOTS:
            raise ValueError(f"unknown drawing slot {slot!r}")
        self._orders.put((slot, fn, args))

    def _drain(self) -> None:
        """Carry out the latest order for each window. Tk's thread only."""
        latest: dict[str, tuple] = {}
        try:
            while True:
                slot, fn, args = self._orders.get_nowait()
                latest[slot] = (fn, args)
        except queue.Empty:
            pass
        for slot in SLOTS:
            if slot not in latest:
                continue
            fn, args = latest[slot]
            try:
                fn(*args)
            except Exception as exc:                # noqa: BLE001
                self.post_failures += 1
                if self.post_failures == 1:
                    self._on_problem(f"the {slot} could not be drawn ({exc})")
        if self.running:
            self._schedule()

    def _schedule(self) -> None:
        try:
            self._drain_id = self._root.after(DRAW_EVERY_MS, self._drain)
        except Exception:                           # noqa: BLE001
            self._drain_id = None                   # Tk has gone

    def _run(self) -> None:
        if self._reader_factory is None:
            import uia
            factory = uia.Reader
        else:
            factory = self._reader_factory
        try:
            reader = factory()
        except Exception as exc:                    # noqa: BLE001
            self._on_problem(f"the accessibility layer would not start ({exc})")
            return
        w = self._winapi
        self._watcher = Watcher(
            reader, self._engine,
            show=lambda marks, box: self._post("overlay", self._overlay.show,
                                               marks, box),
            hide=lambda: self._post("overlay", self._overlay.hide),
            foreground=(w.get_foreground_window if w else None),
            root_of=(w.root_window if w else None),
            pid_of=(w.window_pid if w else None),
            cursor=(w.cursor_position if w else None),
            typist=(w.type_text if w else None),
            open_card=self._open_card,
            close_card=lambda: self._post("card", self._hide_card),
            card_bounds=(lambda: self._card.bounds) if self._card else None,
            ai=self._ai,
            badge=self._on_badge,
            close_panel=lambda: self._post("badge", self._close_panel),
            our_pids=self._our_pids,
            options=self._options)
        self._watcher.ignored = set(self._ignored)
        try:
            while not self._stop.is_set():
                self._work(self._poll)
                self._watcher.tick()
        finally:
            try:
                reader.close()
            except Exception:                       # noqa: BLE001
                pass

    def _work(self, seconds: float) -> None:
        """Wait out the poll interval, doing any clicked-on work at once.

        Waiting on the job queue rather than on a timer is what makes a click
        feel immediate: a correction is applied the moment it is asked for,
        not up to a quarter of a second later.
        """
        deadline = time.monotonic() + seconds
        while not self._stop.is_set():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            try:
                job = self._jobs.get(timeout=remaining)
            except queue.Empty:
                return
            try:
                self._do(job)
            except Exception as exc:                # noqa: BLE001
                self._on_problem(f"the correction could not be applied ({exc})")

    def _do(self, job) -> None:
        what, issue, extra = job
        watcher = self._watcher
        if watcher is None:
            return
        if what == "apply":
            if not watcher.apply(issue, extra):
                self._on_problem("that correction no longer fits the text")
        elif what == "ignore":
            watcher.ignore(issue)
        elif what == "learn":
            watcher.ignore(issue)
        elif what == "cycle":
            # _ask has already told the card and the panel to close; the new
            # card is drawn after, so the two orders land in that order.
            watcher.cycle(extra)
        elif what == "apply-shown":
            if watcher.hovered is not None and not watcher.apply_shown():
                self._on_problem("that suggestion has no correction to apply")
        elif what == "ignore-shown":
            watcher.ignore_shown()

    # -- the keyboard route -------------------------------------------------

    def cycle(self, step: int = 1) -> None:
        """Move to the next suggestion and open its card. Safe from any thread.

        Called from the hotkey thread, which must not touch Windows or Tk, so
        it goes on the same queue a click uses and is picked up by the watcher
        within one poll -- immediately in practice, because the queue is what
        the poll waits on.
        """
        self._ask("cycle", None, step)

    def apply_shown(self) -> None:
        """Take the correction on the card that is open."""
        self._ask("apply-shown", None)

    def ignore_shown(self) -> None:
        """Dismiss the suggestion the card is open on."""
        self._ask("ignore-shown", None)

    # -- the card ----------------------------------------------------------

    def _open_card(self, issue, rect) -> None:
        """Called on the watcher's thread; hands the drawing over to Tk."""
        if self._card is None:
            return
        self._post("card", self._show_card, issue, rect)

    def _show_card(self, issue, rect) -> None:
        """Runs on Tk's thread. The callbacks below run there too, which is
        why they only put work on the queue rather than touching Windows."""
        if self._card is None:
            return
        actions = []
        for replacement in (issue.get("replacements") or [])[:3]:
            actions.append((replacement, True,
                            lambda r=replacement: self._ask("apply", issue, r)))
        actions.append(("Ignore", False, lambda: self._ignore(issue)))
        if _is_word(issue.get("text")):
            actions.append(("Add to dictionary", False, lambda: self._learn(issue)))
        self._card.show(issue, rect, actions)

    # -- the badge ----------------------------------------------------------

    def _on_badge(self, issues, rect) -> None:
        """Called on the watcher's thread; hands the drawing over to Tk."""
        if self._badge is None:
            return
        self._post("badge", self._show_badge, issues, rect)

    def _show_badge(self, issues, rect) -> None:
        if self._badge is None:
            return
        self._issues = list(issues)
        if not self._badge.show(issues, rect) and self._panel is not None:
            # No dot means nothing to open the list with, so it must not be
            # left hanging over the application on its own.
            self._panel.hide()

    def _toggle_panel(self) -> None:
        """The dot was clicked. Runs on Tk's thread."""
        if self._panel is None or self._badge is None:
            return
        if self._panel.open:
            self._panel.hide()
            return
        issues = list(self._issues)
        actions = [
            (lambda i=issue, r=(issue.get("replacements") or [None])[0]:
             self._ask("apply", i, r)) if (issue.get("replacements") or [])
            else None
            for issue in issues
        ]
        self._panel.show(issues, actions, self._badge.bounds)

    def _close_panel(self) -> None:
        if self._panel is not None:
            self._panel.hide()

    def _hide_card(self) -> None:
        if self._card is not None:
            self._card.hide()

    def _ask(self, what, issue, extra=None) -> None:
        self._hide_card()
        self._close_panel()
        self._jobs.put((what, issue, extra))

    def _ignore(self, issue) -> None:
        self._ask("ignore", issue)
        self._on_ignore(issue)

    def _learn(self, issue) -> None:
        self._ask("learn", issue)
        self._on_learn((issue.get("text") or "").strip())


def _is_word(text) -> bool:
    """Is this a whole word, so that "add to dictionary" means anything?

    Mirrors the test the extension's card uses: a punctuation or
    sentence-length suggestion is not something to learn.
    """
    return bool(re.fullmatch(r"[A-Za-z][A-Za-z'\u2019-]*", (text or "").strip()))
