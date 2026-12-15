"""The live-underlining loop, driven one tick at a time against fakes.

Every collaborator the watcher has -- the accessibility reader, the checker,
the overlay -- is injected, so the whole of its behaviour can be tested here
without a second application on screen, without threads and without timing.

What matters most in this file is the NEGATIVE cases. Drawing an underline in
the wrong place, or over an app that is not in front, or over a password box,
is worse than drawing nothing: the person stops trusting the tool and turns it
off. So most of these tests are about when it must NOT draw.
"""

import sys

import live
from jsengine import len16, slice16

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


# ------------------------------- fakes --------------------------------------

class FakeDoc:
    """A text control. Each character is 10 wide, each line 20 tall."""

    def __init__(self, text="", hwnd=0x100, class_name="Edit", origin=(0, 0)):
        self._text = text
        self.hwnd = hwnd
        self.class_name = class_name
        self.origin = origin
        self.rect_calls = []
        self.box = (0.0, 0.0, 800.0, 600.0)
        # What the control holds NOW, if that is no longer what text()
        # returned -- someone carried on typing while we were checking.
        self.shadow = None

    def set(self, text):
        self._text = text

    def text(self):
        return self._text

    def bounds(self):
        return self.box

    def rects(self, start, end, expect=None):
        self.rect_calls.append((start, end, expect))
        current = self._text if self.shadow is None else self.shadow
        # Counted in UTF-16 units, because that is what a real text provider
        # on Windows does.
        if expect is not None and slice16(current, start, end) != expect:
            return []            # what the real one does: refuse, do not guess
        before = slice16(self._text, 0, start)
        line = before.count("\n")
        column = len16(before) - (before.rfind("\n") + 1)
        x, y = self.origin
        return [(x + column * 10.0, y + line * 20.0, (end - start) * 10.0, 18.0)]


class FakeReader:
    def __init__(self, doc=None):
        self.doc = doc

    def focused(self):
        return self.doc


class FakeEngine:
    def __init__(self, issues=None, ready=True):
        self._issues = issues if issues is not None else []
        self.ready = ready
        self.calls = 0

    def check(self, text, options=None):
        self.calls += 1
        if callable(self._issues):
            return self._issues(text)
        return list(self._issues)


class Painter:
    def __init__(self):
        self.shown = []
        self.hidden = 0

    def show(self, marks, box):
        self.shown.append((marks, box))

    def hide(self):
        self.hidden += 1


def spell(start, end, word, kind="spelling"):
    return {"type": kind, "start": start, "end": end, "text": word,
            "message": "", "replacements": []}


def build(text="teh cat", issues=None, **kw):
    doc = FakeDoc(text)
    painter = Painter()
    engine = FakeEngine(issues if issues is not None else [spell(0, 3, "teh")])
    watcher = live.Watcher(FakeReader(doc), engine, painter.show, painter.hide,
                           foreground=lambda: doc.hwnd,
                           root_of=lambda h: h,
                           pid_of=lambda h: 4242,
                           our_pids=(1,), **kw)
    return watcher, doc, painter, engine


def settle(watcher, start=100.0):
    """Tick until a check has run: once to see the text, once after the wait."""
    watcher.tick(start)
    return watcher.tick(start + live.IDLE_SECONDS + 0.01)


print("\n1. it draws, once typing stops")
w, doc, painter, engine = build()
first = w.tick(100.0)
check("the first sight of text is not checked immediately", first == "typing"
      and engine.calls == 0, first)
check("nothing is drawn yet", not painter.shown)
second = w.tick(100.0 + live.IDLE_SECONDS - 0.1)
check("still waiting while typing is recent", second == "idle" and engine.calls == 0,
      second)
third = w.tick(100.0 + live.IDLE_SECONDS + 0.01)
check("checked once the typing stops", third == "drawn" and engine.calls == 1, third)
check("one mark, in the right place",
      painter.shown[-1][0] == [(0.0, 0.0, 30.0, 18.0, "spelling")],
      str(painter.shown[-1][0]))
check("the control's bounds go with it", painter.shown[-1][1] == (0.0, 0.0, 800.0, 600.0))

print("\n2. it does not check the same text twice")
before = engine.calls
w.tick(102.0)
check("an unchanged document costs no check", engine.calls == before)

print("\n3. the issue's text is read back before it is drawn")
check("rects() was asked to confirm the word",
      doc.rect_calls and doc.rect_calls[0][2] == "teh", str(doc.rect_calls[:1]))
w2, doc2, painter2, engine2 = build("teh cat", [spell(0, 3, "teh")])
# The word was fixed between reading the text and placing the underline, which
# is the common case: people keep typing while the check runs.
doc2.shadow = "the cat"
settle(w2)
check("a mark whose text no longer matches is not drawn",
      painter2.shown == [] and w2.last_reason == "nothing-to-draw", w2.last_reason)

print("\n4. it refuses to draw where it should not")
w3, doc3, painter3, engine3 = build()
w3._foreground = lambda: 0x999          # another window is in front
check("not when the window is not in front", w3.tick(100.0) == "not-foreground")
w4, doc4, painter4, engine4 = build()
w4._pid_of = lambda h: 1                # our own process
check("not over our own windows", w4.tick(100.0) == "ours")
w5, doc5, painter5, engine5 = build()
w5._reader.doc = None
check("not when nothing has focus", w5.tick(100.0) == "no-document")
w6, doc6, painter6, engine6 = build()
w6._engine.ready = False
check("not before the checker has loaded", w6.tick(100.0) == "no-engine")

print("\n5. an application that disappears mid-tick is not fatal")
class Exploding:
    def focused(self):
        raise OSError("the window went away")
w7, doc7, painter7, engine7 = build()
w7._reader = Exploding()
reason = w7.tick(100.0)
check("the error is swallowed and named", reason == "error:OSError", reason)
check("the loop can carry on afterwards", w7.tick(101.0) == "error:OSError")

print("\n6. editing in front of an underline drops it; typing past it does not")
w8, doc8, painter8, engine8 = build("teh cat sat", [spell(0, 3, "teh")])
settle(w8)
check("drawn first", w8.drawn)
doc8.set("teh cat sat on")                       # typed at the end
reason = w8.tick(110.0)
check("typing after the mistake keeps the underline",
      reason == "idle" and painter8.hidden == 0 and w8.drawn, reason)
doc8.set("X teh cat sat on")                     # typed in front of it
reason = w8.tick(111.0)
check("typing before the mistake drops it",
      reason == "typing" and painter8.hidden == 1 and not w8.drawn, reason)

print("\n7. scrolling moves the marks without re-checking")
w9, doc9, painter9, engine9 = build("teh cat", [spell(0, 3, "teh")])
settle(w9)
drawn_before = len(painter9.shown)
checks_before = engine9.calls
doc9.origin = (0, -40)                           # the document scrolled up
reason = w9.tick(120.0)
check("the move is noticed", reason == "drawn", reason)
check("and redrawn", len(painter9.shown) == drawn_before + 1)
check("without checking the text again", engine9.calls == checks_before)
check("at the new position",
      painter9.shown[-1][0] == [(0.0, -40.0, 30.0, 18.0, "spelling")],
      str(painter9.shown[-1][0]))

print("\n8. it stops drawing when there is nothing to show")
w10, doc10, painter10, engine10 = build("teh cat", [spell(0, 3, "teh")])
settle(w10)
w10._engine._issues = []
doc10.set("the cat")
w10.tick(130.0)
reason = w10.tick(130.0 + live.IDLE_SECONDS + 0.01)
check("a corrected document hides the overlay",
      reason == "nothing-to-draw" and painter10.hidden >= 1, reason)

print("\n9. more issues than anyone can read are capped")
many = [spell(i * 4, i * 4 + 3, "teh") for i in range(200)]
text = "teh " * 200
w11, doc11, painter11, engine11 = build(text, many)
settle(w11)
check(f"at most {live.MAX_ISSUES} issues are placed",
      len(w11.issues) == live.MAX_ISSUES, str(len(w11.issues)))
check("and that many marks drawn", len(painter11.shown[-1][0]) == live.MAX_ISSUES)

print("\n10. multi-line documents map to the right line")
w12, doc12, painter12, engine12 = build(
    "one teh two\nthree teh four", [spell(4, 7, "teh"), spell(18, 21, "teh")])
settle(w12)
marks = painter12.shown[-1][0]
check("first mark on the first line", marks[0] == (40.0, 0.0, 30.0, 18.0, "spelling"),
      str(marks[0]))
check("second mark on the second line", marks[1] == (60.0, 20.0, 30.0, 18.0, "spelling"),
      str(marks[1]))

print("\n11. offsets are counted the way the checker counts them")
check("identical", live.common_prefix16("abc", "abc") == 3)
check("appended", live.common_prefix16("abc", "abcdef") == 3)
check("changed at the front", live.common_prefix16("abc", "xbc") == 0)
check("empty", live.common_prefix16("", "abc") == 0)
check("an emoji counts as two, as it does in JavaScript",
      live.len16("a\U0001F600b") == 4, str(live.len16("a\U0001F600b")))
check("and slicing agrees with it",
      live.slice16("a\U0001F600b", 3, 4) == "b", live.slice16("a\U0001F600b", 3, 4))
check("a shared emoji prefix is measured in units too",
      live.common_prefix16("a\U0001F600b", "a\U0001F600c") == 3,
      str(live.common_prefix16("a\U0001F600b", "a\U0001F600c")))

print("\n12. an emoji does not shift the underlines after it")
# "\U0001F600 teh" -- the face is two units, so 'teh' starts at 3, not 2.
w14, doc14, painter14, engine14 = build("\U0001F600 teh cat", [spell(3, 6, "teh")])
settle(w14)
check("the mark is placed, not refused",
      w14.last_reason == "drawn", w14.last_reason)
check("and it is three units in, not two",
      painter14.shown[-1][0] == [(30.0, 0.0, 30.0, 18.0, "spelling")],
      str(painter14.shown[-1][0]))

print("\n13. the options the app passes through reach the checker")
seen = {}
class Recorder(FakeEngine):
    def check(self, text, options=None):
        seen.update(options or {})
        return []
w13, doc13, painter13, _ = build()
w13._engine = Recorder([])
w13.options = {"dialect": "gb", "style": False, "dictionary": ["Sevina"]}
settle(w13)
check("dialect, style and personal words all arrive",
      seen == {"dialect": "gb", "style": False, "dictionary": ["Sevina"]}, str(seen))

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
