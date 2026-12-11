"""The shipped exe, driven through the real global hotkey. NOT in run_tests.py.

This is the only test that exercises the product a user actually installs:
dist/RewriteBuddy.exe, already running in the tray, reached by pressing the
hotkey it is actually configured with -- Ctrl+Alt+K unless Settings says
otherwise -- on a selection in another application. Everything else tests the
source, in-process, with the Win32 calls stubbed or scoped to a window of its
own. That leaves a real gap -- a PyInstaller build can differ from the source
in ways no unit test can see -- and this closes it.

It is deliberately manual, for two reasons:

  - It needs the app running in the tray, which run_tests.py has no business
    starting or stopping.
  - It types into a live window. A synthetic keystroke lands wherever Windows
    focus actually is, so every keystroke here is preceded by a check that the
    foreground window is this test's own Notepad, by a unique title, and the
    run ABORTS rather than risk typing into whatever the user is doing. It has
    already done exactly that once, when a meeting window took focus.

It also costs one real model request, so it needs a working API key.

    cd desktop
    start dist\\RewriteBuddy.exe        (or run it however you normally do)
    python test_exe_smoke.py

What it proves that nothing else does:

  1. The hotkey registered by the packaged exe really fires from another app.
  2. The panel appears and takes focus.
  3. Esc hands the clipboard back -- the fix for the app quietly eating
     whatever you had copied, verified on the binary rather than the source.
  4. Ctrl+Enter puts the rewrite into the live window, and hands the clipboard
     back after the paste too.
"""
import os
import random
import string
import subprocess
import sys
import tempfile
import time

import core
import winapi

TOKEN = "RBSmoke" + "".join(random.choices(string.ascii_uppercase, k=6))
DOC = os.path.join(tempfile.gettempdir(), TOKEN + ".txt")
SENTINEL = "CLIPBOARD SENTINEL " + TOKEN
TYPO = "teh cat sat on teh mat"
EXPECTED = "the cat sat on the mat"

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


def ours() -> bool:
    return TOKEN in (winapi.window_title(winapi.get_foreground_window()) or "")


def guard():
    """Refuse to send a keystroke unless our own Notepad will receive it."""
    if ours():
        return
    front = winapi.window_title(winapi.get_foreground_window())
    if winapi.foreground_pid() in pids:
        # The rewrite panel is overrideredirect, so it has no title to match
        # and would otherwise be reported as "the desktop holds focus" -- which
        # sends the reader looking for a Windows problem that is not there.
        raise SystemExit(
            "  ABORT  Rewrite Buddy's own window has the foreground, not this "
            "test's Notepad. Close the panel and run this again.")
    if front in ("Program Manager", "", None):
        # Nothing is really in front, and Windows refuses SetForegroundWindow
        # to a process that is not already there -- the same foreground lock
        # that makes two checks in test_e2e.py skip. It is not a fault in the
        # app: _paste checks for exactly this and leaves the rewrite on the
        # clipboard rather than typing into the wrong window.
        raise SystemExit(
            "  ABORT  Windows will not bring any window to the front right now "
            f"(the desktop holds focus: {front!r}).\n"
            "         Click on an ordinary application window first, then run "
            "this again.")
    raise SystemExit(
        f"  ABORT  foreground is {front!r}, not this test's Notepad. "
        "Nothing was typed.")


def guard_panel(pids):
    """The same refusal for the keystrokes aimed at the rewrite panel.

    The panel is overrideredirect, so it has no title to match -- it has to be
    identified by the process that owns it. Esc is harmless almost anywhere;
    Ctrl+Enter is not. It sends the message in Teams, Slack and Outlook, and it
    is sent seven seconds after the panel opened, which is plenty of time for a
    notification to take the foreground. Without this the test would do the
    exact thing its docstring says it aborts rather than risk.
    """
    pid = winapi.foreground_pid()
    if pid not in pids:
        raise SystemExit(
            "  ABORT  the rewrite panel lost focus to "
            f"{winapi.window_title(winapi.get_foreground_window())!r} (pid {pid}). "
            "Nothing was typed.")


try:
    HOTKEY = winapi.Hotkey.parse(core.load_config()["hotkey"])
except ValueError as e:
    # Hotkey.parse raises a bare ValueError, and at module scope that is a
    # traceback rather than something a reader can act on.
    raise SystemExit(
        f"  ABORT  the saved hotkey cannot be parsed ({e}). Fix it in "
        "Settings, or delete it from config.json to get Ctrl+Alt+K back.")

MODIFIER_KEYS = [
    (winapi.MOD_CONTROL, winapi.VK_CONTROL),
    (winapi.MOD_ALT, winapi.VK_MENU),
    (winapi.MOD_SHIFT, winapi.VK_SHIFT),
    (winapi.MOD_WIN, winapi.VK_LWIN),
]


def send_hotkey():
    """The hotkey the running app is actually configured with, not Ctrl+Alt+K.

    Someone who changed it in Settings would otherwise watch this test press a
    combination nothing is listening for and report that the hotkey is broken.
    """
    ev = winapi._key_event
    held = [vk for bit, vk in MODIFIER_KEYS if HOTKEY.modifiers & bit]
    seq = [ev(vk, up=False) for vk in held]
    seq += [ev(HOTKEY.vk, up=False), ev(HOTKEY.vk, up=True)]
    seq += [ev(vk, up=True) for vk in reversed(held)]
    winapi._send(seq)


def send_key(vk: int, ctrl: bool = False):
    ev = winapi._key_event
    seq = [ev(winapi.VK_CONTROL, up=False)] if ctrl else []
    seq += [ev(vk, up=False), ev(vk, up=True)]
    if ctrl:
        seq.append(ev(winapi.VK_CONTROL, up=True))
    winapi._send(seq)


VK_ESCAPE = 0x1B
VK_RETURN = 0x0D


def app_pids() -> list[int]:
    out = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "(Get-Process -Name RewriteBuddy -ErrorAction SilentlyContinue).Id"],
        capture_output=True, text=True)
    return [int(p) for p in out.stdout.split()]


def wait_for_panel(pid: int, before: set, timeout: float = 5.0) -> set:
    end = time.time() + timeout
    while time.time() < end:
        new = set(winapi.visible_windows_for_pid(pid)) - before
        if new:
            return new
        time.sleep(0.15)
    return set()


def document_is_selectable(timeout: float = 6.0) -> bool:
    """Notepad can show its titled window a moment before the text is in it.

    Ctrl+A on an empty buffer selects nothing, the hotkey then captures
    nothing, and the app says "Nothing was copied" -- a confusing failure that
    is not the app's fault. Rather than sleep a guessed two seconds, prove the
    document is there using the same two keystrokes the rest of the test
    relies on, and keep every one of them behind guard().
    """
    end = time.time() + timeout
    while time.time() < end:
        guard()
        winapi.release_modifiers()
        send_key(ord("A"), ctrl=True)
        time.sleep(0.2)
        guard()
        send_key(ord("C"), ctrl=True)
        time.sleep(0.3)
        if (winapi.get_clipboard_text() or "").strip() == TYPO:
            return True
        time.sleep(0.4)
    return False


def refocus_notepad(pid: int) -> bool:
    for hwnd in winapi.visible_windows_for_pid(pid):
        winapi.focus_window(hwnd)
        time.sleep(0.3)
        if ours():
            return True
    return False


pids = app_pids()
if not pids:
    raise SystemExit(
        "RewriteBuddy.exe is not running. Start dist\\RewriteBuddy.exe first -- "
        "this test drives the tray app, it does not launch it.")
# A one-file PyInstaller build is two processes: the bootloader and the real
# app. Which one owns the windows is not ours to assume.
print(f"\nRewriteBuddy processes: {pids}; hotkey {HOTKEY.label}")

real_clipboard = winapi.get_clipboard_text()
with open(DOC, "w", encoding="utf-8") as fh:
    fh.write(TYPO)
notepad = subprocess.Popen(["notepad.exe", DOC])

try:
    # Do not assume it takes the foreground in any fixed time: the tray app
    # launching a moment ago, or its "Running" notification, can hold focus --
    # and then the guard aborts a run that was fine. Windows also refuses
    # SetForegroundWindow to a process that is not already in front, so this
    # can genuinely fail; it has to abort rather than type somewhere else.
    deadline = time.time() + 8.0
    while time.time() < deadline and not ours():
        refocus_notepad(notepad.pid)
        time.sleep(0.3)
    # guard() aborts with an explanation; a refusal is not a failed check, so
    # it must not be recorded as one.
    guard()
    check("this test's own Notepad window is foreground", True)
    if not document_is_selectable():
        raise SystemExit(
            "  ABORT  Notepad never showed the test document, so Ctrl+A would "
            "select an empty buffer. Nothing further typed.")
    check("Notepad has the document loaded and selectable", True)

    before = {pid: set(winapi.visible_windows_for_pid(pid)) for pid in pids}

    print("\n1. hotkey, then Esc: the clipboard comes back")
    winapi.set_clipboard_text(SENTINEL)
    guard()
    winapi.release_modifiers()
    send_key(ord("A"), ctrl=True)           # select all
    time.sleep(0.25)
    guard()
    send_hotkey()

    panel, owner = set(), pids[0]
    for pid in pids:
        panel = wait_for_panel(pid, before[pid], timeout=4.0)
        if panel:
            owner = pid
            break
    check("the hotkey opened the rewrite panel", bool(panel))
    if not panel:
        raise SystemExit("  ABORT  the hotkey opened nothing. Nothing further typed.")

    time.sleep(0.6)
    guard_panel(pids)
    check("the panel took focus, so Esc and Ctrl+Enter will reach it", True)
    send_key(VK_ESCAPE)
    time.sleep(1.2)
    check("the panel closed", not (set(winapi.visible_windows_for_pid(owner)) & panel))
    back = winapi.get_clipboard_text()
    check("the clipboard holds what it held before the hotkey", back == SENTINEL,
          repr((back or "")[:60]))

    print("\n2. hotkey, then Ctrl+Enter: the rewrite lands in the live window")
    winapi.set_clipboard_text(SENTINEL)
    check("Notepad can be brought back to the front", refocus_notepad(notepad.pid))
    guard()
    winapi.release_modifiers()
    send_key(ord("A"), ctrl=True)
    time.sleep(0.25)
    guard()
    send_hotkey()

    panel2 = wait_for_panel(owner, before[owner], timeout=5.0)
    check("the panel opened again", bool(panel2))
    if not panel2:
        raise SystemExit("  ABORT  the second hotkey opened nothing.")

    print("  waiting for the model...")
    time.sleep(7.0)
    # Seven seconds is long enough for a notification to steal the foreground,
    # and Ctrl+Enter sends the message in every chat app there is.
    guard_panel(pids)
    send_key(VK_RETURN, ctrl=True)          # Ctrl+Enter = Replace
    time.sleep(2.5)

    after = winapi.get_clipboard_text()
    check("the clipboard was handed back after the paste too", after == SENTINEL,
          repr((after or "")[:60]))

    # Read the document back out of the live window.
    check("Notepad is in front again to be read", refocus_notepad(notepad.pid))
    guard()
    winapi.release_modifiers()
    send_key(ord("A"), ctrl=True)
    time.sleep(0.2)
    seq = winapi.clipboard_sequence()
    guard()
    send_key(ord("C"), ctrl=True)
    end = time.time() + 2.0
    while time.time() < end and winapi.clipboard_sequence() == seq:
        time.sleep(0.05)
    time.sleep(0.2)
    doc = winapi.get_clipboard_text() or ""
    print(f"  document now: {doc!r}")
    check("the typos were corrected in the live window", EXPECTED in doc.lower(),
          repr(doc[:80]))
    check("and it is not the original any more", doc.strip() != TYPO, repr(doc[:80]))
finally:
    subprocess.run(["taskkill", "/PID", str(notepad.pid), "/F"], capture_output=True)
    time.sleep(0.5)
    if real_clipboard is not None:
        winapi.set_clipboard_text(real_clipboard)
    # taskkill returns before Windows has released the file handle, so a single
    # attempt loses the race and leaves the scratch file in %TEMP% for good.
    for _ in range(20):
        try:
            os.remove(DOC)
            break
        except FileNotFoundError:
            break
        except OSError:
            time.sleep(0.25)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
