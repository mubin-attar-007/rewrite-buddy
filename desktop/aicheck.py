"""Grammar checking by the model, on a thread of its own.

The local checker in jsengine.py is a spell checker with a handful of rules.
Measured against the BEA-2019 benchmark -- 4,384 sentences with every mistake
marked by hand -- it finds 88% of misspellings and about 1% of the mistakes
in punctuation, verbs, articles and prepositions, which together are more
than half of everything a proofreader marks. No amount of extra rules closes
that: the most mature rule engine in the world scores about half what
Grammarly's model does. So the model does the grammar.

The arrangement:

  * the local checker still runs every quarter second, offline, and is what
    underlines a misspelling the instant it is typed;
  * when the typing stops for a moment, the paragraph goes to the model, and
    whatever it changes comes back as more underlines, in the same shape, so
    the overlay, the card and the badge cannot tell the difference.

Everything expensive happens on this thread. The watcher asks `want()` on
every tick and takes whatever `issues_for()` has ready; neither blocks, so a
slow network cannot stall the underlines or the typing.
"""

from __future__ import annotations

import threading
import time

import providers
from reliability import FatalError, RetryableError

# How long the text must sit still before it is worth a request. The local
# checker uses a shorter pause; this one costs money and a round trip, so it
# waits until the typing has actually stopped.
SETTLE_SECONDS = 1.1
# Never two requests closer together than this, whatever the typing does.
# A free Gemini key allows only a handful of calls a minute, and a checker
# that spends the whole allowance in the first thirty seconds of typing is
# worse than one that checks a little less often: measured on the benchmark,
# four requests at a time had 89 of 120 refused with 429.
MIN_INTERVAL = 2.5
# Each refusal doubles the wait, up to this. The person is still typing and
# the local checker is still underlining; falling back to checking every
# half minute is a slower service, not a broken one.
MAX_INTERVAL = 45.0
# Remember this many texts. Going back and fixing a word returns the caret to
# text we have already checked, and asking again for the same answer is pure
# waste.
CACHE = 40
# Below this there is not enough to be wrong about, and a half-typed word
# invites the model to "fix" something the person is still writing.
MIN_CHARS = 12


class AiChecker:
    """Asks the model what is wrong, in the background, at most now and then."""

    def __init__(self, engine, config, *, stream=None, on_problem=None,
                 settle=SETTLE_SECONDS, min_interval=MIN_INTERVAL):
        self._engine = engine
        self._config = config                 # callable returning the config
        self._stream = stream                 # for tests
        self._on_problem = on_problem or (lambda msg: None)
        self._settle = settle
        self._min_interval = min_interval

        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = None
        self._wanted = None                   # the newest text to check
        self._cache: dict[str, list] = {}
        self._order: list[str] = []
        self._last_call = 0.0
        self._interval = min_interval         # grows when we are refused
        self._hold_until = 0.0                # ... and the model asked us to
        self._told = False                    # a problem is reported once
        self._disabled = False                # a bad key is not worth retrying

        self.calls = 0                        # for tests and --doctor
        self.failures = 0
        self.refusals = 0                     # 429s, counted separately
        self.last_error = ""

    # -- lifetime ----------------------------------------------------------

    def start(self) -> None:
        if self._thread is not None:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="ai-check",
                                        daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join(timeout=3.0)

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    # -- what the watcher calls --------------------------------------------

    def want(self, text: str, settled: float) -> None:
        """Note that this text would be worth checking. Never blocks."""
        if not text or len(text) < MIN_CHARS:
            return
        if settled < self._settle or self._disabled:
            return
        with self._lock:
            if text in self._cache or text == self._wanted:
                return
            self._wanted = text
        self._wake.set()

    def issues_for(self, text: str) -> list | None:
        """What the model said about this exact text, if it has said it yet."""
        with self._lock:
            return self._cache.get(text)

    def forget(self) -> None:
        with self._lock:
            self._wanted = None

    # -- the thread --------------------------------------------------------

    def _run(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(timeout=0.5)
            self._wake.clear()
            if self._stop.is_set():
                return
            with self._lock:
                text = self._wanted
                self._wanted = None
            if not text:
                continue
            now = time.monotonic()
            wait = max(self._interval - (now - self._last_call),
                       self._hold_until - now)
            if wait > 0 and self._stop.wait(wait):
                return
            self._check(text)

    def _check(self, text: str) -> None:
        self._last_call = time.monotonic()
        self.calls += 1
        try:
            issues = self._ask(text)
        except RetryableError as exc:
            # Nearly always the free tier's per-minute cap. Back off and keep
            # going: the local checker is still underlining meanwhile.
            self.refusals += 1
            self.last_error = str(exc)
            self._interval = min(self._interval * 2, MAX_INTERVAL)
            after = getattr(exc, "retry_after", None)
            if after:
                self._hold_until = time.monotonic() + float(after)
            if not self._told:
                self._told = True
                self._on_problem(
                    "the model is rate-limiting grammar checks; slowing down "
                    f"to one every {self._interval:.0f}s")
            return
        except FatalError as exc:
            # A rejected key or a missing model will not fix itself.
            self._disabled = True
            self.failures += 1
            self.last_error = str(exc)
            self._on_problem(f"grammar checking is off ({exc})")
            return
        except Exception as exc:                    # noqa: BLE001
            self.failures += 1
            self.last_error = f"{type(exc).__name__}: {exc}"
            if not self._told:
                self._told = True
                self._on_problem(f"grammar checking is not reaching the "
                                 f"model ({exc})")
            return
        # It worked, so creep back towards checking promptly.
        self._interval = max(self._min_interval, self._interval * 0.7)
        self._told = False
        with self._lock:
            self._cache[text] = issues
            self._order.append(text)
            while len(self._order) > CACHE:
                self._cache.pop(self._order.pop(0), None)

    def _ask(self, text: str) -> list:
        cfg = self._config() or {}
        send = self._stream or self._provider(cfg)
        if send is None:
            raise RuntimeError("no provider is configured")
        prompt = self._engine.ai_prompt(text, {
            "dialect": cfg.get("liveDialect") or "us",
        })
        if not prompt:
            return []
        reply = []
        for chunk in send(cfg, SYSTEM, prompt, None):
            reply.append(chunk)
            if sum(len(c) for c in reply) > 12000:
                break
        corrected = self._engine.ai_clean("".join(reply), text)
        if corrected is None or corrected == text:
            return []
        return self._engine.ai_issues(text, corrected)

    @staticmethod
    def _provider(cfg):
        entry = providers.get_provider(cfg.get("provider") or "gemini")
        if entry is None:
            return None
        return entry.get("stream") if isinstance(entry, dict) else entry


SYSTEM = ("You are a careful proofreader. You reply with corrected text and "
          "nothing else.")
