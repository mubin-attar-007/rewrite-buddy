"""Win32 plumbing: global hotkeys, clipboard, synthetic keystrokes, focus.

Everything here is ctypes against user32/kernel32 — no pywin32 dependency.
"""

from __future__ import annotations

import ctypes
import time
from ctypes import wintypes
from dataclasses import dataclass

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

# ------------------------------- constants ---------------------------------

MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_WIN = 0x0008
MOD_NOREPEAT = 0x4000

WM_HOTKEY = 0x0312
WM_QUIT = 0x0012

VK_CONTROL = 0x11
VK_MENU = 0x12      # Alt
VK_SHIFT = 0x10
VK_LWIN = 0x5B
VK_RWIN = 0x5C

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
INPUT_KEYBOARD = 1

MODIFIER_NAMES = {
    "ctrl": MOD_CONTROL, "control": MOD_CONTROL,
    "alt": MOD_ALT,
    "shift": MOD_SHIFT,
    "win": MOD_WIN, "super": MOD_WIN, "cmd": MOD_WIN,
}

# ------------------------------ prototypes ----------------------------------
# Without explicit restype, ctypes assumes c_int and TRUNCATES 64-bit handles,
# which silently breaks every clipboard and window call on 64-bit Python.

HGLOBAL = ctypes.c_void_p
LPVOID = ctypes.c_void_p
SIZE_T = ctypes.c_size_t

def _declare(fn, restype, *argtypes):
    fn.restype = restype
    fn.argtypes = list(argtypes)

_declare(user32.OpenClipboard, wintypes.BOOL, wintypes.HWND)
_declare(user32.CloseClipboard, wintypes.BOOL)
_declare(user32.EmptyClipboard, wintypes.BOOL)
_declare(user32.GetClipboardData, wintypes.HANDLE, wintypes.UINT)
_declare(user32.SetClipboardData, wintypes.HANDLE, wintypes.UINT, wintypes.HANDLE)
_declare(user32.GetClipboardSequenceNumber, wintypes.DWORD)

_declare(user32.RegisterHotKey, wintypes.BOOL, wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT)
_declare(user32.UnregisterHotKey, wintypes.BOOL, wintypes.HWND, ctypes.c_int)
_declare(user32.GetMessageW, ctypes.c_int, ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT)
_declare(user32.PostThreadMessageW, wintypes.BOOL, wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

_declare(user32.GetForegroundWindow, wintypes.HWND)
_declare(user32.SetForegroundWindow, wintypes.BOOL, wintypes.HWND)
_declare(user32.BringWindowToTop, wintypes.BOOL, wintypes.HWND)
_declare(user32.AllowSetForegroundWindow, wintypes.BOOL, wintypes.DWORD)
_declare(user32.GetWindowThreadProcessId, wintypes.DWORD, wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
_declare(user32.AttachThreadInput, wintypes.BOOL, wintypes.DWORD, wintypes.DWORD, wintypes.BOOL)
_declare(user32.GetWindowTextW, ctypes.c_int, wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
_declare(user32.GetWindowTextLengthW, ctypes.c_int, wintypes.HWND)
_declare(user32.GetCursorPos, wintypes.BOOL, ctypes.POINTER(wintypes.POINT))

_declare(kernel32.GlobalAlloc, HGLOBAL, wintypes.UINT, SIZE_T)
_declare(kernel32.GlobalLock, LPVOID, HGLOBAL)
_declare(kernel32.GlobalUnlock, wintypes.BOOL, HGLOBAL)
_declare(kernel32.GlobalFree, HGLOBAL, HGLOBAL)
_declare(kernel32.GetCurrentThreadId, wintypes.DWORD)

# ------------------------------ DPI awareness -------------------------------

def enable_dpi_awareness() -> None:
    """Stops tkinter rendering blurry on scaled displays."""
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)  # PROCESS_SYSTEM_DPI_AWARE
    except Exception:
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass

# -------------------------------- hotkeys -----------------------------------


# Keys that are not a letter, a digit or an F-key. The OEM codes are the
# positions on a US layout; on layouts that move them, Windows still reports
# the same code for the key in that position, which is what a hotkey wants.
NAMED_KEYS = {
    "space": 0x20,
    "enter": 0x0D, "return": 0x0D,
    "tab": 0x09,
    "backspace": 0x08, "back": 0x08,
    "period": 0xBE, ".": 0xBE,
    "comma": 0xBC, ",": 0xBC,
    "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28,
}

@dataclass(frozen=True)
class Hotkey:
    modifiers: int
    vk: int
    label: str

    @staticmethod
    def parse(spec: str) -> "Hotkey":
        """'Ctrl+Alt+K' -> Hotkey. Raises ValueError on anything unusable."""
        parts = [p.strip().lower() for p in str(spec).split("+") if p.strip()]
        if not parts:
            raise ValueError("Empty hotkey")

        mods = 0
        key = None
        for p in parts:
            if p in MODIFIER_NAMES:
                mods |= MODIFIER_NAMES[p]
            elif key is None:
                key = p
            else:
                raise ValueError(f"More than one non-modifier key in {spec!r}")

        if key is None:
            raise ValueError(f"No main key in {spec!r}")
        if mods == 0:
            raise ValueError("A global hotkey needs at least one modifier")

        if len(key) == 1 and (key.isalpha() or key.isdigit()):
            vk = ord(key.upper())
        elif key.startswith("f") and key[1:].isdigit() and 1 <= int(key[1:]) <= 24:
            vk = 0x70 + int(key[1:]) - 1
        elif key in NAMED_KEYS:
            vk = NAMED_KEYS[key]
        else:
            raise ValueError(f"Unsupported key {key!r}")

        order = [("ctrl", MOD_CONTROL), ("alt", MOD_ALT), ("shift", MOD_SHIFT), ("win", MOD_WIN)]
        # "Ctrl+Alt+ENTER" reads like shouting; a named key gets one capital.
        shown = key.upper() if len(key) == 1 else key.capitalize()
        label = "+".join(n.capitalize() for n, m in order if mods & m) + "+" + shown
        return Hotkey(mods | MOD_NOREPEAT, vk, label)


class HotkeyListener:
    """Owns a thread with a Win32 message loop. RegisterHotKey is thread-affine,
    so registration and the loop must happen on the same thread.

    The rewrite hotkey is the one that must work: if Windows refuses it there
    is nothing to run and the app says so. The extras -- the keys that walk
    the underlines -- are a convenience, so one of those being taken by
    another program is reported and stepped over rather than fatal.
    """

    def __init__(self, hotkey: Hotkey, on_press, extras=()):
        self.hotkey = hotkey
        self.on_press = on_press
        self.extras = list(extras)       # [(Hotkey, callback), ...]
        self.refused = []                # labels Windows would not give us
        self._thread_id = None
        self._ok = None          # None=pending, True=registered, False=failed
        self._error = None

    def run(self) -> None:
        """Blocks. Call on a dedicated thread."""
        self._thread_id = kernel32.GetCurrentThreadId()

        if not user32.RegisterHotKey(None, 1, self.hotkey.modifiers, self.hotkey.vk):
            err = ctypes.get_last_error()
            self._error = (
                f"Windows refused the hotkey {self.hotkey.label} "
                f"(error {err}). Another program is probably already using it."
            )
            self._ok = False
            return

        handlers = {1: self.on_press}
        taken = [1]
        for n, (extra, handler) in enumerate(self.extras, start=2):
            if user32.RegisterHotKey(None, n, extra.modifiers, extra.vk):
                handlers[n] = handler
                taken.append(n)
            else:
                self.refused.append(extra.label)

        self._ok = True
        msg = wintypes.MSG()
        try:
            while True:
                got = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if got in (0, -1):      # WM_QUIT or error
                    break
                if msg.message == WM_HOTKEY:
                    handler = handlers.get(int(msg.wParam))
                    if handler is None:
                        continue
                    try:
                        handler()
                    except Exception:
                        import traceback
                        traceback.print_exc()
        finally:
            for n in taken:
                user32.UnregisterHotKey(None, n)

    def wait_until_ready(self, timeout: float = 3.0) -> bool:
        deadline = time.time() + timeout
        while self._ok is None and time.time() < deadline:
            time.sleep(0.01)
        return bool(self._ok)

    @property
    def error(self):
        return self._error

    def stop(self) -> None:
        if self._thread_id:
            user32.PostThreadMessageW(self._thread_id, WM_QUIT, 0, 0)

# ------------------------------- clipboard ----------------------------------

def _open_clipboard(retries: int = 12) -> bool:
    """Another app can hold the clipboard; retry briefly instead of failing."""
    for _ in range(retries):
        if user32.OpenClipboard(None):
            return True
        time.sleep(0.02)
    return False


def clipboard_sequence() -> int:
    """Bumps whenever anything changes the clipboard. More reliable than
    comparing text, which cannot tell 'copied the same thing again' apart
    from 'copy did nothing'."""
    return int(user32.GetClipboardSequenceNumber())


def _read_clipboard_once() -> str | None:
    if not _open_clipboard():
        return None
    try:
        handle = user32.GetClipboardData(CF_UNICODETEXT)
        if not handle:
            return None
        ptr = kernel32.GlobalLock(handle)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(handle)
    finally:
        user32.CloseClipboard()


def get_clipboard_text(retries: int = 4) -> str | None:
    """Clipboard history tools and other monitors grab the clipboard for a few
    milliseconds after any change, which makes a single read flaky. Retry a
    little before concluding there is no text."""
    for attempt in range(retries):
        value = _read_clipboard_once()
        if value is not None:
            return value
        if attempt < retries - 1:
            time.sleep(0.02 * (attempt + 1))
    return None


def _write_clipboard_once(text: str) -> bool:
    if not _open_clipboard():
        return False
    try:
        # Fill the block BEFORE emptying the clipboard. EmptyClipboard first
        # would mean an allocation failure left the user with nothing at all
        # where they used to have their own text.
        data = ctypes.create_unicode_buffer(text)
        size = ctypes.sizeof(data)
        handle = kernel32.GlobalAlloc(GMEM_MOVEABLE, size)
        if not handle:
            return False
        ptr = kernel32.GlobalLock(handle)
        if not ptr:
            kernel32.GlobalFree(handle)
            return False
        ctypes.memmove(ptr, ctypes.byref(data), size)
        kernel32.GlobalUnlock(handle)
        user32.EmptyClipboard()
        # Ownership passes to the clipboard on success; do not free the handle.
        if not user32.SetClipboardData(CF_UNICODETEXT, handle):
            kernel32.GlobalFree(handle)
            return False
        return True
    finally:
        user32.CloseClipboard()


def set_clipboard_text(text: str, retries: int = 4) -> bool:
    for attempt in range(retries):
        if _write_clipboard_once(text):
            return True
        if attempt < retries - 1:
            time.sleep(0.02 * (attempt + 1))
    return False

# ------------------------------- SendInput ----------------------------------

ULONG_PTR = ctypes.c_ulonglong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_ulong


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class _INPUTunion(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("padding", ctypes.c_ubyte * 32)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTunion)]


def _key_event(vk: int, up: bool) -> INPUT:
    item = INPUT()
    item.type = INPUT_KEYBOARD
    item.ki = KEYBDINPUT(vk, 0, KEYEVENTF_KEYUP if up else 0, 0, 0)
    return item


_declare(user32.SendInput, wintypes.UINT, wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int)


def _send(events: list[INPUT]) -> int:
    if not events:
        return 0
    arr = (INPUT * len(events))(*events)
    return user32.SendInput(len(events), arr, ctypes.sizeof(INPUT))


def _unicode_event(unit: int, up: bool) -> INPUT:
    """One UTF-16 code unit, sent as a character rather than as a key.

    KEYEVENTF_UNICODE bypasses the keyboard layout entirely, so this types the
    same text whatever layout the user has -- which matters, because a fix we
    type has to be the fix we offered.
    """
    item = INPUT()
    item.type = INPUT_KEYBOARD
    item.ki = KEYBDINPUT(0, unit, KEYEVENTF_UNICODE | (KEYEVENTF_KEYUP if up else 0), 0, 0)
    return item


def type_text(text: str) -> bool:
    """Type `text` into whatever has focus. False means Windows refused.

    Used to replace a selection with a correction. Characters outside the
    basic plane are two UTF-16 code units and are sent as two events, which is
    what Windows expects -- an emoji sent as one lands as a question mark.

    This types into the FOREGROUND window. Every caller has to have checked
    which window that is first; nothing here can tell.
    """
    if not text:
        return True
    units = text.encode("utf-16-le")
    events = []
    for i in range(0, len(units), 2):
        unit = units[i] | (units[i + 1] << 8)
        events.append(_unicode_event(unit, up=False))
        events.append(_unicode_event(unit, up=True))
    # In chunks: a very long string in one call is more likely to come back
    # short, and a short count part-way through is impossible to undo.
    for start in range(0, len(events), 200):
        batch = events[start:start + 200]
        if _send(batch) != len(batch):
            return False
        time.sleep(0.004)
    return True


def release_modifiers() -> None:
    """The user is still holding the hotkey's modifiers when we fire. If Alt is
    down when we synthesise Ctrl+C the target app receives Ctrl+Alt+C, which is
    a different command. Force every modifier up first."""
    events = [_key_event(vk, up=True) for vk in (VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN, VK_CONTROL)]
    _send(events)
    time.sleep(0.03)


def send_ctrl(letter: str) -> bool:
    """Synthesise Ctrl+<letter>. False means Windows did not deliver it.

    SendInput returns how many events it inserted. A short count means another
    thread is holding input through BlockInput -- which is worth telling the
    user about, because it is transient and retrying works.

    It does NOT catch the elevation case. Microsoft is explicit that a UIPI
    block is silent: "neither GetLastError nor the return value will indicate
    the failure was caused by UIPI blocking". So an unelevated app sending
    keystrokes to an elevated window gets a full count and nothing happens.
    That shows up to the caller as a copy that never lands, and it is the copy
    timeout -- not this return value -- that has to explain it.
    """
    vk = ord(letter.upper())
    events = [
        _key_event(VK_CONTROL, up=False),
        _key_event(vk, up=False),
        _key_event(vk, up=True),
        _key_event(VK_CONTROL, up=True),
    ]
    return _send(events) == len(events)

# ----------------------------- foreground window -----------------------------

def get_foreground_window() -> int:
    return int(user32.GetForegroundWindow() or 0)


def window_title(hwnd: int) -> str:
    if not hwnd:
        return ""
    length = user32.GetWindowTextLengthW(wintypes.HWND(hwnd))
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(wintypes.HWND(hwnd), buf, length + 1)
    return buf.value


def focus_window(hwnd: int) -> bool:
    """Windows refuses SetForegroundWindow from a process that does not own the
    current foreground window. Attaching our input queue to the target's thread
    is the standard way around it."""
    if not hwnd:
        return False

    hwnd_t = wintypes.HWND(hwnd)
    try:
        user32.AllowSetForegroundWindow(-1)  # ASFW_ANY
    except Exception:
        pass

    if user32.SetForegroundWindow(hwnd_t):
        return True

    target_thread = user32.GetWindowThreadProcessId(hwnd_t, None)
    our_thread = kernel32.GetCurrentThreadId()
    if target_thread == our_thread:
        return False

    attached = user32.AttachThreadInput(our_thread, target_thread, True)
    try:
        user32.BringWindowToTop(hwnd_t)
        ok = bool(user32.SetForegroundWindow(hwnd_t))
    finally:
        if attached:
            user32.AttachThreadInput(our_thread, target_thread, False)
    return ok


GA_ROOT = 2

_declare(user32.GetAncestor, wintypes.HWND, wintypes.HWND, wintypes.UINT)


def root_window(hwnd: int) -> int:
    """Tk's winfo_id() gives an inner handle; the foreground window is the
    top-level frame above it."""
    if not hwnd:
        return 0
    return int(user32.GetAncestor(wintypes.HWND(hwnd), GA_ROOT) or hwnd)


def cursor_position() -> tuple[int, int]:
    pt = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    return int(pt.x), int(pt.y)


# ------------------------------- monitors -----------------------------------

MONITOR_DEFAULTTONEAREST = 2


class _RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


class _MONITORINFO(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", _RECT),
                ("rcWork", _RECT), ("dwFlags", wintypes.DWORD)]


_declare(user32.MonitorFromPoint, wintypes.HANDLE, wintypes.POINT, wintypes.DWORD)
_declare(user32.GetMonitorInfoW, wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(_MONITORINFO))


def work_area_at(x: int, y: int) -> tuple[int, int, int, int]:
    """Usable desktop bounds of the monitor under (x, y), excluding the taskbar.
    Using the primary monitor's size instead would misplace the panel whenever
    the cursor is on a second screen."""
    pt = wintypes.POINT(x, y)
    monitor = user32.MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST)
    info = _MONITORINFO()
    info.cbSize = ctypes.sizeof(_MONITORINFO)
    if monitor and user32.GetMonitorInfoW(monitor, ctypes.byref(info)):
        r = info.rcWork
        return int(r.left), int(r.top), int(r.right), int(r.bottom)
    return 0, 0, int(user32.GetSystemMetrics(0)), int(user32.GetSystemMetrics(1))


def is_dark_mode() -> bool:
    try:
        import winreg
        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        )
        with key:
            value, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
        return value == 0
    except Exception:
        return False


# --------------------------- process / window lookup -------------------------

WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
_declare(user32.EnumWindows, wintypes.BOOL, WNDENUMPROC, wintypes.LPARAM)
_declare(user32.IsWindowVisible, wintypes.BOOL, wintypes.HWND)


def window_pid(hwnd: int) -> int:
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(wintypes.HWND(hwnd), ctypes.byref(pid))
    return int(pid.value)


def foreground_pid() -> int:
    return window_pid(get_foreground_window())


def visible_windows_for_pid(pid: int) -> list[int]:
    """Top-level visible windows owned by a process, titled ones first.

    Used by the compatibility harness to confirm that the window about to
    receive synthetic keystrokes belongs to the process it just launched.
    """
    found: list[int] = []

    def callback(hwnd, _lparam):
        try:
            if user32.IsWindowVisible(hwnd) and window_pid(hwnd) == pid:
                found.append(int(hwnd))
        except Exception:
            pass
        return True

    user32.EnumWindows(WNDENUMPROC(callback), 0)
    found.sort(key=lambda h: (0 if window_title(h).strip() else 1))
    return found


def send_keys_ctrl(letters: str) -> None:
    for letter in letters:
        send_ctrl(letter)
        time.sleep(0.05)


_declare(user32.GetWindowRect, wintypes.BOOL, wintypes.HWND, ctypes.POINTER(_RECT))
_declare(user32.GetClassNameW, ctypes.c_int, wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)


def window_rect(hwnd: int) -> tuple[int, int, int, int]:
    r = _RECT()
    if hwnd and user32.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(r)):
        return int(r.left), int(r.top), int(r.right), int(r.bottom)
    return 0, 0, 0, 0


def window_area(hwnd: int) -> int:
    left, top, right, bottom = window_rect(hwnd)
    return max(0, right - left) * max(0, bottom - top)


def window_class(hwnd: int) -> str:
    buf = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(wintypes.HWND(hwnd), buf, 256)
    return buf.value
