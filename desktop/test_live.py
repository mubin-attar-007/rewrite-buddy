"""The live-underlining loop, driven one tick at a time against fakes.

Every collaborator the watcher has -- the accessibility reader, the checker,
the overlay -- is injected, so the whole of its behaviour can be tested here
without a second application on screen, without threads and without timing.

What matters most in this file is the NEGATIVE cases. Drawing an underline in
the wrong place, or over an app that is not in front, or over a password box,
is worse than drawing nothing: the person stops trusting the tool and turns it
off. So most of these tests are about when it must NOT draw.
"""

import pathlib
import re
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
        self.selection = None
        self.can_select = True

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


    def selectable(self):
        return self.can_select

    def select(self, start, end, expect):
        current = self._text if self.shadow is None else self.shadow
        if slice16(current, start, end) != expect:
            self.selection = None
            return False
        self.selection = (start, end)
        return True

    def typed(self, replacement):
        """What a real keystroke does to a control with a selection."""
        if self.selection is None:
            return False
        start, end = self.selection
        self._text = (slice16(self._text, 0, start) + replacement
                      + slice16(self._text, end, len16(self._text)))
        self.selection = None
        return True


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


class Cards:
    """Stands in for the suggestion card."""

    def __init__(self):
        self.opened = []
        self.closed = 0
        self.bounds = None

    def open(self, issue, rect):
        self.opened.append((issue, rect))
        # Where a real card would land: just under the word.
        self.bounds = (rect[0], rect[1] + rect[3] + 6, 200, 60)

    def close(self):
        self.closed += 1
        self.bounds = None


class Dots:
    """Stands in for the badge in the corner of the field."""

    def __init__(self):
        self.shown = []          # (count, rect) every time it was told
        self.closed = 0          # times the list was closed

    def show(self, issues, rect):
        self.shown.append((len(issues), rect))

    def close(self):
        self.closed += 1

    @property
    def last(self):
        return self.shown[-1] if self.shown else None


def build(text="teh cat", issues=None, **kw):
    doc = FakeDoc(text)
    painter = Painter()
    engine = FakeEngine(issues if issues is not None else [spell(0, 3, "teh")])
    pointer = {"at": (-1, -1)}
    cards = Cards()
    dots = Dots()
    watcher = live.Watcher(FakeReader(doc), engine, painter.show, painter.hide,
                           foreground=lambda: doc.hwnd,
                           root_of=lambda h: h,
                           pid_of=lambda h: 4242,
                           cursor=lambda: pointer["at"],
                           open_card=cards.open,
                           close_card=cards.close,
                           card_bounds=lambda: cards.bounds,
                           typist=doc.typed,
                           badge=dots.show,
                           close_panel=dots.close,
                           our_pids=(1,), **kw)
    watcher.pointer = pointer
    watcher.cards = cards
    watcher.dots = dots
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

print("\n14. the card opens when the pointer rests on an underline")
w15, doc15, painter15, engine15 = build("teh cat sat", [spell(0, 3, "teh")])
settle(w15)
check("nothing is open while the pointer is elsewhere", not w15.cards.opened)
w15.pointer["at"] = (15, 9)                    # on the word: 0..30 x 0..18
w15.tick(110.0)
check("resting on the word opens it", len(w15.cards.opened) == 1,
      str(w15.cards.opened))
check("and it is told which issue and where",
      w15.cards.opened[0][0] is w15.issues[0]
      and w15.cards.opened[0][1] == (0.0, 0.0, 30.0, 18.0),
      str(w15.cards.opened[0][1]))
w15.tick(110.5)
check("staying there does not reopen it", len(w15.cards.opened) == 1)

print("\n15. the card survives the gap between word and card")
w15.pointer["at"] = (15, 30)                   # off the word, on the card
w15.tick(111.0)
check("the pointer on the card keeps it open", w15.cards.closed == 0)
w15.pointer["at"] = (900, 900)                 # on neither
w15.tick(112.0)
check("leaving does not close it at once", w15.cards.closed == 0)
w15.tick(112.0 + live.CARD_GRACE - 0.1)
check("nor a moment later", w15.cards.closed == 0)
w15.tick(112.0 + live.CARD_GRACE + 0.01)
check("but it does close in the end", w15.cards.closed == 1)

print("\n16. the card closes whenever the underline stops being true")
for name, break_it in (
    ("the window goes behind", lambda w: setattr(w, "_foreground", lambda: 0x999)),
    ("focus is lost entirely", lambda w: setattr(w._reader, "doc", None)),
):
    wc, dc, pc, ec = build("teh cat sat", [spell(0, 3, "teh")])
    settle(wc)
    wc.pointer["at"] = (15, 9)
    wc.tick(110.0)
    break_it(wc)
    wc.tick(111.0)
    check(f"closed when {name}", wc.cards.closed >= 1, str(wc.cards.closed))

print("\n17. clicking a correction changes the document")
w16, doc16, painter16, engine16 = build("teh cat sat", [spell(0, 3, "teh")])
w16._engine._issues = [spell(0, 3, "teh")]
settle(w16)
issue = w16.issues[0]
issue["replacements"] = ["the"]
check("it applies", w16.apply(issue, "the"))
check("the document now reads correctly", doc16.text() == "the cat sat",
      doc16.text())
check("exactly one correction was typed", w16.applied == 1)
check("the underline is taken down rather than left at a stale offset",
      not w16.drawn and painter16.hidden >= 1)
check("and the text will be checked again", w16.checked is None)

print("\n18. a correction is refused when it would land in the wrong place")
cases = []

wa, da, pa, ea = build("teh cat", [spell(0, 3, "teh")])
settle(wa)
wa._foreground = lambda: 0x999
cases.append(("the window is no longer in front", wa, wa.issues[0]))

wb, db, pb, eb = build("teh cat", [spell(0, 3, "teh")])
settle(wb)
db.shadow = "the cat"                 # the user fixed it themselves
cases.append(("the text has already changed", wb, wb.issues[0]))

wc2, dc2, pc2, ec2 = build("teh cat", [spell(0, 3, "teh")])
settle(wc2)
dc2.can_select = False
cases.append(("the application cannot select text", wc2, wc2.issues[0]))

wd, dd, pd, ed = build("teh cat", [spell(0, 3, "teh")])
settle(wd)
cases.append(("the issue is not one we are showing", wd, spell(0, 3, "teh")))

we, de, pe, ee = build("teh cat", [spell(0, 3, "teh")])
settle(we)
we._reader.doc = None
cases.append(("nothing has focus any more", we, we.issues[0]))

for name, watcher, target in cases:
    before = watcher._reader.doc.text() if watcher._reader.doc else None
    check(f"refused: {name}", watcher.apply(target, "the") is False)
    if before is not None:
        check(f"  and nothing was typed when {name}",
              watcher._reader.doc.text() == before, watcher._reader.doc.text())

print("\n19. Ignore and Add to dictionary")
w17, doc17, painter17, engine17 = build(
    "teh cat teh dog", [spell(0, 3, "teh"), spell(8, 11, "teh")])
settle(w17)
check("both are shown first", len(w17.issues) == 2)
w17.ignore(w17.issues[0])
check("ignoring one ignores every copy of the same mistake",
      w17.issues == [], str(w17.issues))
check("and it will not come back on the next check",
      live.key_of(spell(0, 3, "teh")) in w17.ignored)
w17._engine._issues = [spell(0, 3, "teh"), spell(8, 11, "teh")]
doc17.set("teh cat teh dog ")
w17.tick(200.0)
w17.tick(200.0 + live.IDLE_SECONDS + 0.01)
check("a fresh check drops it too", w17.issues == [], str(w17.issues))

check("a plain word can be learned", live._is_word("teh"))
check("so can a hyphenated one", live._is_word("co-worker"))
check("a number cannot", not live._is_word("42"))
check("nor can punctuation", not live._is_word(" ,"))
check("nor a whole phrase", not live._is_word("in order to"))

print("\n20. the identity of an issue matches the extension's")
check("rule wins over type",
      live.key_of({"rule": "a-an", "type": "grammar", "text": "A"}) == "a-an:a")
check("type is the fallback",
      live.key_of({"type": "spelling", "text": " Teh "}) == "spelling:teh")

print("\n21. the dot in the corner of the field")
watcher, doc, painter, engine = build("teh cat")
watcher.tick(now=10.0)
watcher.tick(now=20.0)
check("it is told what the field is and what is in it",
      watcher.dots.last == (1, doc.box), str(watcher.dots.last))
check("and the watcher remembers the field, to know it had one",
      watcher.badge_at == doc.box)

watcher, doc, painter, engine = build("the cat", issues=[])
watcher.tick(now=10.0)
watcher.tick(now=20.0)
check("a clean field still gets a dot, with nothing in it",
      watcher.dots.last == (0, doc.box), str(watcher.dots.last))
check("even though there is nothing to underline",
      watcher.last_reason == "nothing-to-draw" and painter.shown == [])

# A field whose words cannot be located still has a count worth showing.
watcher, doc, painter, engine = build("teh cat")
doc.box = (5.0, 6.0, 300.0, 40.0)
watcher.tick(now=10.0)
watcher.tick(now=20.0)
check("the dot follows the field, not the word",
      watcher.dots.last[1] == (5.0, 6.0, 300.0, 40.0), str(watcher.dots.last))

before = len(watcher.dots.shown)
watcher._reader.doc = None
watcher.tick(now=30.0)
check("losing the field takes the dot away",
      watcher.dots.shown[-1] == (0, None), str(watcher.dots.shown[-1]))
check("and closes the list with it", watcher.dots.closed == 1)
watcher.tick(now=31.0)
check("but it is not taken away twice over",
      len(watcher.dots.shown) == before + 1 and watcher.dots.closed == 1,
      f"{len(watcher.dots.shown)} vs {before + 1}, {watcher.dots.closed}")

print("\n22. orders reach the window they are addressed to")
# This section exists because they did not: the badge's orders were queued,
# taken off the queue and dropped, because the loop that carried them out
# walked a hard-coded pair of window names. Nothing failed; the dot simply
# never appeared.


class FakeRoot:
    def after(self, ms, fn):
        return "after-id"

    def after_cancel(self, ident):
        pass


checker = live.LiveChecker(FakeRoot(), FakeEngine(), Painter())
ran = []
for slot in live.SLOTS:
    checker._post(slot, lambda s=slot: ran.append(s))
checker._drain()
check("every window's order is carried out", sorted(ran) == sorted(live.SLOTS),
      f"{ran} of {live.SLOTS}")
check("the overlay, the dot and the card each have a slot",
      set(live.SLOTS) == {"overlay", "badge", "card"}, str(live.SLOTS))

ran.clear()
checker._post("overlay", lambda: ran.append("old"))
checker._post("overlay", lambda: ran.append("new"))
checker._drain()
check("only the newest order for a window runs", ran == ["new"], str(ran))

ran.clear()
checker._post("overlay", lambda: ran.append("overlay"))
checker._post("card", lambda: ran.append("card"))
checker._drain()
check("but one window's order never cancels another's",
      sorted(ran) == ["card", "overlay"], str(ran))

try:
    checker._post("nonsense", lambda: None)
    refused = False
except ValueError:
    refused = True
check("an order to a window that does not exist is refused, loudly", refused)

source = (pathlib.Path(__file__).parent / "live.py").read_text(encoding="utf-8")
posted = set(re.findall(r'_post\("([a-z]+)"', source))
check("every slot the code actually posts to is one the drain walks",
      posted <= set(live.SLOTS), str(posted - set(live.SLOTS)))

ran.clear()
boom = []
checker._on_problem = lambda msg: boom.append(msg)
checker.post_failures = 0
checker._post("overlay", lambda: (_ for _ in ()).throw(RuntimeError("no")))
checker._post("card", lambda: ran.append("card"))
checker._drain()
check("one window failing does not stop the others",
      ran == ["card"] and checker.post_failures == 1, f"{ran}, {boom}")
check("and the failure is reported rather than swallowed",
      boom and "could not be drawn" in boom[0], str(boom))

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
