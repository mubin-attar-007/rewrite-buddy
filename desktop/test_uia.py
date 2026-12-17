"""The accessibility layer, against a real Windows text control.

The control is one this test creates itself -- a plain Win32 edit box inside
its own window -- rather than someone else's application. That keeps the test
honest (it is the same kind of control Notepad uses, read through the same
API) without launching Word, stealing the foreground for seconds, or leaving
a file behind.

The interesting case is the one that cost an afternoon: a provider that hands
back "\\r\\n" but counts it as ONE character when a range is moved. Offsets that
ignore that are off by one per line, and the underlines look plausible while
sitting under the wrong letters.
"""

import ctypes
import random
import string
import sys
import time
import tkinter as tk
from ctypes import wintypes

import uia
import winapi

passed = failed = skipped = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


def skip(name, why):
    global skipped
    skipped += 1
    print(f"  SKIP  {name}  ({why})")


print("\n1. line endings are collapsed, not rewritten")
check("CRLF becomes one newline", uia.normalise_newlines("a\r\nb") == "a\nb")
check("a bare CR becomes one too", uia.normalise_newlines("a\rb") == "a\nb")
check("plain text is untouched", uia.normalise_newlines("a\nb") == "a\nb")
check("no carriage return, no work", uia.normalise_newlines("abc") == "abc")
check("where the pairs were", uia._break_indexes("ab\r\ncd\r\ne") == [2, 5])
check("no pairs, no indexes", uia._break_indexes("ab\ncd") == [])

print("\n2. the COM structures are the size Windows expects")
# A VARIANT whose union is too small means the callee writes past the end of
# our memory, which is a crash if we are lucky and nonsense if we are not.
check("VARIANT is 24 bytes on x64",
      ctypes.sizeof(uia.VARIANT) == (24 if ctypes.sizeof(ctypes.c_void_p) == 8 else 16),
      str(ctypes.sizeof(uia.VARIANT)))
check("its union is 16 bytes", ctypes.sizeof(uia._VARIANT_UNION) == 16)
check("SAFEARRAY has its bound array", ctypes.sizeof(uia.SAFEARRAY) >= 24)

print("\n3. window handles survive the trip")
check("a handle is kept whole", uia._as_hwnd(0x12345678) == 0x12345678)
check("nothing is zero", uia._as_hwnd(None) == 0)
check("rubbish is zero", uia._as_hwnd("not a handle") == 0)

print("\n4. UI Automation is there at all")
have_uia = uia.available()
check("a client can be created", have_uia)

# ------------------------------------------------------------- live control --

TITLE = "RewriteBuddy UiaTest " + "".join(random.choices(string.ascii_uppercase, k=8))
BODY = "teh cat sat on teh mat\r\nand i recieve letters\r\nthird line here"
EXPECT = "teh cat sat on teh mat\nand i recieve letters\nthird line here"

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.CreateWindowExW.restype = wintypes.HWND
user32.CreateWindowExW.argtypes = [
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID]
user32.SetFocus.restype = wintypes.HWND
user32.SetFocus.argtypes = [wintypes.HWND]
user32.GetAncestor.restype = wintypes.HWND
user32.GetAncestor.argtypes = [wintypes.HWND, ctypes.c_uint]

WS_CHILD, WS_VISIBLE, WS_VSCROLL = 0x40000000, 0x10000000, 0x00200000
ES_MULTILINE, ES_AUTOVSCROLL = 0x0004, 0x0040
ES_READONLY = 0x0800


def pump(root, seconds):
    end = time.time() + seconds
    while time.time() < end:
        root.update()
        time.sleep(0.01)


root = tk.Tk()
root.title(TITLE)
root.geometry("640x260+120+120")
root.update()
try:
    root.lift()
    root.focus_force()
except tk.TclError:
    pass
# Windows refuses SetForegroundWindow to a background process, so ask the
# same way the app does, with the thread-attach workaround in winapi.
winapi.focus_window(user32.GetAncestor(wintypes.HWND(root.winfo_id()), 2))
pump(root, 0.6)

edit = user32.CreateWindowExW(
    0, "EDIT", BODY,
    WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_AUTOVSCROLL,
    10, 10, 600, 200, wintypes.HWND(root.winfo_id()), None, None, None)
user32.SetFocus(edit)
pump(root, 0.4)

def ours() -> bool:
    return winapi.window_title(winapi.get_foreground_window()) == TITLE


def find_our_control(reader):
    """The control this test made, or None if we never got the foreground.

    Windows refuses the foreground to a background process, and the machine
    belongs to whoever is using it. Asking repeatedly, and giving up with a
    skip, is the difference between a test that reports the code and a test
    that reports whether someone was typing while it ran. Accepting only the
    exact text we put in the control is what stops it reading someone else's
    window by mistake -- which is what it did before this check existed.
    """
    for _ in range(6):
        if not ours():
            winapi.focus_window(
                user32.GetAncestor(wintypes.HWND(root.winfo_id()), 2))
            pump(root, 0.4)
        user32.SetFocus(edit)
        pump(root, 0.35)
        if not ours():
            continue
        found = reader.focused()
        if found is None:
            continue
        try:
            if found.text() == EXPECT:
                return found
        except uia.UiaError:
            pass
        found.close()
    return None


print("\n5. reading a real control")
if not have_uia:
    skip("everything that needs UI Automation", "no client")
elif not edit:
    skip("everything that needs a text control", "the edit box was not created")
else:
    reader = uia.Reader()
    doc = find_our_control(reader)
    if doc is None:
        skip("everything that needs focus", "another window kept the foreground")
    else:
        check("the focused control is found", True)
        text = doc.text()
        check("its text comes back whole, with breaks collapsed",
              text == EXPECT, repr(text))
        check("it is a text surface, not a button",
              doc.control_type in (uia.CONTROL_DOCUMENT, uia.CONTROL_EDIT),
              str(doc.control_type))
        box = doc.bounds()
        check("it knows where it is on screen",
              box is not None and box[2] > 100 and box[3] > 50, str(box))

        print("\n6. offsets land on the right characters")
        first = text.index("teh")
        second = text.index("teh", first + 1)
        third = text.index("third")
        rect_first = doc.rects(first, first + 3, "teh")
        rect_second = doc.rects(second, second + 3, "teh")
        rect_third = doc.rects(third, third + 5, "third")
        check("the first word has a rectangle", len(rect_first) == 1, str(rect_first))
        check("so does the second", len(rect_second) == 1, str(rect_second))
        check("and the one on the third line", len(rect_third) == 1, str(rect_third))
        if rect_first and rect_second and rect_third:
            check("two words on one line share a top",
                  abs(rect_first[0][1] - rect_second[0][1]) < 1,
                  f"{rect_first[0][1]} vs {rect_second[0][1]}")
            check("the second is to the right of the first",
                  rect_second[0][0] > rect_first[0][0] + rect_first[0][2],
                  f"{rect_first[0]} {rect_second[0]}")
            check("the third line is below the first",
                  rect_third[0][1] > rect_first[0][1] + 5,
                  f"{rect_first[0][1]} vs {rect_third[0][1]}")
            # The off-by-one this whole design exists to prevent: a word at the
            # start of a line must start where the line starts.
            check("a word at the start of a line starts at the left margin",
                  abs(rect_third[0][0] - rect_first[0][0]) < 1,
                  f"{rect_third[0][0]} vs {rect_first[0][0]}")
        check("the provider's line-break accounting was worked out",
              doc._break_cost in (1, 2), str(doc._break_cost))

        print("\n7. it refuses rather than guesses")
        check("a word that is not there gets no rectangle",
              doc.rects(first, first + 3, "cat") == [], "it drew something")
        check("an offset past the end gets nothing",
              doc.rects(len(text) + 20, len(text) + 25, "xxxxx") == [])
        check("a backwards range gets nothing", doc.rects(10, 5, "") == [])
        check("an empty range gets nothing", doc.rects(7, 7, "") == [])

        print("\n8. replacing a word in place")
        check("the control admits it can select", doc.selectable())
        first = text.index("teh")
        check("a word that is not there is refused, and nothing is selected",
              doc.select(first, first + 3, "cat") is False)
        selected = doc.select(first, first + 3, "teh")
        check("the right word can be selected", selected)
        if selected and not ours():
            # Everything above only reads. This types, and a synthetic
            # keystroke lands wherever Windows focus actually is -- so
            # without this it types into whatever the person using the
            # machine has in front of them. It has done exactly that.
            skip("replacing a word in place",
                 "another window has the foreground; nothing was typed")
        elif selected:
            typed = winapi.type_text("the")
            check("the correction types", typed)
            pump(root, 0.4)
            after = doc.text()
            check("the word was replaced, in place",
                  after.startswith("the cat sat on teh mat"), repr(after[:30]))
            check("and nothing else moved",
                  after[3:] == text[3:], repr(after[3:40]))
            # Put it back, so the checks below see what they expect.
            if doc.select(first, first + 3, "the") and ours():
                winapi.type_text("teh")
                pump(root, 0.4)
            check("and it can be put back", doc.text() == text, repr(doc.text()[:30]))

        print("\n9. the caret")
        where = doc.caret()
        check("the caret is a position in the text, or honestly unknown",
              where is None or 0 <= where <= len(text), str(where))

        print("\n10. text that cannot be edited is left alone")
        # The rule itself: only an explicit refusal counts, because plenty of
        # perfectly editable controls answer nothing at all.
        real_property = uia._property
        try:
            uia._property = lambda element, prop: True
            check("a surface that says it is read-only is refused",
                  uia._read_only(None) is True)
            uia._property = lambda element, prop: False
            check("one that says it is editable is kept",
                  uia._read_only(None) is False)
            uia._property = lambda element, prop: None
            check("and one that says nothing gets the benefit of the doubt",
                  uia._read_only(None) is False)
        finally:
            uia._property = real_property

        # And a real one. This is what a video's captions, an article and a
        # terminal's output all look like from here, and underlining any of
        # them is noise: the person cannot change a word of it.
        readonly = user32.CreateWindowExW(
            0, "EDIT", "Teh captions definately should not be underlined.",
            WS_CHILD | WS_VISIBLE | ES_MULTILINE | ES_READONLY,
            10, 230, 600, 80, wintypes.HWND(root.winfo_id()), None, None, None)
        user32.SetFocus(readonly)
        pump(root, 0.6)
        if not ours():
            skip("a real read-only control is skipped",
                 "the test window lost the foreground")
        else:
            got = reader.focused()
            check("a real read-only control is not offered for underlining",
                  got is None or "captions" not in (got.text() or ""),
                  repr((got.text() or "")[:44]) if got else "None")
            if got is not None:
                got.close()

        doc.close()
    reader.close()

try:
    root.destroy()
except tk.TclError:
    pass

print(f"\n{passed} passed, {failed} failed, {skipped} skipped")
sys.exit(1 if failed else 0)
