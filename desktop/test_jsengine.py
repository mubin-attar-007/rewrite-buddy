"""The embedded checker: does the desktop app really run the extension's engine?

The point of embedding JavaScript at all is that there is ONE checker. So the
tests that matter here are the ones that would fail if the desktop app had
quietly got a different engine, a different word list, or different offsets.

The engine takes a few seconds to load the 275k-word list, so it is loaded
once for the whole file.
"""

import sys
import time
from pathlib import Path

import jsengine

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


print("\n1. counting characters the way JavaScript does")
check("plain text", jsengine.len16("hello") == 5)
check("an accented letter is still one", jsengine.len16("caf\u00e9") == 4)
check("an emoji is two", jsengine.len16("\U0001F600") == 2)
check("slicing past an emoji", jsengine.slice16("\U0001F600ab", 2, 4) == "ab")
check("slicing an emoji whole", jsengine.slice16("a\U0001F600", 1, 3) == "\U0001F600")
check("a negative start is empty, not wrapped", jsengine.slice16("abc", -1, 2) == "")
check("prefix in units", jsengine.common_prefix16("\U0001F600a", "\U0001F600b") == 2)

print("\n2. the engine's own files, not a copy")
content = Path(__file__).resolve().parent.parent / "extension" / "content"
for name in jsengine.SCRIPTS:
    found = jsengine._find(name)
    check(f"{name} is read from the extension",
          found is not None and (found.parent == content
                                 or found.name == name and "engine" in str(found)),
          str(found))
words = jsengine._find(jsengine.DICTIONARY)
check("the word list is the extension's", words is not None, str(words))

print("\n3. the ES module word list becomes plain globals")
src = jsengine._dictionary_source("export const WORDS = 'a';\nexport { WORDS };")
check("export const becomes var", "var WORDS = 'a';" in src, src)
check("the export list is dropped", "export {" not in src, src)

print("\n4. availability reports WHY, not just no")
ok, why = jsengine.available()
check("it says one or the other", ok != bool(why), f"{ok} {why!r}")

if not ok:
    skip("everything that needs the engine", why)
else:
    engine = jsengine.Engine()
    started = time.time()
    loaded = engine.load()
    took = time.time() - started
    print(f"\n5. loading  ({took:.1f}s)")
    check("it loads", loaded, engine.error)
    check("and says so", engine.ready)
    check("the whole word list arrives, not a truncated one",
          engine.words == 275114, str(engine.words))

    print("\n6. it finds the same things the extension finds")
    issues = engine.check("teh cat sat on teh mat and i recieve seperate letters")
    by_text = {i["text"]: i for i in issues}
    check("both spellings of teh", [i for i in issues if i["text"] == "teh"].__len__() == 2,
          str([i["text"] for i in issues]))
    check("recieve -> receive", by_text.get("recieve", {}).get("replacements", [""])[0]
          == "receive", str(by_text.get("recieve")))
    check("seperate -> separate", by_text.get("seperate", {}).get("replacements", [""])[0]
          == "separate", str(by_text.get("seperate")))
    check("lowercase i -> I", by_text.get("i", {}).get("replacements", [""])[0] == "I",
          str(by_text.get("i")))

    print("\n7. the offsets point at the words they claim")
    text = "teh cat sat on teh mat and i recieve seperate letters"
    for issue in engine.check(text):
        at = jsengine.slice16(text, issue["start"], issue["end"])
        check(f"{issue['text']!r} really is at {issue['start']}..{issue['end']}",
              at == issue["text"], f"found {at!r}")

    print("\n8. offsets survive an emoji")
    text = "\U0001F600 teh cat"
    found = engine.check(text)
    check("the misspelling is still found", any(i["text"] == "teh" for i in found),
          str(found))
    for issue in found:
        check(f"and {issue['text']!r} is where it says",
              jsengine.slice16(text, issue["start"], issue["end"]) == issue["text"],
              f"{issue['start']}..{issue['end']}")

    print("\n9. clean text is left alone")
    for clean in ("The cat sat on the mat.",
                  "I received a separate letter yesterday.",
                  "Rewrite Buddy checks your writing locally."):
        found = engine.check(clean)
        check(f"no issues in {clean!r}", not found,
              str([(i["type"], i["text"]) for i in found]))

    print("\n10. it refuses nonsense rather than drawing it")
    check("empty text", engine.check("") == [])
    check("only spaces", engine.check("    \n  ") == [])
    long_text = "teh " * 20000
    out = engine.check(long_text)
    check("a huge document is cut off, not crashed on",
          isinstance(out, list) and all(i["end"] <= jsengine.MAX_TEXT for i in out),
          str(len(out)))

    print("\n11. settings reach the rules")
    us = engine.check("The colour of the centre.", {"dialect": "us"})
    gb = engine.check("The colour of the centre.", {"dialect": "gb"})
    check("us spelling is queried, gb is not", len(us) > len(gb),
          f"us={[i['text'] for i in us]} gb={[i['text'] for i in gb]}")
    # Lower case on purpose: the checker leaves capitalised unknown words
    # alone, because most of them are names.
    personal = engine.check("I use zoobly daily.", {"dictionary": ["zoobly"]})
    check("a personal word is accepted", not personal,
          str([i["text"] for i in personal]))
    unknown = engine.check("I use zoobly daily.")
    check("and flagged without it", any(i["text"] == "zoobly" for i in unknown),
          str([i["text"] for i in unknown]))
    check("a capitalised unknown word is left alone, because it is probably a name",
          not engine.check("Sevina is here."),
          str([i["text"] for i in engine.check("Sevina is here.")]))

    print("\n12. it is fast enough to run while someone types")
    document = ("The quick brown fox jumps over the lazy dog. "
                "Teh cat sat on teh mat and i recieve letters. ") * 30
    started = time.time()
    engine.check(document)
    elapsed = (time.time() - started) * 1000
    check(f"{len(document)} characters in {elapsed:.0f}ms (budget 550ms)",
          elapsed < 550, f"{elapsed:.0f}ms")

    print("\n13. a broken result is dropped, not drawn")
    check("an issue past the end of the text is refused",
          not jsengine._sane({"start": 0, "end": 99}, 5))
    check("a backwards issue is refused", not jsengine._sane({"start": 5, "end": 2}, 50))
    check("a non-integer offset is refused",
          not jsengine._sane({"start": "0", "end": 3}, 50))
    check("a good one is kept", jsengine._sane({"start": 0, "end": 3}, 50))

    print("\n14. it can be called from several threads at once")
    import threading
    results = []
    def work():
        results.append(len(engine.check("teh cat sat on teh mat")))
    threads = [threading.Thread(target=work) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    check("every thread got the same answer",
          len(results) == 8 and set(results) == {2}, str(results))

    engine.close()
    check("closing stops it answering", engine.check("teh") == [] and not engine.ready)

print(f"\n{passed} passed, {failed} failed" + (f", {skipped} skipped" if skipped else ""))
sys.exit(1 if failed else 0)
