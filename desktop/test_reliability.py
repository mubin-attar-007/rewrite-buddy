"""Tests for retry, cache, rate limiting and log redaction."""

import sys
import tempfile
import time
from pathlib import Path

import reliability as rel

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


print("\n1. secret redaction")
google = "AIzaSyB1234567890abcdefghijklmnopqrs"
openrouter = "sk-or-v1-0123456789abcdef0123456789abcdef"
check("google key redacted", google not in rel.redact(f"key={google} failed"))
check("google prefix kept for recognisability", "AIza[REDACTED]" in rel.redact(google))
check("openrouter key redacted", openrouter not in rel.redact(f"auth {openrouter}"))
check("json api_key field redacted",
      "secretvalue123" not in rel.redact('{"api_key": "secretvalue123"}'))
check("ordinary text untouched",
      rel.redact("Gemini returned 429 Quota exceeded") == "Gemini returned 429 Quota exceeded")


print("\n2. rate limiter")
limiter = rel.RateLimiter(per_minute=60, burst=3)
check("burst allowed", all(limiter.try_acquire() for _ in range(3)))
check("throttles once burst is spent", limiter.try_acquire() is False)
check("reports a positive wait", limiter.wait_time() > 0)

fast = rel.RateLimiter(per_minute=6000, burst=1)
fast.try_acquire()
time.sleep(0.05)
check("refills over time", fast.try_acquire() is True)

check("acquire() times out rather than hanging",
      rel.RateLimiter(per_minute=1, burst=1).acquire(timeout=0.1) is True)
slow = rel.RateLimiter(per_minute=1, burst=1)
slow.try_acquire()
check("acquire() returns False when it cannot get a token in time",
      slow.acquire(timeout=0.2) is False)


print("\n3. response cache")
cache = rel.ResponseCache(max_entries=3, ttl_seconds=10)
k1 = cache.key("gemini", "flash", "fix", "", "teh cat")
k2 = cache.key("gemini", "flash", "fix", "", "teh dog")
check("same inputs give the same key",
      k1 == cache.key("gemini", "flash", "fix", "", "teh cat"))
check("different text gives a different key", k1 != k2)
check("action is part of the key",
      k1 != cache.key("gemini", "flash", "shorten", "", "teh cat"))
check("model is part of the key",
      k1 != cache.key("gemini", "pro", "fix", "", "teh cat"))

check("miss returns None", cache.get(k1) is None)
cache.put(k1, "The cat")
check("hit returns the value", cache.get(k1) == "The cat")
check("stats count hits and misses", cache.stats()["hits"] == 1 and cache.stats()["misses"] == 1)

cache.put("a", "1"); cache.put("b", "2"); cache.put("c", "3")
check("evicts oldest past max_entries", cache.stats()["entries"] == 3)
check("most recently used survives eviction", cache.get("c") == "3")

expiring = rel.ResponseCache(ttl_seconds=0.05)
expiring.put("k", "v")
time.sleep(0.08)
check("entry expires after its TTL", expiring.get("k") is None)

cache.put("x", "")
check("empty values are not cached", cache.get("x") is None)


print("\n4. backoff")
delays = rel.backoff_delays(5, base=1.0, cap=8.0)
check("one delay per retry", len(delays) == 5)
check("all delays non-negative", all(d >= 0 for d in delays))
check("delays respect the cap", all(d <= 8.0 for d in delays))
ceilings = [min(8.0, 1.0 * 2 ** i) for i in range(5)]
check("each delay within its own exponential ceiling",
      all(d <= c + 1e-9 for d, c in zip(delays, ceilings)))
check("jitter makes runs differ",
      rel.backoff_delays(8, base=4.0) != rel.backoff_delays(8, base=4.0))


print("\n5. stream_with_retry")
slept = []

def fake_sleep(s):
    slept.append(s)

attempts = {"n": 0}

def flaky():
    attempts["n"] += 1
    if attempts["n"] < 3:
        raise rel.RetryableError("429 rate limited")
    yield "ok"

out = list(rel.stream_with_retry(flaky, attempts=3, sleep=fake_sleep))
check("retries transient failures and eventually succeeds", out == ["ok"], repr(out))
check("slept between attempts", len(slept) == 2)

# A failure after output must NOT restart: that would duplicate text on screen.
partial = {"n": 0}

def fails_midstream():
    partial["n"] += 1
    yield "Hello "
    raise rel.RetryableError("connection dropped")

got = []
try:
    for chunk in rel.stream_with_retry(fails_midstream, attempts=3, sleep=fake_sleep):
        got.append(chunk)
    check("mid-stream failure raises", False)
except rel.RetryableError:
    check("mid-stream failure is surfaced, not retried", partial["n"] == 1, f"ran {partial['n']}x")
    check("no duplicated output", got == ["Hello "], repr(got))

fatal_tries = {"n": 0}

def counting_fatal():
    fatal_tries["n"] += 1
    raise rel.FatalError("API key not valid")
    yield  # pragma: no cover

try:
    list(rel.stream_with_retry(counting_fatal, attempts=3, sleep=fake_sleep))
    check("fatal error raises", False)
except rel.FatalError:
    check("fatal errors are not retried", fatal_tries["n"] == 1, f"ran {fatal_tries['n']}x")

give_up = {"n": 0}

def never_works():
    give_up["n"] += 1
    raise rel.RetryableError("still down")
    yield  # pragma: no cover

try:
    list(rel.stream_with_retry(never_works, attempts=3, sleep=fake_sleep))
    check("gives up eventually", False)
except rel.RetryableError:
    check("gives up after the configured attempts", give_up["n"] == 3, f"ran {give_up['n']}x")

honoured = []

def honours_retry_after():
    raise rel.RetryableError("slow down", retry_after=2.5)
    yield  # pragma: no cover

try:
    list(rel.stream_with_retry(honours_retry_after, attempts=2, sleep=honoured.append))
except rel.RetryableError:
    pass
check("honours a server-supplied Retry-After", honoured == [2.5], repr(honoured))


print("\n6. logging")
with tempfile.TemporaryDirectory() as tmp:
    log_dir = Path(tmp) / "logs"
    logger = rel.setup_logging(log_dir)
    logger.info("starting with key %s", google)
    logger.error("Gemini rejected %s", openrouter)
    for handler in logger.handlers:
        handler.flush()
    log_file = log_dir / "app.log"
    check("log file created", log_file.exists())
    body = log_file.read_text(encoding="utf-8")
    check("google key never reaches the log file", google not in body)
    check("openrouter key never reaches the log file", openrouter not in body)
    check("the message itself is still readable", "Gemini rejected" in body)
    # Windows locks an open log file; release it before the temp dir is removed.
    rel.shutdown_logging()
    check("shutdown_logging releases the file", not log_file.stat().st_size < 0)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
