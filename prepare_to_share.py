"""Check this folder for secrets before you give it to someone else.

    python prepare_to_share.py            # report only
    python prepare_to_share.py --fix      # also move the files it found aside

Why this exists: .gitignore protects a git push, not a zip file, a USB stick,
a Slack upload or a shared drive. The desktop app reads its API key from a .env
in this folder, so the folder and the key travel together unless something
stops them. That something is this script.

It never prints a secret it finds -- only where it is. Printing the key to warn
you about the key would be its own leak, and terminal scrollback gets pasted
into chats.

Exit code 0 means nothing secret-shaped was found.
"""
from __future__ import annotations

import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent

# Directories with nothing of ours in them, and too many files to scan.
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist",
             "build", ".pytest_cache", ".mypy_cache", ".idea", ".vscode",
             "_shared_aside"}

# Files that are secrets by their very name, whatever is inside them.
SECRET_NAMES = {
    ".env", ".env.local", ".env.production", ".env.development",
    "credentials.json", "secrets.json", "service-account.json",
    "id_rsa", "id_ed25519", ".npmrc", ".pypirc", ".netrc",
}
SECRET_SUFFIXES = {".pem", ".pfx", ".p12", ".key", ".keystore", ".jks"}

# Never flag the templates that exist precisely to be shared.
ALLOW_NAMES = {".env.example", ".env.sample", ".env.template"}

# Only text worth reading. Anything else is scanned by name alone.
TEXT_SUFFIXES = {".py", ".js", ".mjs", ".cjs", ".json", ".md", ".txt", ".html",
                 ".css", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".bat",
                 ".ps1", ".sh", ".env", ".log", ""}

MAX_SCAN_BYTES = 2_000_000

# Key shapes, each with a name so the report says what kind of thing it is.
# A note on how loose these are on purpose. For a secret scanner the two errors
# are not symmetric: a false positive costs you reading one line of output, and
# a false negative costs you a published credential. So lengths are RANGES, not
# exact counts. The Google pattern was `{35}` -- the exact length of a real key
# -- and that silently missed a 37-character lookalike sitting in this repo's
# own test fixtures. An exact length is precision bought with recall, and recall
# is the only thing that matters here.
PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("Google API key", re.compile(r"\bAIza[0-9A-Za-z_\-]{30,60}")),
    ("Google API key", re.compile(r"\bAQ\.[A-Za-z0-9_\-]{20,}")),
    ("OpenRouter key", re.compile(r"\bsk-or-v1-[A-Za-z0-9]{32,}\b")),
    ("OpenAI-style key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_\-]{20,}\b")),
    ("Anthropic key", re.compile(r"\bsk-ant-[A-Za-z0-9_\-]{20,}\b")),
    ("GitHub token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}")),
    # Fine-grained PATs. `gh[pousr]_` does not match these: the prefix is the
    # whole word `github_pat_`. This machine has one of these on another
    # account, so the gap was not hypothetical.
    ("GitHub fine-grained token", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{40,}")),
    ("Slack token", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("Google OAuth token", re.compile(r"\bya29\.[A-Za-z0-9_\-]{20,}")),
    ("AWS access key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("private key block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    # A filled-in assignment: KEY=value, where value is long enough to be real.
    ("filled-in secret variable",
     re.compile(r"(?mi)^\s*[A-Z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD)"
                r"[A-Z0-9_]*\s*[:=]\s*[\"']?([A-Za-z0-9_\-./+]{16,})[\"']?\s*$")),
]

# Lines that look like a secret but are documentation or a test fixture.
DECOY = re.compile(
    r"(?i)\b(?:example|sample|placeholder|your[-_ ]?key|xxx+|<[^>]+>|"
    r"redacted|dummy|fake|test[-_]?key|AIza\.{3}|\.\.\.)\b")

# A file whose job is to hold key-shaped fixtures can say so, in its own first
# 40 lines. This exists because a scanner that always reports something is a
# scanner people stop reading -- and the one in this repo was reporting its own
# test fixtures forever. The declaration is deliberately weak: it suppresses
# key-SHAPED LINES only, it is reported out loud rather than applied silently,
# and it cannot exempt a file that is a credential by NAME. So it can quiet a
# fixture file; it cannot hide a .env.
DECLARE = "share-check: contains-test-fixtures"
DECLARE_SCAN_LINES = 40

# A real key is random. Long sequential runs mean somebody typed a fixture.
SEQUENTIAL = ("0123456789", "1234567890", "abcdefghij", "qwertyuiop",
              "aaaaaaaaaa", "0000000000")

# `token = self._stop_stream` is a variable, not a credential. A plain
# identifier or dotted attribute path is never a key, and flagging it trains
# people to ignore this script -- which is worse than not running it.
IDENTIFIERISH = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$")


def looks_synthetic(candidate: str) -> bool:
    low = candidate.lower()
    return any(run in low for run in SEQUENTIAL)


def is_text(path: Path) -> bool:
    return path.suffix.lower() in TEXT_SUFFIXES


def walk(root: Path):
    for path in sorted(root.rglob("*")):
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        if path.is_file():
            yield path


def scan() -> tuple[list[tuple[Path, str]], list[tuple[Path, int, str]], list[Path]]:
    """Return (files secret by name, lines that look like keys, files that
    declared themselves fixture holders)."""
    by_name: list[tuple[Path, str]] = []
    by_content: list[tuple[Path, int, str]] = []
    declared: list[Path] = []

    for path in walk(ROOT):
        name = path.name
        if name in ALLOW_NAMES:
            continue

        if name in SECRET_NAMES:
            by_name.append((path, "a file that holds credentials by convention"))
            continue
        if path.suffix.lower() in SECRET_SUFFIXES:
            by_name.append((path, f"a {path.suffix} key file"))
            continue

        if not is_text(path):
            continue
        try:
            if path.stat().st_size > MAX_SCAN_BYTES:
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        # This script's own patterns would match themselves.
        if path.resolve() == Path(__file__).resolve():
            continue

        lines = text.splitlines()
        if any(DECLARE in ln for ln in lines[:DECLARE_SCAN_LINES]):
            declared.append(path)
            continue

        for line_no, line in enumerate(lines, 1):
            if DECOY.search(line):
                continue
            for label, pattern in PATTERNS:
                found = pattern.search(line)
                if not found:
                    continue
                # Group 1 where a pattern captures the value, else the match.
                candidate = (found.group(1) if found.groups() else found.group(0))
                if looks_synthetic(candidate):
                    break
                if label == "filled-in secret variable" and IDENTIFIERISH.match(candidate):
                    break
                by_content.append((path, line_no, label))
                break

    return by_name, by_content, declared


def rel(path: Path) -> str:
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def main() -> int:
    fix = "--fix" in sys.argv
    by_name, by_content, declared = scan()

    print("Checking this folder for things you should not hand to someone else.")
    print(f"  {ROOT}\n")

    # Said out loud even on a clean run. A suppression you cannot see is a
    # suppression you cannot audit, and this one is opt-in per file.
    if declared:
        print("NOT SCANNED FOR KEY-SHAPED LINES, BY THEIR OWN DECLARATION")
        for path in declared:
            print(f"  {rel(path)}")
        print("  These files carry deliberate fake keys to test this scanner.")
        print("  Credential files are still reported by name regardless.\n")

    if not by_name and not by_content:
        print("Nothing secret-shaped found. This folder looks safe to share.\n")
        print("Two reminders either way:")
        print("  - The Chrome extension never stores your key in these files.")
        print("    It lives in your browser profile, so sharing this folder")
        print("    does not share the extension's key.")
        print("  - The desktop app also reads %APPDATA%\\RewriteBuddy\\config.json,")
        print("    which is outside this folder and is not shared with it.")
        return 0

    if by_name:
        print("FILES THAT ARE CREDENTIALS BY NAME")
        for path, why in by_name:
            print(f"  {rel(path)}")
            print(f"      {why}")
        print()

    if by_content:
        print("LINES THAT LOOK LIKE A REAL KEY")
        print("  (the value is deliberately not shown)")
        for path, line_no, label in by_content:
            print(f"  {rel(path)}:{line_no}  <- {label}")
        print()

    aside = ROOT / "_shared_aside"
    if fix:
        aside.mkdir(exist_ok=True)
        moved = 0
        for path, _ in by_name:
            target = aside / path.name
            try:
                shutil.move(str(path), str(target))
                print(f"  moved {rel(path)} -> {rel(target)}")
                moved += 1
            except OSError as exc:
                print(f"  COULD NOT MOVE {rel(path)}: {exc}")
        print(f"\nMoved {moved} file(s) into {rel(aside)}, which is skipped by this")
        print("script and ignored by git. Move them back when you are done sharing.")
        if by_content:
            print("\nThe flagged LINES were not touched: a key pasted into a source")
            print("file has to be removed by hand, and so does its history.")
        return 1

    print("WHAT TO DO")
    print("  Run  python prepare_to_share.py --fix  to move the named files aside,")
    print("  or delete them yourself, then copy the folder.")
    print()
    print("  If a key is pasted into a source file, remove it and rotate it:")
    print("  assume any key that has left your machine is burned.")
    print()
    print("  Giving someone the folder is not how they get a key anyway -- they")
    print("  should make their own. See 'Sharing this with someone else' in the README.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
