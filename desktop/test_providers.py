"""Provider tests with the network stubbed. No key, nothing leaves the machine."""

import io
import json
import os
import sys
import urllib.error

import envfile
import providers
from reliability import FatalError, RetryableError

# Hermetic: these tests must not see the developer's real .env or environment,
# or "missing key" assertions would pass or fail depending on the machine.
envfile.search_paths = lambda: []
for _name in envfile.GEMINI_KEYS + envfile.OPENROUTER_KEYS:
    os.environ.pop(_name, None)

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


class FakeResponse:
    def __init__(self, lines):
        self.lines = [l.encode("utf-8") if isinstance(l, str) else l for l in lines]

    def __iter__(self):
        return iter(self.lines)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def stub(lines=None, error=None):
    """Replace providers._post; return the list that records calls."""
    calls = []

    def fake_post(url, headers, payload, timeout=90.0):
        calls.append({"url": url, "headers": headers, "payload": payload, "timeout": timeout})
        if error:
            raise error
        return FakeResponse(lines or [])

    providers._post = fake_post
    return calls


CFG = {
    "gemini": {"apiKey": "AIza-test", "model": "gemini-2.5-flash"},
    "openrouter": {"apiKey": "sk-or-test", "model": "google/gemini-2.5-flash"},
    "ollama": {"endpoint": "http://localhost:11434/", "model": "llama3.2:3b"},
}


def http_error(code, body, headers=None):
    return urllib.error.HTTPError(
        "http://x", code, "err", headers or {}, io.BytesIO(json.dumps(body).encode()))


print("\n1. Gemini streaming")
calls = stub([
    'data: {"candidates":[{"content":{"parts":[{"text":"The "}],"role":"model"}}]}\n',
    "\n",
    'data: {"candidates":[{"content":{"parts":[{"text":"cat "}]}}]}\n',
    'data: {"candidates":[{"content":{"parts":[{"text":"sat."}]},"finishReason":"STOP"}]}\n',
])
out = list(providers.gemini_stream(CFG, "S", "U"))
check("streams chunks in order", "".join(out) == "The cat sat.", repr(out))
check("correct endpoint + alt=sse",
      calls[0]["url"] ==
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      calls[0]["url"])
check("key in header, never the URL",
      calls[0]["headers"]["x-goog-api-key"] == "AIza-test" and "AIza" not in calls[0]["url"])
check("system sent as systemInstruction",
      calls[0]["payload"]["systemInstruction"]["parts"][0]["text"] == "S")
check("temperature pinned low", calls[0]["payload"]["generationConfig"]["temperature"] == 0.2)

calls = stub(['data: {"candidates":[{"content":{"parts":[{"text":"x"}]}}]}\n'])
list(providers.gemini_stream({"gemini": {"apiKey": "k", "model": "models/gemini-2.0-flash"}}, "S", "U"))
check("strips a models/ prefix", "/models/gemini-2.0-flash:" in calls[0]["url"], calls[0]["url"])


print("\n2. Gemini errors")
stub(error=http_error(400, {"error": {"message": "API key not valid. Please pass a valid API key."}}))
try:
    list(providers.gemini_stream(CFG, "S", "U"))
    check("bad key raises", False)
except RuntimeError as e:
    check("bad key surfaces Google's message", "API key not valid" in str(e), str(e))

stub(error=http_error(429, {"error": {"message": "Quota exceeded"}}))
try:
    list(providers.gemini_stream(CFG, "S", "U"))
    check("429 raises", False)
except RuntimeError as e:
    check("429 explains the free-tier cap", "rate-limited" in str(e) and "free tier" in str(e), str(e))

stub(['data: {"promptFeedback":{"blockReason":"SAFETY"}}\n'])
try:
    list(providers.gemini_stream(CFG, "S", "U"))
    check("safety block raises", False)
except RuntimeError as e:
    check("safety block is explained", "SAFETY" in str(e) and "switch provider" in str(e), str(e))

stub(error=urllib.error.URLError("getaddrinfo failed"))
try:
    list(providers.gemini_stream(CFG, "S", "U"))
    check("offline raises", False)
except RuntimeError as e:
    check("offline gives a plain message", "Could not reach Gemini" in str(e), str(e))


print("\n3. OpenRouter streaming")
calls = stub([
    'data: {"choices":[{"delta":{"content":"Hello"}}]}\n',
    'data: {"choices":[{"delta":{"content":" there"}}]}\n',
    "data: [DONE]\n",
    'data: {"choices":[{"delta":{"content":"IGNORED"}}]}\n',
])
out = list(providers.openrouter_stream(CFG, "S", "U"))
check("streams and stops at [DONE]", "".join(out) == "Hello there", repr(out))
check("bearer auth", calls[0]["headers"]["Authorization"] == "Bearer sk-or-test")


print("\n4. Ollama streaming (NDJSON)")
calls = stub([
    json.dumps({"message": {"content": "Local "}}) + "\n",
    json.dumps({"message": {"content": "model."}}) + "\n",
    json.dumps({"done": True}) + "\n",
    json.dumps({"message": {"content": "AFTER DONE"}}) + "\n",
])
out = list(providers.ollama_stream(CFG, "S", "U"))
check("streams NDJSON and stops at done", "".join(out) == "Local model.", repr(out))
check("trailing slash in endpoint handled",
      calls[0]["url"] == "http://localhost:11434/api/chat", calls[0]["url"])

stub(error=urllib.error.URLError("connection refused"))
try:
    list(providers.ollama_stream(CFG, "S", "U"))
    check("ollama down raises", False)
except RuntimeError as e:
    check("ollama down asks if it is running", "Is it running?" in str(e), str(e))


print("\n5. cancellation")
stub([f'data: {{"candidates":[{{"content":{{"parts":[{{"text":"{i}"}}]}}}}]}}\n' for i in range(50)])
seen = []
out = list(providers.gemini_stream(CFG, "S", "U", stop=lambda: len(seen) >= 3 or seen.append(1)))
check("stop callback halts the stream early", len(out) <= 4, f"got {len(out)} chunks")


print("\n6. error classification (drives retry behaviour)")
for code in (429, 500, 502, 503, 504):
    stub(error=http_error(code, {"error": {"message": "temporary"}}))
    try:
        list(providers.gemini_stream(CFG, "S", "U"))
        check(f"{code} raises", False)
    except RetryableError:
        check(f"{code} classified retryable", True)
    except Exception as e:
        check(f"{code} classified retryable", False, type(e).__name__)

for code in (400, 401, 403, 402, 404):
    stub(error=http_error(code, {"error": {"message": "nope"}}))
    try:
        list(providers.gemini_stream(CFG, "S", "U"))
        check(f"{code} raises", False)
    except FatalError:
        check(f"{code} classified fatal (no wasted retries)", True)
    except Exception as e:
        check(f"{code} classified fatal", False, type(e).__name__)

stub(error=http_error(429, {"error": {"message": "slow"}}, headers={"Retry-After": "7"}))
try:
    list(providers.gemini_stream(CFG, "S", "U"))
except RetryableError as e:
    check("Retry-After header is honoured", e.retry_after == 7.0, repr(e.retry_after))

stub(error=http_error(429, {"error": {"message": "slow"}}, headers={"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"}))
try:
    list(providers.gemini_stream(CFG, "S", "U"))
except RetryableError as e:
    check("HTTP-date Retry-After falls back to our backoff", e.retry_after is None)

stub(error=urllib.error.URLError("offline"))
try:
    list(providers.gemini_stream(CFG, "S", "U"))
except RetryableError:
    check("network failure is retryable", True)
except Exception as e:
    check("network failure is retryable", False, type(e).__name__)

stub(['data: {"promptFeedback":{"blockReason":"SAFETY"}}\n'])
try:
    list(providers.gemini_stream(CFG, "S", "U"))
except FatalError:
    check("safety refusal is fatal, not retried", True)
except Exception as e:
    check("safety refusal is fatal", False, type(e).__name__)


print("\n7. key resolution")
check("settings key wins", providers.effective_key(CFG, "gemini") == "AIza-test")
check("source reported as settings", providers.key_source(CFG, "gemini") == "settings")

os.environ["GEMINI_API_KEY"] = "AIza-from-environment"
check("environment used when settings is empty",
      providers.effective_key({"gemini": {}}, "gemini") == "AIza-from-environment")
check("source names the variable",
      "GEMINI_API_KEY" in providers.key_source({"gemini": {}}, "gemini"))
check("env key satisfies validation",
      providers.gemini_validate({"gemini": {"model": "m"}}) is None)
os.environ.pop("GEMINI_API_KEY", None)

envfile.search_paths = lambda: []
check("no key anywhere is reported clearly",
      "aistudio.google.com" in (providers.gemini_validate({"gemini": {"model": "m"}}) or ""))


print("\n8. validation")
check("gemini missing key", "aistudio.google.com" in providers.gemini_validate({"gemini": {}}))
check("gemini valid passes", providers.gemini_validate(CFG) is None)
check("openrouter missing key", providers.openrouter_validate({"openrouter": {}}) is not None)
check("ollama defaults pass", providers.ollama_validate(CFG) is None)
check("provider lookup", providers.get_provider("gemini")["label"] == "Google Gemini")
check("unknown provider is None", providers.get_provider("nope") is None)


print("\n9. the request timeout the user set is the one used")
# Every other reliability setting is honoured; this one used to be read from
# nowhere, so raising it on a slow link did nothing at all.
check("90 seconds by default", providers.request_timeout({}) == 90.0)
check("the user's value is used", providers.request_timeout({"requestTimeout": 180}) == 180.0)
check("a string from a hand-edited config still works",
      providers.request_timeout({"requestTimeout": "45"}) == 45.0)
check("nonsense falls back instead of raising",
      providers.request_timeout({"requestTimeout": "soon"}) == 90.0)
check("zero cannot make every request fail instantly",
      providers.request_timeout({"requestTimeout": 0}) == 90.0)
# It used to matter whether you quoted it: 0 was falsy and fell back to 90, "0"
# parsed and hit the 5s floor. A setting that depends on the quotes is a trap.
check("and a quoted zero means the same thing",
      providers.request_timeout({"requestTimeout": "0"}) == 90.0)
check("a negative is not treated as a timeout at all",
      providers.request_timeout({"requestTimeout": -5}) == 90.0)
check("nor is a blank left in the config file",
      providers.request_timeout({"requestTimeout": ""}) == 90.0)
check("NaN falls back rather than sliding to the floor",
      providers.request_timeout({"requestTimeout": float("nan")}) == 90.0)
check("an absurd value cannot hang the app for a day",
      providers.request_timeout({"requestTimeout": 99999}) == 600.0)

for name, fn, lines in [
    ("gemini", providers.gemini_stream,
     ['data: {"candidates":[{"content":{"parts":[{"text":"x"}]}}]}\n']),
    ("openrouter", providers.openrouter_stream,
     ['data: {"choices":[{"delta":{"content":"x"}}]}\n']),
    ("ollama", providers.ollama_stream, ['{"message":{"content":"x"},"done":true}\n']),
]:
    calls = stub(lines)
    cfg = dict(CFG, requestTimeout=175)
    list(fn(cfg, "S", "U"))
    check(f"{name} passes it to the request", calls[0]["timeout"] == 175.0,
          repr(calls[0]["timeout"]))

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
