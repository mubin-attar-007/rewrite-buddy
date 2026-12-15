"""Running the extension's own checker, unchanged, inside the desktop app.

The alternative was to write a second checker in Python. That would have meant
two sets of rules, two dictionaries and two definitions of "is this a mistake",
drifting apart from the first commit — and the 1,448 tests the browser half
already has would have covered none of it. So the desktop app embeds a small
JavaScript engine and runs the real files from extension/content.

Duktape was chosen over V8 because the V8 build available for Python has no
Unicode tables, and checker.js matches words with /[\\p{L}\\p{M}]/u. Duktape and
Node were measured against each other on 600 real texts, including accented,
Cyrillic, Chinese and emoji ones: they agreed on every issue, every offset and
every suggestion, and on the dictionary size (275,114 words).

Nothing here is required for the app to run. If the engine is missing, live
underlining switches itself off and the hotkey rewrite — which never needed a
local checker — carries on exactly as before.
"""

from __future__ import annotations

import json
import re
import sys
import threading
from pathlib import Path

# The checking half of the extension, in dependency order. underline.js,
# badge.js and live.js are the browser's drawing and driving layer; Windows
# has its own in overlay.py and live.py.
SCRIPTS = ("rules.js", "phrases.js", "checker.js", "aiedits.js")
DICTIONARY = "dictionary.js"

# checker.js stops at 20,000 characters itself; matching that here means the
# desktop app and the extension give up at the same place.
MAX_TEXT = 20_000

# A shim, because the content scripts expect a browser's global object.
PRELUDE = "var window = globalThis; var self = globalThis;"


# --------------------------- counting characters ----------------------------
# JavaScript counts a string in UTF-16 code units, and so does Windows, and so
# therefore do the offsets in every issue and every text range. Python counts
# code points. The two agree until someone types an emoji, and then every
# offset after it is one too small -- which would put every later underline
# under the wrong word. These three functions are the only place that
# difference is allowed to exist.


def len16(text: str) -> int:
    """How long the checker thinks this text is."""
    return len(text.encode("utf-16-le")) // 2


def slice16(text: str, start: int, end: int) -> str:
    """text[start:end], counted the way the checker counts."""
    if start < 0 or end < start:
        return ""
    return text.encode("utf-16-le")[start * 2:end * 2].decode("utf-16-le", "ignore")


def common_prefix16(before: str, after: str) -> int:
    """How many code units the two strings share from the start."""
    a, b = before.encode("utf-16-le"), after.encode("utf-16-le")
    limit = min(len(a), len(b))
    i = 0
    while i + 1 < limit and a[i] == b[i] and a[i + 1] == b[i + 1]:
        i += 2
    return i // 2


def script_dirs() -> list[Path]:
    """Where the engine's JavaScript might be, best guess first.

    Frozen, build_exe.py bundles it under sys._MEIPASS/engine. From source it
    is read straight out of the extension, so there is exactly one copy in the
    repository and no chance of the two halves drifting.
    """
    here = Path(__file__).resolve().parent
    out = []
    bundled = getattr(sys, "_MEIPASS", None)
    if bundled:
        out.append(Path(bundled) / "engine")
    out.append(here.parent / "extension" / "content")
    out.append(here / "engine")
    return out


def _find(name: str) -> Path | None:
    for folder in script_dirs():
        candidate = folder / name
        if candidate.is_file():
            return candidate
    # The word list lives in a different folder of the extension.
    if name == DICTIONARY:
        here = Path(__file__).resolve().parent
        alt = here.parent / "extension" / "background" / DICTIONARY
        if alt.is_file():
            return alt
    return None


def _dictionary_source(raw: str) -> str:
    """Turn the word list from an ES module into plain globals.

    The extension loads it with an import; an embedded engine has no module
    loader, and rewriting two lines is cheaper and clearer than adding one.
    """
    raw = re.sub(r"\bexport\s+const\b", "var", raw)
    return re.sub(r"\bexport\s*\{[^}]*\}\s*;?", "", raw)


def available() -> tuple[bool, str]:
    """Can local checking work on this machine? Second item says why not."""
    try:
        import dukpy  # noqa: F401
    except Exception as exc:                        # noqa: BLE001
        return False, f"the JavaScript engine is not installed ({exc})"
    missing = [n for n in (*SCRIPTS, DICTIONARY) if _find(n) is None]
    if missing:
        return False, f"the engine files are missing: {', '.join(missing)}"
    return True, ""


class Engine:
    """The extension's checker, loaded once and called from any thread."""

    def __init__(self):
        self._ctx = None
        self._lock = threading.Lock()
        self._words = 0
        self._error = ""

    # -- state -------------------------------------------------------------

    @property
    def ready(self) -> bool:
        return self._ctx is not None and self._words > 0

    @property
    def words(self) -> int:
        return self._words

    @property
    def error(self) -> str:
        return self._error

    # -- loading -----------------------------------------------------------

    def load(self) -> bool:
        """Read the scripts and the word list in. Blocks for a few seconds.

        Call it from a worker thread: on Tk's thread the tray menu and the
        rewrite window would freeze while the dictionary loads.
        """
        ok, why = available()
        if not ok:
            self._error = why
            return False
        import dukpy
        try:
            ctx = dukpy.JSInterpreter()
            ctx.evaljs(PRELUDE)
            for name in SCRIPTS:
                ctx.evaljs(_find(name).read_text(encoding="utf-8"))
            raw = _find(DICTIONARY).read_text(encoding="utf-8")
            count = ctx.evaljs(
                _dictionary_source(raw)
                + "\nwindow.__rbChecker.loadDictionary(WORDS, WORD_COUNT)")
        except Exception as exc:                    # noqa: BLE001
            self._error = f"the checker would not load: {exc}"
            return False
        if not count:
            self._error = "the word list loaded but was empty"
            return False
        with self._lock:
            self._ctx = ctx
            self._words = int(count)
            self._error = ""
        return True

    def close(self) -> None:
        with self._lock:
            self._ctx = None
            self._words = 0

    # -- checking ----------------------------------------------------------

    def check(self, text: str, options: dict | None = None) -> list[dict]:
        """Every issue the extension would show for this text.

        Returns the same objects the browser half works with: type, start,
        end, text, message, replacements.
        """
        if not text or not text.strip():
            return []
        if len16(text) > MAX_TEXT:
            text = slice16(text, 0, MAX_TEXT)
        payload = json.dumps({"text": text, "options": options or {}})
        with self._lock:
            ctx = self._ctx
            if ctx is None:
                return []
            try:
                out = ctx.evaljs(
                    "(function (raw) {"
                    "  var input = JSON.parse(raw);"
                    "  return JSON.stringify("
                    "    window.__rbChecker.check(input.text, input.options));"
                    f"}})({json.dumps(payload)})")
            except Exception as exc:                # noqa: BLE001
                self._error = f"the checker failed: {exc}"
                return []
        if isinstance(out, bytes):
            out = out.decode("utf-8", "replace")
        try:
            issues = json.loads(out or "[]")
        except ValueError:
            return []
        return [i for i in issues if isinstance(i, dict) and _sane(i, len16(text))]


    # -- the model's half --------------------------------------------------

    def ai_prompt(self, text: str, options: dict | None = None) -> str:
        """The proofreading instruction, built by the shared JavaScript.

        It lives there rather than here so that the browser half and this one
        ask the model exactly the same thing; test_core.py already proves the
        rewrite prompts match byte for byte, and this is the same bargain.
        """
        return self._js("prompt", text, options or {}) or ""

    def ai_issues(self, original: str, corrected: str) -> list[dict]:
        """What the model changed, as issues in checker.js's own shape."""
        out = self._js("editsFrom", original, corrected)
        if not isinstance(out, list):
            return []
        limit = len16(original)
        return [i for i in out if isinstance(i, dict) and _sane(i, limit)]

    def ai_clean(self, reply: str, original: str) -> str | None:
        """The corrected text, pulled out of whatever the model sent back."""
        out = self._js("cleanReply", reply, original)
        return out if isinstance(out, str) and out else None

    def _js(self, fn: str, *args):
        payload = json.dumps(list(args))
        with self._lock:
            ctx = self._ctx
            if ctx is None:
                return None
            try:
                out = ctx.evaljs(
                    "(function (raw) {"
                    "  var a = JSON.parse(raw);"
                    f"  return JSON.stringify(window.__rbAiEdits.{fn}"
                    "    .apply(null, a));"
                    f"}})({json.dumps(payload)})")
            except Exception as exc:                # noqa: BLE001
                self._error = f"the model's edits could not be read: {exc}"
                return None
        if isinstance(out, bytes):
            out = out.decode("utf-8", "replace")
        try:
            return json.loads(out) if out else None
        except ValueError:
            return None


def _sane(issue: dict, length: int) -> bool:
    """Would this issue point at real characters? Length in code units.

    Anything else gets dropped rather than drawn, because an underline in the
    wrong place is worse than a missing one.
    """
    start, end = issue.get("start"), issue.get("end")
    return (isinstance(start, int) and isinstance(end, int)
            and 0 <= start < end <= length)
