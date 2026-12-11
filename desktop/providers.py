"""Model providers for the desktop app.

Each provider exposes:
    validate(cfg) -> str | None          human-readable problem, or None
    stream(cfg, system, user, stop) -> generator of text chunks

Mirrors ../extension/background/providers.js. Uses urllib so the app has no HTTP
dependency; urlopen's response object streams, which is all SSE needs.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request

import envfile
from reliability import FatalError, RetryableError

USER_AGENT = "RewriteBuddy/0.1 (desktop)"

# Transient server-side conditions. Everything else is the caller's problem and
# retrying it just burns quota.
RETRYABLE_STATUS = {408, 409, 425, 429, 500, 502, 503, 504}


def effective_key(cfg: dict, provider: str) -> str:
    """Key from settings, else the environment, else .env."""
    section = cfg.get(provider) or {}
    key, _source = envfile.resolve_key(provider, section.get("apiKey", ""))
    return key


def key_source(cfg: dict, provider: str) -> str:
    section = cfg.get(provider) or {}
    _key, source = envfile.resolve_key(provider, section.get("apiKey", ""))
    return source


def request_timeout(cfg: dict) -> float:
    """The user's own requestTimeout, clamped.

    Every other reliability setting is honoured; this one used to be read from
    nowhere, so raising it on a slow link did nothing. Clamped because the
    config file is hand-editable: 0 would make every request fail instantly and
    a stray large number would hang the app with no way out but the tray.
    """
    raw = cfg.get("requestTimeout")
    if raw is None or raw == "":
        return 90.0
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return 90.0
    # `0` and `"0"` used to disagree -- one was falsy and fell back to 90, the
    # other parsed and hit the floor. Neither is what the user meant by 0, and
    # a setting that depends on whether you quoted it is a trap.
    if value != value:              # NaN, which no comparison below catches
        return 90.0
    if value <= 0:
        return 90.0
    return max(5.0, min(value, 600.0))


def _post(url: str, headers: dict, payload: dict, timeout: float = 90.0):
    body = json.dumps(payload).encode("utf-8")
    head = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
    head.update(headers)
    req = urllib.request.Request(url, data=body, headers=head, method="POST")
    return urllib.request.urlopen(req, timeout=timeout)


def _retry_after_seconds(err: urllib.error.HTTPError):
    """Honour the server's own backoff hint when it sends one."""
    try:
        raw = err.headers.get("Retry-After") if err.headers else None
    except Exception:
        return None
    if not raw:
        return None
    try:
        return max(0.0, min(float(str(raw).strip()), 60.0))
    except (TypeError, ValueError):
        return None   # HTTP-date form; our own backoff covers it


def _raise_http_error(err: urllib.error.HTTPError, label: str):
    """Translate an HTTP failure into a Retryable or Fatal error with a message
    a non-developer can act on."""
    detail = ""
    try:
        raw = err.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw)
            node = parsed.get("error", parsed)
            detail = (node.get("message") or node.get("status") or "") if isinstance(node, dict) else str(node)
        except json.JSONDecodeError:
            detail = raw
    except Exception:
        pass
    detail = (detail or "").strip()[:300]

    if err.code in (400, 401, 403):
        raise FatalError(
            f"{label} rejected the API key ({err.code}). Check it in Settings. {detail}".strip())
    if err.code == 402:
        raise FatalError(f"{label} says the account is out of credit (402). {detail}".strip())
    if err.code == 404:
        raise FatalError(
            f"{label} does not have that model (404). Pick another in Settings. {detail}".strip())
    if err.code == 429:
        raise RetryableError(
            (f"{label} rate-limited the request (429). On a free tier this means you hit the "
             f"per-minute or per-day cap. {detail}").strip(),
            retry_after=_retry_after_seconds(err))
    if err.code in RETRYABLE_STATUS:
        raise RetryableError(
            f"{label} had a temporary problem ({err.code}). {detail}".strip(),
            retry_after=_retry_after_seconds(err))
    raise FatalError(f"{label} returned {err.code}. {detail}".strip())


def _sse_events(response, stop):
    """Yield parsed JSON objects from an SSE stream, tolerating payloads that
    span several network reads (urllib's readline handles the framing)."""
    for raw in response:
        if stop and stop():
            return
        line = raw.decode("utf-8", "replace").strip()
        if not line or line.startswith(":"):
            continue
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            return
        try:
            yield json.loads(data)
        except json.JSONDecodeError:
            continue


# --------------------------------- Gemini -----------------------------------

GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"


def gemini_validate(cfg: dict):
    g = cfg.get("gemini") or {}
    if not effective_key(cfg, "gemini"):
        return ("No Gemini API key found. Add one in Settings, or put GEMINI_API_KEY "
                "in a .env file. Free keys: aistudio.google.com/apikey")
    if not g.get("model"):
        return "No Gemini model set."
    return None


def gemini_stream(cfg: dict, system: str, user: str, stop=None):
    g = cfg["gemini"]
    model = g["model"]
    if model.startswith("models/"):
        model = model[7:]

    url = f"{GEMINI_BASE}/models/{model}:streamGenerateContent?alt=sse"
    payload = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": user}]}],
        "generationConfig": {"temperature": 0.2},
    }

    try:
        response = _post(url, {"x-goog-api-key": effective_key(cfg, "gemini")}, payload,
                         request_timeout(cfg))
    except urllib.error.HTTPError as err:
        _raise_http_error(err, "Gemini")
    except urllib.error.URLError as err:
        raise RetryableError(f"Could not reach Gemini: {err.reason}") from None

    produced = False
    with response:
        for event in _sse_events(response, stop):
            if "error" in event:
                raise FatalError(str(event["error"].get("message", event["error"])))

            blocked = (event.get("promptFeedback") or {}).get("blockReason")
            if blocked:
                raise FatalError(
                    f"Gemini refused the text ({blocked}). Its safety filters sometimes fire on "
                    "ordinary writing — try a smaller selection, or switch provider."
                )

            candidates = event.get("candidates") or []
            if not candidates:
                continue
            cand = candidates[0]
            for part in (cand.get("content") or {}).get("parts") or []:
                text = part.get("text")
                if isinstance(text, str) and text:
                    produced = True
                    yield text

            finish = cand.get("finishReason")
            if finish and finish not in ("STOP", "MAX_TOKENS") and not produced:
                raise FatalError(f"Gemini stopped early ({finish}). Try a different selection or model.")


# ------------------------------- OpenRouter ----------------------------------

def openrouter_validate(cfg: dict):
    o = cfg.get("openrouter") or {}
    if not effective_key(cfg, "openrouter"):
        return ("No OpenRouter API key found. Add one in Settings, or put "
                "OPENROUTER_API_KEY in a .env file.")
    if not o.get("model"):
        return "No OpenRouter model set."
    return None


def openrouter_stream(cfg: dict, system: str, user: str, stop=None):
    o = cfg["openrouter"]
    payload = {
        "model": o["model"],
        "stream": True,
        "temperature": 0.2,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
    }
    headers = {
        "Authorization": f"Bearer {effective_key(cfg, 'openrouter')}",
        "X-Title": "Rewrite Buddy",
    }

    try:
        response = _post("https://openrouter.ai/api/v1/chat/completions", headers, payload,
                         request_timeout(cfg))
    except urllib.error.HTTPError as err:
        _raise_http_error(err, "OpenRouter")
    except urllib.error.URLError as err:
        raise RetryableError(f"Could not reach OpenRouter: {err.reason}") from None

    with response:
        for event in _sse_events(response, stop):
            if event.get("error"):
                raise FatalError(str(event["error"].get("message", event["error"])))
            choices = event.get("choices") or []
            if not choices:
                continue
            piece = (choices[0].get("delta") or {}).get("content")
            if isinstance(piece, str) and piece:
                yield piece


# --------------------------------- Ollama ------------------------------------

def ollama_validate(cfg: dict):
    o = cfg.get("ollama") or {}
    if not o.get("endpoint"):
        return "No Ollama endpoint set."
    if not o.get("model"):
        return "No Ollama model set."
    return None


def ollama_stream(cfg: dict, system: str, user: str, stop=None):
    o = cfg["ollama"]
    base = o["endpoint"].rstrip("/")
    payload = {
        "model": o["model"],
        "stream": True,
        "options": {"temperature": 0.2},
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
    }

    try:
        response = _post(f"{base}/api/chat", {}, payload, request_timeout(cfg))
    except urllib.error.HTTPError as err:
        _raise_http_error(err, "Ollama")
    except urllib.error.URLError as err:
        raise RetryableError(
            f"Could not reach Ollama at {base}. Is it running? ({err.reason})"
        ) from None

    with response:
        for raw in response:
            if stop and stop():
                return
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("error"):
                raise FatalError(str(event["error"]))
            piece = (event.get("message") or {}).get("content")
            if isinstance(piece, str) and piece:
                yield piece
            if event.get("done"):
                return


PROVIDERS = {
    "gemini": {"label": "Google Gemini", "validate": gemini_validate, "stream": gemini_stream},
    "openrouter": {"label": "OpenRouter", "validate": openrouter_validate, "stream": openrouter_stream},
    "ollama": {"label": "Ollama", "validate": ollama_validate, "stream": ollama_stream},
}


def get_provider(provider_id: str):
    return PROVIDERS.get(provider_id)
