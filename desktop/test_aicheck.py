"""Grammar checking by the model: the diff, the throttle, and the merge.

No network. The provider is a stub, so every path -- including the ones that
only happen when the model misbehaves or the quota runs out -- is exercised
here rather than discovered in front of somebody who is typing.
"""

import sys
import time

import aicheck
import jsengine
import live
from reliability import FatalError, RetryableError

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


class Engine:
    """Stands in for jsengine when the real one is not needed."""

    def __init__(self, issues=None, prompt="PROMPT", corrected=None):
        self._issues = issues or []
        self._prompt = prompt
        self._corrected = corrected

    def ai_prompt(self, text, options=None):
        return self._prompt

    def ai_clean(self, reply, original):
        return self._corrected if self._corrected is not None else reply

    def ai_issues(self, original, corrected):
        return list(self._issues)


def streamer(chunks, raises=None):
    def send(cfg, system, user, stop=None):
        if raises is not None:
            raise raises
        for c in chunks:
            yield c
    return send


print("\n1. the throttle, because the free tier is small")
calls = []


def counting(cfg, system, user, stop=None):
    calls.append(time.monotonic())
    yield "fixed"


ai = aicheck.AiChecker(Engine(corrected="fixed"), lambda: {}, stream=counting,
                       settle=0.0, min_interval=0.05)
ai.want("", 10.0)
check("empty text is never sent", not calls)
ai.want("short", 10.0)
check("a few characters are not worth a request", not calls)
ai.want("this is long enough to be worth checking", 0.0)
check("nor is text the person is still typing into", not calls)

ai.start()
ai.want("this is long enough to be worth checking", 10.0)
for _ in range(60):
    if ai.calls:
        break
    time.sleep(0.05)
check("but settled text is", ai.calls == 1, str(ai.calls))
check("and the answer is kept for exactly that text",
      ai.issues_for("this is long enough to be worth checking") == [])
check("not for any other", ai.issues_for("something else") is None)
before = ai.calls
ai.want("this is long enough to be worth checking", 10.0)
time.sleep(0.3)
check("the same text is never asked about twice", ai.calls == before)
ai.stop()
check("it stops cleanly", not ai.running)

print("\n2. when the model says no")
ai = aicheck.AiChecker(Engine(), lambda: {},
                       stream=streamer([], RetryableError("429", retry_after=0)),
                       settle=0.0, min_interval=0.05)
problems = []
ai._on_problem = problems.append
ai._check("some text that is long enough")
check("a rate limit is counted apart from a failure",
      ai.refusals == 1 and ai.failures == 0)
check("and the gap between requests doubles",
      ai._interval > 0.05, str(ai._interval))
check("the person is told once", len(problems) == 1, str(problems))
ai._check("some other text that is long enough")
check("and not again for every refusal", len(problems) == 1)
check("it keeps trying, because a quota comes back",
      not ai._disabled)
for _ in range(12):
    ai._check("more text that is long enough")
check("the backoff is capped", ai._interval <= aicheck.MAX_INTERVAL,
      str(ai._interval))

ai = aicheck.AiChecker(Engine(), lambda: {},
                       stream=streamer([], FatalError("bad key")),
                       settle=0.0, min_interval=0.05)
problems = []
ai._on_problem = problems.append
ai._check("some text that is long enough")
check("a rejected key switches grammar checking off", ai._disabled)
check("rather than retrying for ever", len(problems) == 1)
ai.want("text long enough to check", 10.0)
check("and nothing more is queued", ai._wanted is None)

print("\n3. a good answer becomes a bad one if we cannot read it")
engine = jsengine.Engine()
if not engine.load():
    skip("the real diff", f"engine would not load: {engine.error}")
else:
    clean = engine.ai_clean("The cat sat.", "Teh cat sat.")
    check("a plain reply is taken as it is", clean == "The cat sat.", repr(clean))
    check("a code fence is stripped",
          engine.ai_clean("```\nThe cat sat.\n```", "Teh cat sat.")
          == "The cat sat.")
    check("so is a preamble",
          engine.ai_clean("Here is the corrected text:\nThe cat sat.",
                          "Teh cat sat.") == "The cat sat.")
    check("an answer far too long is refused",
          engine.ai_clean("The cat sat. " * 40, "Teh cat sat.") is None)
    check("an answer far too short is refused",
          engine.ai_clean("ok", "Teh cat sat on the mat and ate.") is None)
    check("an empty answer is refused",
          engine.ai_clean("", "Teh cat sat.") is None)

    print("\n4. what changed, and where")
    cases = [
        ("teh cat sat on teh mat", "The cat sat on the mat", 2),
        ("I has two cat", "I have two cats", 2),
        ("He go to school", "He goes to school", 1),
        ("this is fine", "this is fine", 0),
    ]
    for original, corrected, count in cases:
        out = engine.ai_issues(original, corrected)
        check(f"{original!r} -> {len(out)} issue(s)", len(out) == count,
              str([(original[i['start']:i['end']], i['replacements'])
                   for i in out]))

    out = engine.ai_issues("When I was younger I used to say that",
                           "When I was younger, I used to say that")
    check("a missing comma underlines the word before it",
          len(out) == 1 and out[0]["replacements"] == ["younger,"],
          str([(i["start"], i["end"], i["replacements"]) for i in out]))
    check("and the span covers that word, not the empty gap",
          out and out[0]["end"] > out[0]["start"])

    out = engine.ai_issues("the cat sat", "The cat sat")
    check("a capitalisation fix is named as one",
          out and "Capital" in out[0]["message"], str(out))

    for original, corrected in [("teh cat", "The cat"), ("I has two", "I have two")]:
        for issue in engine.ai_issues(original, corrected):
            text = original[issue["start"]:issue["end"]]
            check(f"the span really covers {text!r}",
                  text and not text.startswith(" ") and not text.endswith(" "))
            check("and applying the fix changes the text",
                  original[:issue["start"]] + issue["replacements"][0]
                  + original[issue["end"]:] != original)

    for issue in engine.ai_issues("I has two cat", "I have two cats"):
        check("every issue says which words it is about",
              issue.get("text") == "I has two cat"[issue["start"]:issue["end"]],
              repr(issue.get("text")))
    check("every issue carries where it came from",
          all(i.get("source") == "ai"
              for i in engine.ai_issues("I has two cat", "I have two cats")))

print("\n5. the model's issues are merged behind the local ones")


class FakeAi:
    def __init__(self, issues):
        self.issues = issues
        self.asked = []

    def want(self, text, settled):
        self.asked.append((text, settled))

    def issues_for(self, text):
        return self.issues

    def forget(self):
        self.issues = None


def issue(start, end, rule, text, fixes=("x",)):
    return {"start": start, "end": end, "type": "grammar", "rule": rule,
            "text": text, "message": rule, "replacements": list(fixes)}


watcher = live.Watcher.__new__(live.Watcher)
watcher.local = [issue(0, 3, "spelling", "teh", ("the",))]
watcher.ignored = set()
watcher._ai = FakeAi([issue(0, 3, "ai-spelling", "teh", ("The",)),
                      issue(8, 11, "ai-grammar", "cat", ("cats",))])
merged = watcher._merged("teh cat cat")
check("a span the local checker claimed is not claimed twice",
      len(merged) == 2, str([(m["start"], m["rule"]) for m in merged]))
check("the local one wins there",
      merged[0]["rule"] == "spelling", merged[0]["rule"])
check("and the model's own finding is kept",
      merged[1]["rule"] == "ai-grammar")
check("they come out in reading order",
      [m["start"] for m in merged] == sorted(m["start"] for m in merged))

watcher.local = [issue(0, 1, "grammar", "i", ("I",))]
watcher.ignored = set()
watcher._ai = FakeAi([issue(0, 5, "ai-grammar", "i has", ("I",))])
wider = watcher._merged("i has went")
check("a model correction covering more words takes the span",
      len(wider) == 1 and wider[0]["rule"] == "ai-grammar",
      str([(w["start"], w["end"], w["rule"]) for w in wider]))

watcher.local = [issue(0, 5, "grammar", "i has", ("I has",))]
watcher._ai = FakeAi([issue(0, 1, "ai-grammar", "i", ("I",))])
narrow = watcher._merged("i has went")
check("but a narrower one does not displace the local rule",
      len(narrow) == 1 and narrow[0]["rule"] == "grammar",
      str([(n["start"], n["end"], n["rule"]) for n in narrow]))

watcher.local = [issue(0, 3, "spelling", "teh", ("the",))]
watcher._ai = FakeAi([issue(0, 3, "ai-spelling", "teh", ("The",)),
                      issue(8, 11, "ai-grammar", "cat", ("cats",))])
watcher.ignored = {live.key_of(issue(8, 11, "ai-grammar", "cat"))}
check("a dismissed suggestion stays dismissed, whoever found it",
      len(watcher._merged("teh cat cat")) == 1)

watcher.ignored = set()
watcher._ai = FakeAi(None)
check("no answer yet means just the local issues",
      len(watcher._merged("teh cat cat")) == 1)

# A real bug, found by walking the underlines with the keyboard in Notepad:
# dismissing a misspelling made the model's own suggestion for the same word
# appear in its place, because taking the local issue out first left the span
# free for a duplicate the merge would otherwise have dropped.
watcher.local = [issue(0, 3, "spelling", "teh", ("the",))]
watcher._ai = FakeAi([issue(0, 3, "ai-spelling", "teh", ("the",))])
watcher.ignored = {live.key_of(issue(0, 3, "spelling", "teh"))}
check("dismissing a mistake does not hand it to the model",
      watcher._merged("teh cat cat") == [],
      str([(m["start"], m["rule"]) for m in watcher._merged("teh cat cat")]))

# The other way round: the model's wider correction is a different suggestion,
# and dismissing the narrow local one must not take it away.
watcher.local = [issue(0, 1, "grammar", "i", ("I",))]
watcher._ai = FakeAi([issue(0, 5, "ai-grammar", "i has", ("I have",))])
watcher.ignored = {live.key_of(issue(0, 1, "grammar", "i"))}
check("a wider correction from the model is still offered",
      [m["rule"] for m in watcher._merged("i has went")] == ["ai-grammar"],
      str([(m["start"], m["end"], m["rule"]) for m in watcher._merged("i has went")]))

print("\n6. nothing changes when there is no model at all")
nothing = live._NoModel()
check("it can be asked", nothing.want("x", 1.0) is None)
check("it answers nothing", nothing.issues_for("x") is None)
check("and forgetting is harmless", nothing.forget() is None)
check("a watcher without one uses it",
      isinstance(live.Watcher(None, None, None, None)._ai, live._NoModel))

print(f"\n{passed} passed, {failed} failed"
      + (f", {skipped} skipped" if skipped else ""))
sys.exit(1 if failed else 0)
