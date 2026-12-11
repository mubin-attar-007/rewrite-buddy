#!/usr/bin/env python3
"""Build extension/background/dictionary.js -- the spell checker's word list.

Why a generator with a committed output, rather than a fetch at runtime: a
spell checker that needs the network is a spell checker that does not work on
a train. The generated file is committed, so a fresh clone is complete and
nothing the extension does at runtime touches the internet.

Two sources, each doing the job it is good at:

  * Membership -- "is this an English word?" -- comes from a SCOWL-derived
    list of ~275,000 words. SCOWL is a real spell-check dictionary, so it has
    the regular inflections ("durations", "fallbacks") that a frequency list
    truncates away, and British spellings ("colour", "cheque", "paediatric")
    as a matter of course.

  * Ranking -- "which of these candidates did they mean?" -- comes from Peter
    Norvig's ngram counts over Google's Web Trillion Word Corpus: 333,333
    words in order of how often people write them.

The two are kept strictly apart, and that separation is the whole design. The
ngram counts are raw web text, so they contain "teh" and every other common
typo; they are never asked whether something is a word. SCOWL is a curated
dictionary with no notion of how common anything is; it is never asked which
correction to offer. A word SCOWL knows and the counts do not is kept, and
ranked below everything anybody actually writes.

An earlier version of this script tried instead to trim SCOWL down to a
frequency list plus the regular inflections of it. That was wrong in both
directions: it threw out "colour", which is not an inflection of any American
word, while admitting "datal", which a generous suffix rule derives from
"date". Ranking a word nobody writes as rare costs one byte and puts it last,
which is all that was ever wanted.

Both lists are permissively licensed; see NOTICE for the terms and the
attribution they ask for.

Run:  python tools/build_dictionary.py
      python tools/build_dictionary.py --verify   (rebuild, compare, write nothing)
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "extension" / "background" / "dictionary.js"
CACHE = Path(__file__).resolve().parent / ".cache"

# Pinned by checksum: a word list that changed under us could start calling a
# typo a word, and that is not something to discover in the wild.
SCOWL_URL = "https://unpkg.com/an-array-of-english-words@2.0.0/index.json"
SCOWL_SHA256 = "dadb53f5df46b5b26577fe1cadc85bf076d2d04cf554f6fcda693f2704555e06"
NGRAM_URL = "https://raw.githubusercontent.com/BartMassey/wordlists/main/count_1w.txt.gz"
NGRAM_SHA256 = "f3ab06a5016a3e7b2a3adc224a2c83b8c82015afa702978345e560258f27a4be"

# Tiers run 0 (commonest) to RARE. A word SCOWL knows but the ngram counts
# have never seen gets RARE, which is strictly worse than any real rank, so a
# word somebody writes always outranks one nobody does. This is what keeps
# "datal" out of the suggestions for "daeal" without pretending it is not a
# word, and what puts "misspell" ahead of "misfell" for "mispell".
RARE = 35
RANKED_MAX = 34

# Words that postdate the frequency corpus, which is web text from around 2006.
# SCOWL does not have them either -- it is a dictionary, and these are jargon.
# Kept deliberately short, and to genuine single words: "browser-based" and
# "opt-in" are hyphenated, and the checker already splits on a hyphen and
# checks each half, so adding "browserbased" would buy nothing. Every entry
# here is a word we promise never to underline, so a wrong one is a typo we
# will miss for ever.
MODERN = """
autocomplete backend backends backlink backlinks blockchain bookmarklet
bootcamp cacheable callout callouts changelog changelogs chatbot chatbots
checkbox checkboxes checkin checkins codebase codebases config configs
cookieless cryptocurrency dataset datasets dataviz deeplink deeplinks
deprovision devops doomscrolling dropdown dropdowns emoji emojis fintech
freemium frontend frontends geolocation gitignore homescreen hotfix hotfixes
hotkey hotkeys hoverable hyperlocal infographic infographics iterable
kubernetes lightbox livestream livestreamed livestreaming livestreams
microservice microservices monorepo multicloud namespace namespaces newsfeed
offboarding onboard onboarded onboarding paywall paywalled permalink
permalinks plugin plugins quickstart ransomware rebase rebased rebasing
refactor refactored refactoring refactors reindex reprioritize reshare
retweet retweeted retweets roadmap roadmaps runbook runbooks sandboxed
screencast screenshare scrollbar scrollback selfie selfies serverless signup
signups sitemap sitemaps skillset slideshow smartwatch streamable subdomain
subdomains subreddit subtask subtasks superset syncing templated timeboxed
timezone timezones toolchain tooltip tooltips unarchive unassign unfollow
unmute unpublish unredacted url urls viewport walkthrough webapp webhook
webhooks whiteboard wifi writeup
backoff favicon favicons gitignore hostname hostnames iframe iframes
lifecycle lifecycles popover popovers popup popups stderr stdin stdout
taskbar taskbars textarea textareas traceback tracebacks uninstall
uninstalled uninstaller uninstallers unregister unregistered venv webview
webviews
boolean classifieds contextualization farfetched goldmine goosebumps inline
linefeed longstanding offsite policymaker policymakers proactively
screenwriting scratchpad ssh standalone teleprompter touchscreen touchscreens
transitioned transitioning uncompressed unreleased
"""


def fetch(url: str, sha256: str, name: str) -> bytes:
    """Download once, cache, and refuse anything that is not what we pinned."""
    CACHE.mkdir(exist_ok=True)
    blob = CACHE / name
    if blob.exists():
        data = blob.read_bytes()
        if hashlib.sha256(data).hexdigest() == sha256:
            return data
        print(f"    cached {name} does not match the pinned checksum; re-fetching")
    print(f"    fetching {url}")
    with urllib.request.urlopen(url, timeout=120) as response:
        data = response.read()
    got = hashlib.sha256(data).hexdigest()
    if got != sha256:
        raise SystemExit(
            f"{name} does not match the pinned checksum.\n"
            f"  expected {sha256}\n  got      {got}\n"
            "Refusing to build a dictionary from a file we cannot vouch for."
        )
    blob.write_bytes(data)
    return data


def ranked_words() -> list[str]:
    """Words in descending order of how often people write them.

    Raw web text, typos and all. Only ever used to order candidates, never to
    decide whether something is a word -- "teh" is in here.
    """
    raw = gzip.decompress(fetch(NGRAM_URL, NGRAM_SHA256, "count_1w.txt.gz")).decode("utf-8")
    out = []
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].isascii() and parts[0].isalpha() and parts[0].islower():
            out.append(parts[0])
    return out


def dictionary_words() -> set[str]:
    """Every word SCOWL recognises."""
    words = json.loads(fetch(SCOWL_URL, SCOWL_SHA256, "scowl-words.json").decode("utf-8"))
    return {w for w in words if w.isascii() and w.isalpha() and w.islower()}


def tier_of(rank: int) -> int:
    """A coarse frequency bucket for ranking suggestions, 0 for the commonest.

    Buckets rather than counts because the exact count buys nothing: the only
    question ever asked is "of these candidates, which did they mean?" The
    scale is logarithmic because the difference between rank 1 and rank 100
    matters and the difference between 300,000 and 300,100 does not. Scaled so
    that the rarest ranked word still lands below RARE.
    """
    return min(RANKED_MAX, int(math.log2(rank + 1) * 1.85))


B36 = "0123456789abcdefghijklmnopqrstuvwxyz"


def encode(entries: dict[str, int]) -> str:
    """Pack {word: tier} into one string, sharing each word's prefix with the last.

    Alphabetical order means neighbours share long prefixes, so storing the
    shared length instead of those characters roughly halves the size. Each
    token is <shared-length><tier><rest-of-word>, both numbers one base-36
    digit. Words are a-z only, so no character here needs escaping in JS.
    """
    out = []
    previous = ""
    for word in sorted(entries):
        shared = 0
        limit = min(35, len(previous), len(word))
        while shared < limit and previous[shared] == word[shared]:
            shared += 1
        out.append(B36[shared] + B36[entries[word]] + word[shared:])
        previous = word
    return " ".join(out)


def build() -> dict[str, int]:
    scowl = dictionary_words()
    ranked = ranked_words()
    print(f"    SCOWL:       {len(scowl)} words")
    print(f"    ngram ranks: {len(ranked)} words")

    # Membership is SCOWL's business, so start from SCOWL and nothing else.
    entries = {word: RARE for word in scowl}

    # Then let the counts rank the ones they have seen.
    graded = 0
    for rank, word in enumerate(ranked):
        if word in entries:
            entries[word] = tier_of(rank)
            graded += 1
    print(f"    {graded} of them have a real frequency "
          f"({100 * graded / len(entries):.0f}%); the rest rank as rare")

    modern = sorted(set(MODERN.split()))
    new_modern = [w for w in modern if w not in entries]
    rank_of = {word: n for n, word in enumerate(ranked)}
    for word in new_modern:
        # A supplement word still gets a real rank if the counts know it.
        entries[word] = tier_of(rank_of[word]) if word in rank_of else 18
    print(f"    + {len(new_modern)} supplement words "
          f"({len(modern) - len(new_modern)} of the {len(modern)} listed were "
          f"already in SCOWL)")
    return entries


HEADER = '''/* The spell checker's word list. GENERATED -- edit tools/build_dictionary.py.
 *
 * {count} English words, packed into one string: each entry is
 * <shared-prefix-length><frequency-tier><rest-of-word>, both numbers a single
 * base-36 digit, entries separated by spaces. Alphabetical order makes the
 * shared prefixes long, which is what keeps this to {bytes} bytes from
 * {plain}. The tier is a coarse measure of how common the word is, 0 for the
 * commonest, and is what orders the suggestions offered for a typo.
 *
 * It lives in the service worker rather than in the content scripts, because
 * content scripts run in every frame of every page and a list this size
 * loaded thirty times over for one page of adverts is pure waste. The worker
 * holds the only copy and hands it to a frame the first time somebody
 * actually puts a caret in a text box there.
 *
 * Built from a SCOWL-derived word list and Peter Norvig's ngram frequencies,
 * both permissively licensed. See NOTICE for the terms and attribution.
 */
export const WORD_COUNT = {count};
export const WORDS =
  '{words}';
'''


def render(entries: dict[str, int]) -> str:
    encoded = encode(entries)
    plain = sum(len(w) + 1 for w in entries)
    print(f"    {len(entries)} words, {len(encoded):,} bytes encoded "
          f"({len(encoded) / plain:.0%} of plain text)")

    # One string literal, but broken over many source lines so the file opens
    # in an editor and a diff of it means something.
    lines: list[str] = []
    line = ""
    for token in encoded.split(" "):
        if line and len(line) + len(token) + 1 > 96:
            lines.append(line)
            line = token
        else:
            line = f"{line} {token}" if line else token
    if line:
        lines.append(line)

    body = "' +\n  '".join(
        chunk + (" " if n < len(lines) - 1 else "") for n, chunk in enumerate(lines)
    )
    return HEADER.format(count=len(entries), bytes=f"{len(encoded):,}",
                         plain=f"{plain:,}", words=body)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true",
                        help="rebuild and compare with the committed file; write nothing")
    args = parser.parse_args()

    print("Building the spell checker's word list")
    text = render(build())

    if args.verify:
        if not OUT.exists():
            print(f"FAIL  {OUT.relative_to(ROOT)} does not exist")
            return 1
        if OUT.read_text(encoding="utf-8") != text:
            print(f"FAIL  {OUT.relative_to(ROOT)} is not what the generator produces")
            return 1
        print(f"OK    {OUT.relative_to(ROOT)} matches the generator")
        return 0

    OUT.write_text(text, encoding="utf-8")
    print(f"Wrote {OUT.relative_to(ROOT)}  ({OUT.stat().st_size:,} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
