"""Retry, caching, rate limiting and logging.

These are the difference between "it worked when I tried it" and something you
leave running all day on a free API tier.
"""

from __future__ import annotations

import hashlib
import logging
import logging.handlers
import random
import re
import threading
import time
from collections import OrderedDict
from pathlib import Path

# --------------------------------- errors -----------------------------------


class RetryableError(RuntimeError):
    """Transient: rate limit, server fault, network blip. Worth another go."""

    def __init__(self, message, retry_after: float | None = None):
        super().__init__(message)
        self.retry_after = retry_after


class FatalError(RuntimeError):
    """Bad key, bad model, refused content. Retrying changes nothing."""


# --------------------------------- logging ----------------------------------

_SECRET_PATTERNS = [
    re.compile(r"\bAIza[0-9A-Za-z_\-]{10,}"),            # Google
    re.compile(r"\bsk-or-v1-[0-9A-Za-z_\-]{10,}"),       # OpenRouter
    re.compile(r"\bsk-[0-9A-Za-z_\-]{20,}"),             # OpenAI-style
    re.compile(r"(?i)(api[_-]?key\"?\s*[:=]\s*\"?)([^\s\"',}]{8,})"),
]


def redact(text: str) -> str:
    """Strip anything key-shaped. Logs are pasted into issues and chats."""
    out = str(text)
    for pattern in _SECRET_PATTERNS[:3]:
        out = pattern.sub(lambda m: m.group(0)[:4] + "[REDACTED]", out)
    out = _SECRET_PATTERNS[3].sub(lambda m: m.group(1) + "[REDACTED]", out)
    return out


class _RedactingFilter(logging.Filter):
    def filter(self, record):
        if isinstance(record.msg, str):
            record.msg = redact(record.msg)
        if record.args:
            try:
                record.args = tuple(
                    redact(a) if isinstance(a, str) else a for a in record.args
                )
            except Exception:
                pass
        return True


_log_configured = False


def setup_logging(log_dir: Path, verbose: bool = False) -> logging.Logger:
    """Rotating file log. Never raises — logging must not break the app."""
    global _log_configured
    logger = logging.getLogger("rewritebuddy")
    if _log_configured:
        return logger

    logger.setLevel(logging.DEBUG if verbose else logging.INFO)
    logger.propagate = False
    try:
        log_dir.mkdir(parents=True, exist_ok=True)
        handler = logging.handlers.RotatingFileHandler(
            log_dir / "app.log", maxBytes=512 * 1024, backupCount=3, encoding="utf-8"
        )
        handler.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)-7s %(threadName)-10s %(message)s")
        )
        handler.addFilter(_RedactingFilter())
        logger.addHandler(handler)
    except Exception:
        logger.addHandler(logging.NullHandler())

    _log_configured = True
    return logger


def get_logger() -> logging.Logger:
    return logging.getLogger("rewritebuddy")


def shutdown_logging() -> None:
    """Close file handlers. Windows keeps an open log file locked, which blocks
    deleting its directory — tests and uninstallers both need this."""
    global _log_configured
    logger = logging.getLogger("rewritebuddy")
    for handler in list(logger.handlers):
        try:
            handler.close()
        except Exception:
            pass
        logger.removeHandler(handler)
    logger.addHandler(logging.NullHandler())
    _log_configured = False


# Until setup_logging() runs, stay silent instead of falling back to stderr.
logging.getLogger("rewritebuddy").addHandler(logging.NullHandler())


# ------------------------------- rate limiting -------------------------------


class RateLimiter:
    """Token bucket. Free API tiers cap requests per minute; hitting that cap
    returns 429s that look like failures to the user. Shaping our own traffic
    is cheaper than retrying after the fact."""

    def __init__(self, per_minute: int = 12, burst: int | None = None):
        self.capacity = max(1, burst if burst is not None else per_minute)
        self.rate = max(0.1, per_minute) / 60.0
        self._tokens = float(self.capacity)
        self._updated = time.monotonic()
        self._lock = threading.Lock()

    def _refill(self):
        now = time.monotonic()
        self._tokens = min(self.capacity, self._tokens + (now - self._updated) * self.rate)
        self._updated = now

    def try_acquire(self) -> bool:
        with self._lock:
            self._refill()
            if self._tokens >= 1.0:
                self._tokens -= 1.0
                return True
            return False

    def wait_time(self) -> float:
        """Seconds until a token is available. 0 if one is ready now."""
        with self._lock:
            self._refill()
            if self._tokens >= 1.0:
                return 0.0
            return (1.0 - self._tokens) / self.rate

    def acquire(self, timeout: float = 30.0) -> bool:
        deadline = time.monotonic() + timeout
        while True:
            if self.try_acquire():
                return True
            wait = self.wait_time()
            if time.monotonic() + wait > deadline:
                return False
            time.sleep(min(wait, 0.25))


# ---------------------------------- cache ------------------------------------


class ResponseCache:
    """Identical request in, identical result out — without paying again.

    Deliberately NOT used when the user presses Retry: Retry exists to re-roll
    a result they did not like, so serving the cached one would break it.
    """

    def __init__(self, max_entries: int = 200, ttl_seconds: float = 3600.0):
        self.max_entries = max_entries
        self.ttl = ttl_seconds
        self._items: OrderedDict[str, tuple[float, str]] = OrderedDict()
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    @staticmethod
    def key(provider: str, model: str, action: str, custom: str, text: str) -> str:
        digest = hashlib.sha256()
        for part in (provider, model, action, custom, text):
            digest.update(str(part).encode("utf-8"))
            digest.update(b"\x00")
        return digest.hexdigest()

    def get(self, key: str) -> str | None:
        with self._lock:
            entry = self._items.get(key)
            if not entry:
                self.misses += 1
                return None
            stored_at, value = entry
            if time.time() - stored_at > self.ttl:
                del self._items[key]
                self.misses += 1
                return None
            self._items.move_to_end(key)
            self.hits += 1
            return value

    def put(self, key: str, value: str) -> None:
        if not value:
            return
        with self._lock:
            self._items[key] = (time.time(), value)
            self._items.move_to_end(key)
            while len(self._items) > self.max_entries:
                self._items.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._items.clear()

    def stats(self) -> dict:
        with self._lock:
            return {"entries": len(self._items), "hits": self.hits, "misses": self.misses}


# ---------------------------------- retry ------------------------------------


def backoff_delays(attempts: int, base: float = 0.8, cap: float = 8.0) -> list[float]:
    """Exponential with full jitter. Jitter matters: without it, every client
    that failed together retries together and causes the next failure."""
    out = []
    for i in range(attempts):
        ceiling = min(cap, base * (2 ** i))
        out.append(random.uniform(0, ceiling))
    return out


def stream_with_retry(make_stream, attempts: int = 3, on_retry=None, sleep=time.sleep):
    """Run a streaming generator, retrying transient failures.

    Retries only while NOTHING has been yielded yet. Once the caller has seen
    output, a retry would duplicate text on screen, so a mid-stream failure is
    surfaced instead of being silently restarted.
    """
    delays = backoff_delays(max(0, attempts - 1))
    last_error = None

    for attempt in range(attempts):
        produced = False
        try:
            for chunk in make_stream():
                produced = True
                yield chunk
            return
        except RetryableError as err:
            last_error = err
            if produced:
                raise
            if attempt == attempts - 1:
                break
            delay = err.retry_after if err.retry_after is not None else delays[attempt]
            delay = max(0.0, min(float(delay), 30.0))
            if on_retry:
                on_retry(attempt + 1, delay, str(err))
            get_logger().warning(
                "retrying after %.1fs (attempt %d/%d): %s", delay, attempt + 1, attempts, err
            )
            sleep(delay)
        except Exception:
            raise

    raise last_error if last_error else RuntimeError("Request failed.")
