"""Real-application compatibility harness.

Launches a fresh instance of each application, types a sentence into it, and
drives the EXACT mechanism the app uses — synthetic Ctrl+C to capture, synthetic
Ctrl+V to replace — then reads the text back to prove the replacement landed.

SAFETY, enforced before every keystroke batch:
  * only ever drives a process THIS script launched, matched by PID;
  * re-checks that the foreground window still belongs to that PID, and aborts
    that app's run otherwise, so a keystroke can never reach your own windows;
  * never touches an already-running instance of anything;
  * kills what it started, by PID, and discards all changes.

Applications deliberately NOT driven are listed at the end with the reason.

    python test_compat.py            # editors only (fast)
    python test_compat.py --all      # also Chrome / Edge / Firefox
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

import winapi

SAMPLE = "teh quick brown fox jumpd over teh lazy dog"
FIXED = "The quick brown fox jumped over the lazy dog."

results: list[tuple[str, str, str]] = []   # (app, status, detail)


def record(app, status, detail=""):
    results.append((app, status, detail))
    mark = {"PASS": "PASS", "FAIL": "FAIL", "SKIP": "SKIP", "N/A ": "N/A "}.get(status, status)
    print(f"  {mark}  {app}" + (f"  —  {detail}" if detail else ""))


# ------------------------------- primitives ---------------------------------


# Splash and progress windows appear before the real document window. WordPad,
# for instance, shows "Waiting for printer connection..." on a machine with no
# printer configured; focusing that instead of the document makes every
# keystroke vanish and looks exactly like an app incompatibility.
TRANSIENT_TITLES = (
    "waiting for", "opening", "starting", "loading", "please wait",
    "connecting", "preparing", "installing", "updating office",
)
DIALOG_CLASSES = {"#32770"}          # the standard Win32 dialog class


def looks_transient(hwnd: int) -> bool:
    title = winapi.window_title(hwnd).strip().lower()
    if any(title.startswith(t) or t in title for t in TRANSIENT_TITLES):
        return True
    if not title:
        return True
    return False


def score_window(hwnd: int, prefer: str | None) -> int:
    title = winapi.window_title(hwnd).strip()
    score = 0
    if prefer and prefer.lower() in title.lower():
        score += 1000
    if looks_transient(hwnd):
        score -= 2000
    if winapi.window_class(hwnd) in DIALOG_CLASSES:
        score -= 500
    score += min(winapi.window_area(hwnd) // 5000, 400)
    return score


def wait_for_window(pid: int, timeout: float, prefer: str | None = None) -> int:
    """Return the best candidate main window, waiting out splash screens."""
    deadline = time.time() + timeout
    best, best_score = 0, -10 ** 9

    while time.time() < deadline:
        for hwnd in winapi.visible_windows_for_pid(pid):
            s = score_window(hwnd, prefer)
            if s > best_score:
                best, best_score = hwnd, s
        # A real document window outscores every dialog; take it immediately.
        if best_score >= 0:
            return best
        time.sleep(0.3)

    return best


def dismiss_transients(pid: int, rounds: int = 3) -> None:
    """Close leftover splash/progress dialogs owned by our own process."""
    for _ in range(rounds):
        fg = winapi.get_foreground_window()
        if not fg or winapi.window_pid(fg) != pid or not looks_transient(fg):
            return
        winapi.release_modifiers()
        _send_escape()
        time.sleep(0.6)


def _send_escape():
    from winapi import INPUT, _key_event, _send
    VK_ESCAPE = 0x1B
    _send([_key_event(VK_ESCAPE, up=False), _key_event(VK_ESCAPE, up=True)])


def take_focus(hwnd: int, pid, tries: int = 6) -> bool:
    for _ in range(tries):
        winapi.focus_window(hwnd)
        time.sleep(0.35)
        try:
            guard(pid)
            return True
        except FocusLost:
            continue
    return False


class FocusLost(RuntimeError):
    pass


def guard(pid):
    """Hard gate. Nothing is typed unless the target still owns the foreground.

    `pid` is an int for a process we launched, or a string token that the
    target window's title must contain (used for browsers, whose windows
    belong to a process we did not start).
    """
    if isinstance(pid, str):
        if pid not in winapi.window_title(winapi.get_foreground_window()):
            raise FocusLost("foreground is not our test window")
        return
    if winapi.foreground_pid() != pid:
        raise FocusLost("foreground moved to another process")


def ctrl(pid: int, letter: str, pause: float = 0.25):
    guard(pid)
    winapi.release_modifiers()
    winapi.send_ctrl(letter)
    time.sleep(pause)


def put_text(pid: int, text: str, pause: float = 0.45):
    """Replace the document contents using the clipboard."""
    winapi.set_clipboard_text(text)
    ctrl(pid, "a")
    ctrl(pid, "v", pause)


def grab_text(pid: int, timeout: float = 2.5) -> str | None:
    """Select all and copy; return what reached the clipboard."""
    guard(pid)
    ctrl(pid, "a")
    before = winapi.clipboard_sequence()
    guard(pid)
    winapi.release_modifiers()
    winapi.send_ctrl("c")

    deadline = time.time() + timeout
    while time.time() < deadline:
        if winapi.clipboard_sequence() != before:
            time.sleep(0.12)
            return winapi.get_clipboard_text()
        time.sleep(0.05)
    return None


# -------------------------------- app specs ---------------------------------


@dataclass
class AppSpec:
    name: str
    argv: list[str]
    settle: float = 8.0
    pause: float = 0.45
    normalise: object = None            # callable(str) -> str
    group: str = "safe"
    note: str = ""
    files: list[Path] = field(default_factory=list)
    # Browsers spawn the real window from a launcher process, so the window
    # rarely belongs to the PID we started. Identify it by a unique title
    # instead, and close it with Ctrl+W instead of killing a shared process.
    match_title: str | None = None


def find_window_by_title(token: str) -> int:
    hits: list[int] = []

    def cb(hwnd, _l):
        try:
            if winapi.user32.IsWindowVisible(hwnd) and token in winapi.window_title(hwnd):
                hits.append(int(hwnd))
        except Exception:
            pass
        return True

    winapi.user32.EnumWindows(winapi.WNDENUMPROC(cb), 0)
    hits.sort(key=winapi.window_area, reverse=True)
    return hits[0] if hits else 0


def wait_for_title(token: str, timeout: float) -> int:
    deadline = time.time() + timeout
    while time.time() < deadline:
        hwnd = find_window_by_title(token)
        if hwnd:
            return hwnd
        time.sleep(0.4)
    return 0


def plain(s: str) -> str:
    return " ".join((s or "").split()).strip().rstrip("\x00")


def run_checks(spec: AppSpec, key) -> None:
    """Type, capture with Ctrl+C, replace with Ctrl+V, read back and compare."""
    norm = spec.normalise or plain

    put_text(key, SAMPLE, spec.pause)
    time.sleep(0.35)

    captured = grab_text(key)
    if captured is None:
        record(spec.name, "FAIL", "Ctrl+C produced nothing")
        return
    if norm(captured) != norm(SAMPLE):
        record(spec.name, "FAIL", f"captured {norm(captured)[:60]!r}")
        return

    winapi.set_clipboard_text(FIXED)
    ctrl(key, "v", spec.pause)
    time.sleep(0.35)

    after = grab_text(key)
    if after is None:
        record(spec.name, "FAIL", "could not read back after paste")
        return
    if norm(after) != norm(FIXED):
        record(spec.name, "FAIL", f"after paste got {norm(after)[:60]!r}")
        return

    record(spec.name, "PASS",
           "capture + replace verified" + (f"; {spec.note}" if spec.note else ""))


def exercise(spec: AppSpec, workdir: Path) -> None:
    """Launch, drive, verify, clean up."""
    exe = spec.argv[0]
    if not (Path(exe).exists() or shutil.which(exe)):
        record(spec.name, "SKIP", "not installed")
        return

    proc = None
    saved_clipboard = winapi.get_clipboard_text()
    try:
        proc = subprocess.Popen(spec.argv, cwd=str(workdir))

        if spec.match_title:
            hwnd = wait_for_title(spec.match_title, spec.settle)
            handle_key = spec.match_title
            if not hwnd:
                record(spec.name, "SKIP", "test page never appeared")
                return
            if not take_focus(hwnd, handle_key):
                record(spec.name, "SKIP", "could not take foreground focus safely")
                return
            time.sleep(0.8)
            run_checks(spec, handle_key)
            return

        prefer = spec.files[0].stem if spec.files else None
        hwnd = wait_for_window(proc.pid, spec.settle, prefer)

        if hwnd and looks_transient(hwnd):
            # Give a splash screen a chance to finish, then clear it.
            time.sleep(2.0)
            hwnd2 = wait_for_window(proc.pid, 6.0, prefer)
            if hwnd2 and not looks_transient(hwnd2):
                hwnd = hwnd2
            else:
                take_focus(hwnd, proc.pid, tries=2)
                dismiss_transients(proc.pid)
                hwnd = wait_for_window(proc.pid, 6.0, prefer) or hwnd

        if hwnd and looks_transient(hwnd):
            record(spec.name, "SKIP",
                   f"only a transient window appeared: {winapi.window_title(hwnd)!r}")
            return

        if not hwnd:
            # Office and browsers often hand off to an already-running process.
            record(spec.name, "SKIP", "no window from our PID (handed off to a running instance)")
            return

        if not take_focus(hwnd, proc.pid):
            record(spec.name, "SKIP", "could not take foreground focus safely")
            return

        time.sleep(0.6)
        run_checks(spec, proc.pid)

    except FocusLost as e:
        record(spec.name, "SKIP", str(e))
    except Exception as e:
        record(spec.name, "FAIL", f"{type(e).__name__}: {e}")
    finally:
        if spec.match_title:
            # Never force-kill a browser: it may hold the user's own tabs.
            try:
                hwnd = find_window_by_title(spec.match_title)
                if hwnd and take_focus(hwnd, spec.match_title, tries=3):
                    ctrl(spec.match_title, "w", 0.5)   # close only our tab
            except Exception:
                pass
        if proc and proc.poll() is None and not spec.match_title:
            try:
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                               capture_output=True, timeout=15)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if spec.match_title:
            deadline = time.time() + 8
            while time.time() < deadline and find_window_by_title(spec.match_title):
                time.sleep(0.4)
        time.sleep(0.6)
        if saved_clipboard is not None:
            winapi.set_clipboard_text(saved_clipboard)


# --------------------------------- main -------------------------------------


def build_specs(workdir: Path, groups: set[str]) -> list[AppSpec]:
    txt = workdir / "rb_test.txt"
    txt.write_text("placeholder\n", encoding="utf-8")
    rtf = workdir / "rb_test.rtf"
    rtf.write_text(r"{\rtf1\ansi placeholder}", encoding="ascii")

    # A random token in the title identifies our tab unambiguously, so a
    # keystroke can never reach one of the user's own browser windows.
    def make_page(label: str) -> tuple[Path, str]:
        tok = f"RBCOMPAT-{label}-" + uuid.uuid4().hex[:6].upper()
        path = workdir / f"rb_{label.lower()}.html"
        path.write_text(
            f"<!doctype html><meta charset=utf-8><title>{tok}</title>"
            "<body style='margin:0'>"
            "<textarea autofocus style='width:99vw;height:90vh;font:16px sans-serif'>"
            "placeholder</textarea>",
            encoding="utf-8",
        )
        return path, tok

    specs = [
        AppSpec("Notepad", ["notepad.exe", str(txt)], settle=6, files=[txt]),
        AppSpec("WordPad",
                [r"C:\Program Files\Windows NT\Accessories\wordpad.exe", str(rtf)],
                settle=14, files=[rtf]),
        AppSpec("Notepad++",
                [r"C:\Program Files\Notepad++\notepad++.exe",
                 "-multiInst", "-nosession", str(txt)],
                settle=10, files=[txt]),
    ]

    if "browsers" in groups:
        for name, exe in (
            ("Chrome", r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
            ("Edge", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        ):
            prof = workdir / f"{name.lower()}_profile"
            pg, tok = make_page(name)
            specs.append(AppSpec(
                name, [exe, f"--user-data-dir={prof}", "--no-first-run",
                       "--no-default-browser-check", "--new-window", pg.as_uri()],
                settle=25, pause=0.6, note="web textarea", match_title=tok))

        ff_profile = workdir / "ff_profile"
        ff_profile.mkdir(exist_ok=True)
        pg, tok = make_page("Firefox")
        specs.append(AppSpec(
            "Firefox", [r"C:\Program Files\Mozilla Firefox\firefox.exe",
                        "-profile", str(ff_profile), "-no-remote", "-new-window", pg.as_uri()],
            settle=30, pause=0.6, note="web textarea", match_title=tok))

    return specs


# Applications this harness refuses to automate, and why. Each would work fine
# for a human using the hotkey; the risk is in the AUTOMATION, not the app.
NOT_DRIVEN = [
    ("MS Word / Excel",
     "Office reuses one process per app, so a launch joins your running instance. "
     "The harness would type into your open document and then force-kill it, losing "
     "unsaved work. WordPad is driven instead as the rich-text stand-in."),
    ("MS Outlook",
     "opens your real mailbox; an automated keystroke could edit or send real mail"),
    ("Slack",
     "signed into your real workspace; a stray Enter could post a message to colleagues"),
    ("MS Teams", "same risk as Slack"),
    ("VS Code", "`code` attaches to your already-open window and would edit your real files"),
    ("Terminals (cmd, PowerShell, Windows Terminal)",
     "Ctrl+C is interrupt, not copy — the mechanism cannot work there by design"),
]


def main() -> int:
    args = set(sys.argv[1:])
    groups = {"safe"}
    if "--browsers" in args or "--all" in args:
        groups.add("browsers")


    print("\nRewrite Buddy — real application compatibility")
    print("=" * 64)
    print("Driving a fresh instance of each app with the real capture/replace")
    print("mechanism. Nothing is typed unless the target owns the foreground.\n")

    workdir = Path(tempfile.mkdtemp(prefix="rb_compat_"))
    try:
        for spec in build_specs(workdir, groups):
            exercise(spec, workdir)
            # Focus contention is environmental. Give a skipped/failed app one
            # clean retry before reporting it, so the result reflects the app.
            last = results[-1] if results else None
            if last and last[0] == spec.name and last[1] in ("SKIP", "FAIL") \
                    and "not installed" not in last[2]:
                results.pop()
                print(f"        (retrying {spec.name} after: {last[2][:50]})")
                time.sleep(2.0)
                exercise(spec, workdir)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    print("\nNot driven by this harness, on purpose:")
    for name, why in NOT_DRIVEN:
        print(f"  N/A   {name}  —  {why}")

    passes = sum(1 for _, s, _ in results if s == "PASS")
    fails = sum(1 for _, s, _ in results if s == "FAIL")
    skips = sum(1 for _, s, _ in results if s == "SKIP")
    print("\n" + "=" * 64)
    print(f"{passes} passed, {fails} failed, {skips} skipped")
    if "browsers" not in groups:
        print("Run with --all to include browsers.")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
