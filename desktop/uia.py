"""Reading the text of other applications through UI Automation.

This is what makes live underlining possible at all: to mark a misspelling in
Word or Chrome we have to know what the text is and where each word sits on
screen, without touching the clipboard and without the user selecting anything.

Raw ctypes rather than comtypes, for the same reason winapi.py is raw ctypes:
comtypes generates interface code at import time, which a one-file PyInstaller
build cannot do. The vtable indices below were read out of UIAutomationCore's
own type library, not copied from documentation — a wrong index here is a
crash, not a wrong answer, so they are listed next to the method names.

Two things cost real time and are deliberately bounded:
  * resolving the focused document (Word hides it under a ribbon full of
    decoy text boxes), which is cached per window, and
  * GetBoundingRectangles, which is asked only for the handful of ranges that
    actually have an issue in them.

Everything here blocks on the other application, sometimes for seconds if it
is busy. Call it from a worker thread, never from the Tk thread.
"""

from __future__ import annotations

import bisect
import ctypes
from ctypes import wintypes

from jsengine import len16

ole32 = ctypes.WinDLL("ole32", use_last_error=True)
oleaut32 = ctypes.WinDLL("oleaut32", use_last_error=True)

# ------------------------------- constants ---------------------------------

# CUIAutomation8, NOT CUIAutomation. With the older class a plain Win32 edit
# control comes back as an Edit with no text pattern at all; with this one the
# same control is a Document that supports it. Microsoft documents the
# difference; this cost an afternoon to find.
CLSID_CUIAUTOMATION8 = "{E22AD333-B25F-460C-83D0-0581107395C9}"
IID_IUIAUTOMATION = "{30CBE57D-D9D0-452A-AB13-7AC5AC4825EE}"
IID_TEXT_PATTERN = "{32EBA289-3583-42C9-9C59-3B6D9A1E9B6A}"
IID_TEXT_PATTERN2 = "{506A921A-FCC9-409F-B23B-37EB74106872}"

CLSCTX_INPROC_SERVER = 1
COINIT_MULTITHREADED = 0x0

UIA_TEXT_PATTERN = 10014
UIA_TEXT_PATTERN2 = 10024

PROP_BOUNDING_RECTANGLE = 30001
PROP_CONTROL_TYPE = 30003
PROP_NAME = 30005
PROP_CLASS_NAME = 30012
PROP_NATIVE_WINDOW_HANDLE = 30020
PROP_IS_TEXT_PATTERN_AVAILABLE = 30040
PROP_IS_PASSWORD = 30019
PROP_VALUE_IS_READ_ONLY = 30046
PROP_IS_ENABLED = 30010

TREESCOPE_DESCENDANTS = 4

TEXTUNIT_CHARACTER = 0

ENDPOINT_START = 0
ENDPOINT_END = 1

VT_BOOL = 11
VT_I4 = 3
VT_BSTR = 8
VT_R8 = 5
VT_ARRAY = 0x2000

# How far down a window we will look for the real document, and how many
# candidates we will read before picking one. Word's ribbon alone offers two.
MAX_CANDIDATES = 24
# Past this, mapping every issue to a rectangle costs more than it is worth,
# and no one is proof-reading a novel in a single text box.
MAX_TEXT = 200_000

# ------------------------------ plumbing ------------------------------------


class _GUID(ctypes.Structure):
    _fields_ = [("d1", ctypes.c_ulong), ("d2", ctypes.c_ushort),
                ("d3", ctypes.c_ushort), ("d4", ctypes.c_ubyte * 8)]


class _VARIANT_UNION(ctypes.Union):
    # The real union holds a DECIMAL, so it is 16 bytes wide on x64. Get this
    # wrong and the callee writes past the end of our struct.
    _fields_ = [("llVal", ctypes.c_longlong), ("ptr", ctypes.c_void_p),
                ("dblVal", ctypes.c_double), ("boolVal", ctypes.c_short),
                ("lVal", ctypes.c_long), ("_pad", ctypes.c_byte * 16)]


class VARIANT(ctypes.Structure):
    _fields_ = [("vt", ctypes.c_ushort), ("r1", ctypes.c_ushort),
                ("r2", ctypes.c_ushort), ("r3", ctypes.c_ushort),
                ("u", _VARIANT_UNION)]


class _SAFEARRAYBOUND(ctypes.Structure):
    _fields_ = [("cElements", ctypes.c_ulong), ("lLbound", ctypes.c_long)]


class SAFEARRAY(ctypes.Structure):
    _fields_ = [("cDims", ctypes.c_ushort), ("fFeatures", ctypes.c_ushort),
                ("cbElements", ctypes.c_ulong), ("cLocks", ctypes.c_ulong),
                ("pvData", ctypes.c_void_p),
                ("rgsabound", _SAFEARRAYBOUND * 1)]


# Declared as a plain long, not ctypes.HRESULT: ctypes turns a failed HRESULT
# into an OSError, and here a failure ("this control has no caret", "that range
# is off screen") is an expected answer rather than an error.
def _declare(fn, restype, *argtypes):
    fn.restype = restype
    fn.argtypes = list(argtypes)


_declare(ole32.CoInitializeEx, ctypes.c_long, ctypes.c_void_p, ctypes.c_ulong)
_declare(ole32.CoUninitialize, None)
_declare(ole32.CLSIDFromString, ctypes.c_long, wintypes.LPCWSTR,
         ctypes.POINTER(_GUID))
_declare(ole32.CoCreateInstance, ctypes.c_long, ctypes.POINTER(_GUID),
         ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(_GUID),
         ctypes.POINTER(ctypes.c_void_p))
_declare(oleaut32.SysFreeString, None, ctypes.c_void_p)
_declare(oleaut32.SysStringLen, ctypes.c_uint, ctypes.c_void_p)
_declare(oleaut32.VariantClear, ctypes.c_long, ctypes.POINTER(VARIANT))
_declare(oleaut32.SafeArrayGetLBound, ctypes.c_long,
         ctypes.POINTER(SAFEARRAY), ctypes.c_uint, ctypes.POINTER(ctypes.c_long))
_declare(oleaut32.SafeArrayGetUBound, ctypes.c_long,
         ctypes.POINTER(SAFEARRAY), ctypes.c_uint, ctypes.POINTER(ctypes.c_long))
_declare(oleaut32.SafeArrayAccessData, ctypes.c_long,
         ctypes.POINTER(SAFEARRAY), ctypes.POINTER(ctypes.c_void_p))
_declare(oleaut32.SafeArrayUnaccessData, ctypes.c_long,
         ctypes.POINTER(SAFEARRAY))
_declare(oleaut32.SafeArrayDestroy, ctypes.c_long, ctypes.POINTER(SAFEARRAY))


class UiaError(RuntimeError):
    """A COM call failed. Expected often enough to be ordinary control flow."""


def _guid(text: str) -> _GUID:
    out = _GUID()
    if ole32.CLSIDFromString(text, ctypes.byref(out)) != 0:
        raise UiaError(f"bad guid {text}")
    return out


def _method(ptr, index, restype, *argtypes):
    """Bind vtable slot `index` of the object `ptr` points at."""
    vtable = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))[0]
    slot = ctypes.cast(vtable, ctypes.POINTER(ctypes.c_void_p))[index]
    proto = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)
    return proto(slot)


def _call(ptr, index, *args, argtypes=(), restype=ctypes.c_long):
    if not ptr:
        raise UiaError("null interface pointer")
    fn = _method(ptr, index, restype, *argtypes)
    return fn(ptr, *args)


def _release(ptr) -> None:
    if ptr:
        try:
            _call(ptr, 2, restype=ctypes.c_ulong)
        except OSError:
            pass


def _query(ptr, iid: str):
    out = ctypes.c_void_p()
    guid = _guid(iid)
    hr = _call(ptr, 0, ctypes.byref(guid), ctypes.byref(out),
               argtypes=(ctypes.POINTER(_GUID), ctypes.POINTER(ctypes.c_void_p)))
    if hr != 0 or not out:
        return None
    return out


def _bstr(value) -> str:
    """Read and free a BSTR that a COM call handed us."""
    if not value:
        return ""
    try:
        length = oleaut32.SysStringLen(value)
        return ctypes.wstring_at(value, length)
    finally:
        oleaut32.SysFreeString(value)


def _variant_bool(flag: bool) -> VARIANT:
    v = VARIANT()
    v.vt = VT_BOOL
    v.u.boolVal = -1 if flag else 0
    return v


def _plain(v: VARIANT):
    """Pull a Python value out of a VARIANT, then clear it."""
    try:
        if v.vt == VT_BSTR:
            ptr = v.u.ptr
            if not ptr:
                return ""
            return ctypes.wstring_at(ptr, oleaut32.SysStringLen(ptr))
        if v.vt == VT_I4:
            return int(v.u.lVal)
        if v.vt == VT_BOOL:
            return v.u.boolVal != 0
        if v.vt == VT_R8:
            return float(v.u.dblVal)
        if v.vt == (VT_ARRAY | VT_R8):
            # VariantClear below destroys the array, so only copy it out here.
            return _doubles(v.u.ptr, destroy=False)
        return None
    finally:
        oleaut32.VariantClear(ctypes.byref(v))


def _doubles(array_ptr, destroy: bool = True) -> list[float]:
    """Copy a SAFEARRAY of doubles out, and destroy it unless told not to."""
    if not array_ptr:
        return []
    psa = ctypes.cast(array_ptr, ctypes.POINTER(SAFEARRAY))
    try:
        lo, hi = ctypes.c_long(), ctypes.c_long()
        if oleaut32.SafeArrayGetLBound(psa, 1, ctypes.byref(lo)) != 0:
            return []
        if oleaut32.SafeArrayGetUBound(psa, 1, ctypes.byref(hi)) != 0:
            return []
        count = hi.value - lo.value + 1
        if count <= 0:
            return []
        data = ctypes.c_void_p()
        if oleaut32.SafeArrayAccessData(psa, ctypes.byref(data)) != 0:
            return []
        try:
            buf = ctypes.cast(data, ctypes.POINTER(ctypes.c_double))
            return [float(buf[i]) for i in range(count)]
        finally:
            oleaut32.SafeArrayUnaccessData(psa)
    finally:
        if destroy:
            oleaut32.SafeArrayDestroy(psa)


def normalise_newlines(text: str) -> str:
    r"""Collapse line endings to a single \n each.

    This is not cosmetic. Notepad hands back "\r\n" but counts that pair as ONE
    character when a text range is moved; Word hands back a bare "\r"; a
    browser hands back "\n". Collapsing to one character per break is therefore
    the accounting that matches most providers — and for the ones it does not
    match, every range is checked by reading its text back before anything is
    drawn, so a wrong offset shows up as "no underline" rather than as an
    underline under the wrong word.
    """
    if "\r" not in text:
        return text
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _break_indexes(raw: str) -> list[int]:
    """Where, in the collapsed string, a two-character break used to be.

    Needed only to undo the collapse for a provider that really does count
    "\r\n" as two characters.
    """
    out: list[int] = []
    collapsed = 0
    i = 0
    while i < len(raw):
        if raw.startswith("\r\n", i):
            out.append(collapsed)
            collapsed += 1
            i += 2
            continue
        collapsed += 1
        i += 1
    return out


class TextDocument:
    """One editable text surface in another application."""

    def __init__(self, element, pattern, hwnd: int, class_name: str,
                 control_type: int):
        self._element = element
        self._pattern = pattern
        self._pattern2 = _query(pattern, IID_TEXT_PATTERN2)
        self.hwnd = hwnd
        self.class_name = class_name
        self.control_type = control_type
        # Set the first time a range reads back correctly: 1 if this provider
        # counts a line break as one character, 2 if it counts two.
        self._break_cost: int | None = None
        self._breaks: list[int] = []

    # -- lifetime ----------------------------------------------------------

    def close(self) -> None:
        _release(self._pattern2)
        _release(self._pattern)
        _release(self._element)
        self._pattern2 = self._pattern = self._element = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def bounds(self) -> tuple[float, float, float, float] | None:
        """Where the control itself is on screen, so marks can be clipped.

        Without this an underline keeps being drawn after the line scrolls up
        under a toolbar: UIA will still happily report a rectangle for it.
        """
        value = _property(self._element, PROP_BOUNDING_RECTANGLE)
        if not isinstance(value, list) or len(value) < 4:
            return None
        left, top, width, height = (float(v) for v in value[:4])
        if width <= 0 or height <= 0:
            return None
        return left, top, width, height

    # -- ranges ------------------------------------------------------------

    def _document_range(self):
        out = ctypes.c_void_p()
        hr = _call(self._pattern, 7, ctypes.byref(out),
                   argtypes=(ctypes.POINTER(ctypes.c_void_p),))
        if hr != 0 or not out:
            raise UiaError("no document range")
        return out

    def text(self) -> str:
        """Everything in the control, with line breaks collapsed to one each."""
        rng = self._document_range()
        try:
            raw = _range_text(rng, MAX_TEXT)
        finally:
            _release(rng)
        self._breaks = _break_indexes(raw) if "\r\n" in raw else []
        return normalise_newlines(raw)

    def rects(self, start: int, end: int, expect: str | None = None
              ) -> list[tuple[float, float, float, float]]:
        """Screen rectangles for the characters in [start, end).

        `expect` is the text those characters are supposed to be. When it is
        given, the range is read back before its rectangles are used, and a
        mismatch returns nothing. That check earns its cost twice over: it
        catches a provider that counts line breaks differently from us, and it
        catches the text having changed since it was read — which happens all
        the time, because the person is typing.

        One rectangle per line the span covers. An empty list is normal and
        means "do not draw": off screen, scrolled away, or no longer there.
        """
        if end <= start:
            return []
        costs = (1, 2) if self._break_cost is None else (self._break_cost,)
        for cost in costs:
            rng = self._range_for(start, end, cost)
            if rng is None:
                continue
            try:
                if expect is not None:
                    try:
                        got = normalise_newlines(_range_text(rng, MAX_TEXT))
                    except (UiaError, OSError):
                        continue
                    if got != expect:
                        continue
                self._break_cost = cost
                return _bounding_rects(rng)
            finally:
                _release(rng)
        return []

    def _range_for(self, start: int, end: int, cost: int):
        """A text range over [start, end), in this provider's own accounting."""
        shift = self._shift(start, cost)
        length = (end - start) + (self._shift(end, cost) - shift)
        doc = self._document_range()
        try:
            rng = _clone(doc)
        except (UiaError, OSError):
            _release(doc)
            return None
        try:
            # Collapse to the very start of the document, then walk forward.
            # Move() on a degenerate range carries both ends with it.
            _call(rng, 15, ENDPOINT_END, doc, ENDPOINT_START,
                  argtypes=(ctypes.c_long, ctypes.c_void_p, ctypes.c_long))
            moved = ctypes.c_long()
            if start:
                _call(rng, 13, TEXTUNIT_CHARACTER, start + shift,
                      ctypes.byref(moved),
                      argtypes=(ctypes.c_long, ctypes.c_long,
                                ctypes.POINTER(ctypes.c_long)))
                if moved.value != start + shift:
                    _release(rng)
                    return None
            _call(rng, 14, ENDPOINT_END, TEXTUNIT_CHARACTER, length,
                  ctypes.byref(moved),
                  argtypes=(ctypes.c_long, ctypes.c_long, ctypes.c_long,
                            ctypes.POINTER(ctypes.c_long)))
            if moved.value != length:
                _release(rng)
                return None
            return rng
        except (UiaError, OSError):
            _release(rng)
            return None
        finally:
            _release(doc)

    def _shift(self, offset: int, cost: int) -> int:
        """How many extra characters this provider counts before `offset`."""
        if cost < 2 or not self._breaks:
            return 0
        return bisect.bisect_left(self._breaks, offset)

    def selectable(self) -> bool:
        """Can this control be made to select text at all?

        A provider that answers "none" cannot be fixed in place, and offering
        a correction that silently does nothing is worse than not offering it.
        """
        out = ctypes.c_long()
        hr = _call(self._pattern, 8, ctypes.byref(out),
                   argtypes=(ctypes.POINTER(ctypes.c_long),))
        return hr == 0 and out.value != 0

    def select(self, start: int, end: int, expect: str) -> bool:
        """Select [start, end), but only if it still reads as `expect`.

        This is the step before a correction is typed, and it is the last
        chance to notice that the text moved under us. If the characters are
        not the ones that were checked, nothing is selected and nothing is
        typed -- better a fix that does not happen than a fix in the wrong
        place.
        """
        if end <= start or not expect:
            return False
        costs = (1, 2) if self._break_cost is None else (self._break_cost,)
        for cost in costs:
            rng = self._range_for(start, end, cost)
            if rng is None:
                continue
            try:
                try:
                    got = normalise_newlines(_range_text(rng, MAX_TEXT))
                except (UiaError, OSError):
                    continue
                if got != expect:
                    continue
                self._break_cost = cost
                return _call(rng, 16) == 0
            finally:
                _release(rng)
        return False

    def caret(self) -> int | None:
        """Character offset of the caret, or None if the app will not say.

        Notepad answers through TextPattern2; Word and a browser do not
        implement it and are asked for the selection instead, which is where
        the caret is when nothing is selected.
        """
        rng = self._caret_range()
        if rng is None:
            return None
        doc = None
        try:
            doc = self._document_range()
            probe = _clone(doc)
            try:
                # Shrink the document range down to [start, caret) and count
                # what is left; walking character by character would be O(n).
                _call(probe, 15, ENDPOINT_END, rng, ENDPOINT_START,
                      argtypes=(ctypes.c_long, ctypes.c_void_p, ctypes.c_long))
                # In code units, because that is what every other offset
                # here is counted in. See jsengine.len16.
                return len16(normalise_newlines(_range_text(probe, MAX_TEXT)))
            finally:
                _release(probe)
        except (UiaError, OSError):
            return None
        finally:
            _release(rng)
            _release(doc)

    def _caret_range(self):
        if self._pattern2:
            active = ctypes.c_long()
            out = ctypes.c_void_p()
            hr = _call(self._pattern2, 10, ctypes.byref(active),
                       ctypes.byref(out),
                       argtypes=(ctypes.POINTER(ctypes.c_long),
                                 ctypes.POINTER(ctypes.c_void_p)))
            if hr == 0 and out:
                return out
        return self._selection_range()

    def _selection_range(self):
        out = ctypes.c_void_p()
        hr = _call(self._pattern, 5, ctypes.byref(out),
                   argtypes=(ctypes.POINTER(ctypes.c_void_p),))
        if hr != 0 or not out:
            return None
        try:
            length = ctypes.c_long()
            if _call(out, 3, ctypes.byref(length),
                     argtypes=(ctypes.POINTER(ctypes.c_long),)) != 0:
                return None
            if length.value < 1:
                return None
            first = ctypes.c_void_p()
            if _call(out, 4, 0, ctypes.byref(first),
                     argtypes=(ctypes.c_long,
                               ctypes.POINTER(ctypes.c_void_p))) != 0:
                return None
            return first or None
        finally:
            _release(out)


def _range_text(rng, limit: int) -> str:
    out = ctypes.c_void_p()
    hr = _call(rng, 12, limit, ctypes.byref(out),
               argtypes=(ctypes.c_long, ctypes.POINTER(ctypes.c_void_p)))
    if hr != 0:
        raise UiaError(f"GetText failed (0x{hr & 0xFFFFFFFF:08X})")
    return _bstr(out)


def _clone(rng):
    out = ctypes.c_void_p()
    hr = _call(rng, 3, ctypes.byref(out),
               argtypes=(ctypes.POINTER(ctypes.c_void_p),))
    if hr != 0 or not out:
        raise UiaError("Clone failed")
    return out


def _bounding_rects(rng) -> list[tuple[float, float, float, float]]:
    out = ctypes.c_void_p()
    hr = _call(rng, 10, ctypes.byref(out),
               argtypes=(ctypes.POINTER(ctypes.c_void_p),))
    if hr != 0:
        return []
    flat = _doubles(out)
    rects = []
    for i in range(0, len(flat) - 3, 4):
        left, top, width, height = flat[i:i + 4]
        if width > 0 and height > 0:
            rects.append((left, top, width, height))
    return rects


CONTROL_DOCUMENT = 50030
CONTROL_EDIT = 50004
# Word's ribbon offers "Font:" and "Font Size:" as text-pattern elements, and
# they come first in tree order, so a naive FindFirst picks a decoy.
DECOY_CLASS_PREFIXES = ("NetUI",)


def _property(element, prop_id: int):
    v = VARIANT()
    hr = _call(element, 10, prop_id, ctypes.byref(v),
               argtypes=(ctypes.c_long, ctypes.POINTER(VARIANT)))
    if hr != 0:
        return None
    return _plain(v)


def _text_pattern(element):
    out = ctypes.c_void_p()
    hr = _call(element, 16, UIA_TEXT_PATTERN, ctypes.byref(out),
               argtypes=(ctypes.c_long, ctypes.POINTER(ctypes.c_void_p)))
    if hr != 0 or not out:
        return None
    pattern = _query(out, IID_TEXT_PATTERN)
    _release(out)
    return pattern


class Reader:
    """A UI Automation client, bound to the thread that created it."""

    def __init__(self):
        # Multithreaded apartment: we own this thread, we never hand pointers
        # to another one, and an MTA client needs no message pump.
        hr = ole32.CoInitializeEx(None, COINIT_MULTITHREADED)
        # S_FALSE means the thread was already initialised by someone else,
        # which is fine; only we must not then uninitialise it twice.
        self._owns_com = hr in (0, 1)
        self._automation = ctypes.c_void_p()
        clsid = _guid(CLSID_CUIAUTOMATION8)
        iid = _guid(IID_IUIAUTOMATION)
        hr = ole32.CoCreateInstance(ctypes.byref(clsid), None,
                                    CLSCTX_INPROC_SERVER, ctypes.byref(iid),
                                    ctypes.byref(self._automation))
        if hr != 0 or not self._automation:
            self.close()
            raise UiaError(f"UI Automation unavailable (0x{hr & 0xFFFFFFFF:08X})")
        self._text_condition = self._make_text_condition()
        self._cached: tuple[int, TextDocument] | None = None

    def close(self) -> None:
        self._drop_cache()
        cond = getattr(self, "_text_condition", None)
        _release(cond)
        self._text_condition = None
        _release(getattr(self, "_automation", None))
        self._automation = None
        if getattr(self, "_owns_com", False):
            ole32.CoUninitialize()
            self._owns_com = False

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _drop_cache(self) -> None:
        if getattr(self, "_cached", None):
            self._cached[1].close()
        self._cached = None

    def _make_text_condition(self):
        value = _variant_bool(True)
        out = ctypes.c_void_p()
        hr = _call(self._automation, 23, PROP_IS_TEXT_PATTERN_AVAILABLE, value,
                   ctypes.byref(out),
                   argtypes=(ctypes.c_long, VARIANT,
                             ctypes.POINTER(ctypes.c_void_p)))
        if hr != 0 or not out:
            raise UiaError("could not build the search condition")
        return out

    # -- finding the thing someone is typing in ----------------------------

    def focused(self) -> TextDocument | None:
        """The text surface that currently has the caret, or None."""
        element = ctypes.c_void_p()
        hr = _call(self._automation, 8, ctypes.byref(element),
                   argtypes=(ctypes.POINTER(ctypes.c_void_p),))
        if hr != 0 or not element:
            return None
        keep = False
        try:
            if _property(element, PROP_IS_PASSWORD) is True:
                # Never read a password box, even to count its words.
                return None
            pattern = _text_pattern(element)
            if pattern:
                if _read_only(element):
                    # Something to read, not something to write.
                    return None
                keep = True
                return TextDocument(
                    element, pattern,
                    _as_hwnd(_property(element, PROP_NATIVE_WINDOW_HANDLE)),
                    str(_property(element, PROP_CLASS_NAME) or ""),
                    int(_property(element, PROP_CONTROL_TYPE) or 0))
            # Focus is on a frame — Word reports its whole window. The
            # document is somewhere below.
            hwnd = _as_hwnd(_property(element, PROP_NATIVE_WINDOW_HANDLE))
            if self._cached and self._cached[0] == hwnd:
                doc = self._cached[1]
                try:
                    doc.text()
                    return doc
                except (UiaError, OSError):
                    self._drop_cache()
            found = self._descend(element)
            if found is not None and hwnd:
                self._drop_cache()
                self._cached = (hwnd, found)
            return found
        finally:
            if not keep:
                _release(element)

    def _descend(self, root) -> TextDocument | None:
        array = ctypes.c_void_p()
        hr = _call(root, 6, TREESCOPE_DESCENDANTS, self._text_condition,
                   ctypes.byref(array),
                   argtypes=(ctypes.c_long, ctypes.c_void_p,
                             ctypes.POINTER(ctypes.c_void_p)))
        if hr != 0 or not array:
            return None
        try:
            count = ctypes.c_long()
            if _call(array, 3, ctypes.byref(count),
                     argtypes=(ctypes.POINTER(ctypes.c_long),)) != 0:
                return None
            best = None
            best_key = None
            for index in range(min(count.value, MAX_CANDIDATES)):
                child = ctypes.c_void_p()
                if _call(array, 4, index, ctypes.byref(child),
                         argtypes=(ctypes.c_long,
                                   ctypes.POINTER(ctypes.c_void_p))) != 0:
                    continue
                candidate = self._candidate(child)
                if candidate is None:
                    _release(child)
                    continue
                doc, key = candidate
                if best_key is None or key > best_key:
                    if best is not None:
                        best.close()
                    best, best_key = doc, key
                else:
                    doc.close()
            return best
        finally:
            _release(array)

    def _candidate(self, element):
        if _property(element, PROP_IS_PASSWORD) is True:
            return None
        if _read_only(element):
            return None
        pattern = _text_pattern(element)
        if not pattern:
            return None
        class_name = str(_property(element, PROP_CLASS_NAME) or "")
        doc = TextDocument(
            element, pattern,
            _as_hwnd(_property(element, PROP_NATIVE_WINDOW_HANDLE)),
            class_name, int(_property(element, PROP_CONTROL_TYPE) or 0))
        try:
            length = len(doc.text())
        except (UiaError, OSError):
            doc.close()
            return None
        decoy = class_name.startswith(DECOY_CLASS_PREFIXES)
        # Ribbon boxes lose to anything else; after that, the surface with the
        # most text in it is the document, and a Document beats an Edit.
        return doc, (not decoy, length, doc.control_type == CONTROL_DOCUMENT)


def _read_only(element) -> bool:
    """Has this surface told us, in so many words, that it cannot be edited?

    This is what keeps underlines off the captions on a video, the text of an
    article, and the output scrolling past in a terminal -- none of which the
    person can change, so marking a mistake in them is pure noise. Measured
    against real applications:

        page prose in Chrome      True
        a video's captions        True
        Windows Terminal output   True
        a browser text box        False
        Notepad                   False

    It fails OPEN deliberately. A control that does not support the Value
    pattern answers nothing at all, and plenty of perfectly editable surfaces
    are of that kind, so only an explicit True is taken as a refusal.
    """
    return _property(element, PROP_VALUE_IS_READ_ONLY) is True


def _as_hwnd(value) -> int:
    try:
        return int(value) & 0xFFFFFFFF if value else 0
    except (TypeError, ValueError):
        return 0


def available() -> bool:
    """Can we talk to UI Automation on this machine at all?"""
    try:
        reader = Reader()
    except (UiaError, OSError):
        return False
    reader.close()
    return True
