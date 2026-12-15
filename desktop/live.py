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
import threading
import time

from jsengine import common_prefix16, len16, slice16

# How often the foreground is looked at. Four times a second is fast enough
# that underlines feel attached to the text, and slow enough to be invisible
# in Task Manager.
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


class Watcher:
    """One step of the live loop, with every dependency injected."""

    def __init__(self, reader, engine, show, hide, *, foreground=None,
                 root_of=None, pid_of=None, our_pids=(), options=None,
                 skip_windows=()):
        self._reader = reader
        self._engine = engine
        self._show = show
        self._hide = hide
        self._foreground = foreground or (lambda: 0)
        self._root_of = root_of or (lambda h: h)
        self._pid_of = pid_of or (lambda h: 0)
        self._our_pids = set(our_pids)
        self._skip = tuple(s.lower() for s in skip_windows)
        self.options = dict(options or {})

        self.text = ""           # what the control held at the last tick
        self.checked = None      # what we last ran the checker over
        self.issues = []
        self.marks = []
        self.anchor = None       # rectangles of the first mark, to spot scrolling
        self.changed_at = 0.0
        self.drawn = False
        self.last_reason = ""

    # -- the step ----------------------------------------------------------

    def tick(self, now: float | None = None) -> str:
        """Do one round. Returns a short word saying what happened, for tests."""
        now = time.monotonic() if now is None else now
        try:
            self.last_reason = self._tick(now)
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

        if self.checked != text and now - self.changed_at >= IDLE_SECONDS:
            self.issues = self._engine.check(text, self.options)[:MAX_ISSUES]
            self.checked = text
            return self._draw(doc)

        if self.drawn and self._moved(doc):
            return self._draw(doc)

        return "idle"

    # -- drawing -----------------------------------------------------------

    def _draw(self, doc) -> str:
        marks = []
        for issue in self.issues:
            start, end = issue["start"], issue["end"]
            if end > len16(self.text):
                continue
            for rect in doc.rects(start, end, slice16(self.text, start, end)):
                marks.append((*rect, issue.get("type", "grammar")))
        self.marks = marks
        if not marks:
            self._hide()
            self.drawn = False
            self.anchor = None
            return "nothing-to-draw"
        self._show(marks, doc.bounds())
        self.drawn = True
        self.anchor = self._probe(doc)
        return "drawn"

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
        self.marks = []
        self.anchor = None


class LiveChecker:
    """Runs a Watcher on its own thread and draws on Tk's."""

    def __init__(self, root, engine, overlay, *, reader_factory=None,
                 winapi_module=None, our_pids=(), options=None,
                 poll=POLL_SECONDS, on_problem=None):
        self._root = root
        self._engine = engine
        self._overlay = overlay
        self._reader_factory = reader_factory
        self._winapi = winapi_module
        self._our_pids = our_pids
        self._options = dict(options or {})
        self._poll = poll
        self._on_problem = on_problem or (lambda msg: None)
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

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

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
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="live", daemon=True)
        self._thread.start()
        self._schedule()
        return True

    def stop(self) -> None:
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join(timeout=2.0)
        if self._drain_id is not None:
            try:
                self._root.after_cancel(self._drain_id)
            except Exception:                       # noqa: BLE001
                pass
            self._drain_id = None
        try:
            self._overlay.hide()
        except Exception as exc:                    # noqa: BLE001
            self._on_problem(f"the overlay would not hide ({exc})")

    def _post(self, fn, *args) -> None:
        """Queue a drawing order. Safe from any thread."""
        self._orders.put((fn, args))

    def _drain(self) -> None:
        """Carry out the latest drawing order. Runs on Tk's thread only.

        Only the last one matters -- each is the whole state of the overlay,
        not a change to it -- so a backlog built up while Tk was busy is
        collapsed rather than replayed.
        """
        latest = None
        try:
            while True:
                latest = self._orders.get_nowait()
        except queue.Empty:
            pass
        if latest is not None:
            fn, args = latest
            try:
                fn(*args)
            except Exception as exc:                # noqa: BLE001
                self.post_failures += 1
                if self.post_failures == 1:
                    self._on_problem(f"the overlay could not be drawn ({exc})")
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
            show=lambda marks, box: self._post(self._overlay.show, marks, box),
            hide=lambda: self._post(self._overlay.hide),
            foreground=(w.get_foreground_window if w else None),
            root_of=(w.root_window if w else None),
            pid_of=(w.window_pid if w else None),
            our_pids=self._our_pids,
            options=self._options)
        try:
            while not self._stop.is_set():
                self._watcher.tick()
                self._stop.wait(self._poll)
        finally:
            try:
                reader.close()
            except Exception:                       # noqa: BLE001
                pass
