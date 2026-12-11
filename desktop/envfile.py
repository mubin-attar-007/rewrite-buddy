"""Read a .env file without any dependency, and resolve API keys from it.

Key resolution order, highest priority first:
  1. config.json   (what the Settings window writes)
  2. process environment
  3. .env file beside the project

A .env is a developer convenience; the Settings window stays the path an
ordinary user takes. Values resolved here are never written back into
config.json, so the key keeps living in exactly one place.

Nothing in this module ever logs or returns a whole key except resolve_key
itself. Use mask() for anything a human or a log file will see.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# Variable names people actually use, in the order we trust them.
GEMINI_KEYS = ("GEMINI_API_KEY", "GOOGLE_GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_KEY")
OPENROUTER_KEYS = ("OPENROUTER_API_KEY", "OPEN_ROUTER_API_KEY", "OPENROUTER_KEY")


def app_dir() -> Path:
    """The folder a user would think of as "where the app is".

    Running from source that is this file's folder. Frozen into an exe it is
    emphatically NOT: PyInstaller unpacks a one-file build into a temporary
    directory and points __file__ at that, so `__file__`-relative paths look
    inside a folder that is deleted on exit. A .env the user dropped next to
    the exe would never be found, and the failure is silent -- the app would
    just report no key. sys.executable is the exe itself, which is the thing
    the user actually put somewhere.
    """
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def search_paths() -> list[Path]:
    here = app_dir()
    seen: list[Path] = []
    for path in (here / ".env", here.parent / ".env", Path.cwd() / ".env"):
        if path not in seen:
            seen.append(path)
    return seen


def parse_env_text(text: str) -> dict[str, str]:
    """Minimal but correct .env parsing: comments, `export `, quotes, blanks."""
    out: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        name, value = line.split("=", 1)
        name = name.strip()
        if not name:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        else:
            # Strip a trailing inline comment, but only on unquoted values.
            hash_at = value.find(" #")
            if hash_at != -1:
                value = value[:hash_at].rstrip()
        out[name] = value
    return out


def load_env_file() -> dict[str, str]:
    for path in search_paths():
        try:
            if path.is_file():
                return parse_env_text(path.read_text(encoding="utf-8-sig"))
        except OSError:
            continue
    return {}


def found_env_path() -> Path | None:
    for path in search_paths():
        try:
            if path.is_file():
                return path
        except OSError:
            continue
    return None


def _first(mapping, names) -> tuple[str, str | None]:
    for name in names:
        value = (mapping.get(name) or "").strip()
        if value:
            return value, name
    return "", None


def resolve_key(provider: str, cfg_value: str) -> tuple[str, str]:
    """Return (key, source). `source` is safe to display; it never holds a key."""
    if (cfg_value or "").strip():
        return cfg_value.strip(), "settings"

    names = GEMINI_KEYS if provider == "gemini" else OPENROUTER_KEYS

    value, name = _first(os.environ, names)
    if value:
        return value, f"environment ({name})"

    value, name = _first(load_env_file(), names)
    if value:
        path = found_env_path()
        return value, f"{path.name if path else '.env'} ({name})"

    return "", "not set"


def mask(key: str) -> str:
    """For logs and UI. Never shows a whole key."""
    if not key:
        return "(none)"
    if len(key) <= 8:
        return "*" * len(key)
    # ASCII on purpose. This string ends up in logs and in --doctor output,
    # which get piped and redirected into whatever encoding the shell picked;
    # a mangled character in the one line that proves which key is in use is
    # the last place to be clever about typography.
    return f"{key[:4]}...{key[-4:]} ({len(key)} chars)"
