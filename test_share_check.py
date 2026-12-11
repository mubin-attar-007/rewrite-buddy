"""Tests for prepare_to_share.py.

A secret scanner has two ways to fail and both are bad: missing a real key
means a leak, and crying wolf means nobody runs it. These tests pin down both
directions. Every "key" below is synthetic -- generated to match a shape, never
copied from a real credential.
"""
# share-check: contains-test-fixtures
#   The keys below are invented and have never been valid anywhere. They are
#   shaped like the real thing on purpose: that is the only way to prove the
#   scanner would catch the real thing. prepare_to_share.py reads the line
#   above and reports this file as declared rather than as a leak.
import importlib.util
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("pts", HERE / "prepare_to_share.py")
pts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pts)

passed = failed = 0


def check(name, cond, extra=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"  PASS  {name}")
    else:
        failed += 1
        print(f"  FAIL  {name}" + (f"  <- {extra}" if extra else ""))


def scan_text(content, filename="sample.py"):
    """Run the content scanner over one synthetic file."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / filename).write_text(content, encoding="utf-8")
        original = pts.ROOT
        pts.ROOT = root
        try:
            return pts.scan()
        finally:
            pts.ROOT = original


print("\n1. real-looking keys are caught")
# Shapes only, with no sequential runs, so they read as genuine.
CAUGHT = [
    ('x = "AIzaSyD9fK2mQ7xZpLnR8tV3wY6bH1jC5sE0gAb"', "Google classic"),
    ('x = "AQ.Ab8RN6K2mZq4Xp7Lv9Tc3Wy6Bh1Jd5Sg0E"', "Google newer"),
    ('x = "sk-or-v1-9fK2mQ7xZpL4nR8tV3wY6bH1jC5sE0gAd4Fh7Kp2Mv9Qr3Tx6Zb1Nc8Ly"', "OpenRouter"),
    ('x = "sk-ant-api03-9fK2mQ7xZpL4nR8tV3wY6bH1jC5sE0gA"', "Anthropic"),
    ('x = "ghp_9fK2mQ7xZpL4nR8tV3wY6bH1jC5sE0gAd4Fh"', "GitHub"),
    ('x = "AKIA9FK2MQ7XZPL4NR8T"', "AWS"),
    ("-----BEGIN RSA PRIVATE KEY-----", "private key block"),
    ('MY_API_KEY = "9fK2mQ7xZpL4nR8tV3wY6bH1jC5sE0gA"', "assigned secret"),
]
for content, label in CAUGHT:
    _, hits, _declared = scan_text(content)
    check(f"catches a {label} key", len(hits) == 1, f"{len(hits)} hits")

print("\n2. things that only look like keys are left alone")
QUIET = [
    ("token = self._stop_stream", "a variable assigned another variable"),
    ("self.api_key = settings.api_key", "an attribute copied from another"),
    ('API_KEY = ""', "an empty assignment"),
    ('API_KEY = "your-key-here"', "a placeholder"),
    ('# GEMINI_API_KEY=AIzaSyExample1234', "a commented example"),
    ('key = "AIzaSyB1234567890abcdefghijklmnopqrs"', "a sequential test fixture"),
    ('secret = "sk-or-v1-0123456789abcdef0123456789abcdef"', "another fixture"),
    ('password = "REDACTED"', "redacted output"),
    ("const apiKey = cfg.gemini.apiKey;", "a property read"),
    ('token = "aaaaaaaaaaaaaaaaaaaa"', "a repeated-character stub"),
    ("print(f'key={mask(key)}')", "a masked log line"),
]
for content, label in QUIET:
    _, hits, _declared = scan_text(content)
    check(f"ignores {label}", len(hits) == 0, f"flagged: {hits}")

print("\n3. files that are credentials by name")
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for name in [".env", "credentials.json", "server.pem", "id_rsa", ".npmrc"]:
        (root / name).write_text("x", encoding="utf-8")
    for name in [".env.example", "README.md", "main.py"]:
        (root / name).write_text("x", encoding="utf-8")
    original = pts.ROOT
    pts.ROOT = root
    try:
        named, _, _ = pts.scan()
    finally:
        pts.ROOT = original
    found = {p.name for p, _ in named}
    check("flags .env", ".env" in found)
    check("flags credentials.json", "credentials.json" in found)
    check("flags a .pem file", "server.pem" in found)
    check("flags an ssh private key", "id_rsa" in found)
    check("flags .npmrc", ".npmrc" in found)
    check("does NOT flag .env.example, which exists to be shared",
          ".env.example" not in found, str(found))
    check("does not flag ordinary source files",
          "README.md" not in found and "main.py" not in found, str(found))

print("\n4. the report never prints the secret itself")
secret = "AIzaSyD9fK2mQ7xZpLnR8tV3wY6bH1jC5sE0gAb"
_, hits, _declared = scan_text(f'x = "{secret}"')
check("a hit records only path, line and kind",
      len(hits) == 1 and len(hits[0]) == 3 and secret not in str(hits[0]),
      str(hits))

print("\n5. the scanner does not flag itself")
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    import shutil
    shutil.copy(HERE / "prepare_to_share.py", root / "prepare_to_share.py")
    original = pts.ROOT
    pts.ROOT = root
    try:
        named, hits, _ = pts.scan()
    finally:
        pts.ROOT = original
    # Its own patterns are full of key shapes.
    check("its own source is not reported", len(hits) == 0 and len(named) == 0,
          f"named={named} hits={hits}")

print("\n6. noisy directories are skipped")
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for folder in ["node_modules", ".git", "_shared_aside"]:
        (root / folder).mkdir()
        (root / folder / ".env").write_text("x", encoding="utf-8")
    original = pts.ROOT
    pts.ROOT = root
    try:
        named, _, _ = pts.scan()
    finally:
        pts.ROOT = original
    check("node_modules, .git and the aside folder are ignored",
          len(named) == 0, str([str(p) for p, _ in named]))

print("\n6b. near-miss lengths are still caught")
# The real blind spot this file missed: the Google pattern was pinned to the
# exact 39-character length of a live key, so anything a few characters off
# slipped through in silence. Lengths are ranges now, and these pin that down.
for label, line in [
    ("37 chars after the prefix", 'k = "AIzaSyB7qQ3xHnK2mVpL9rT4wYc8ZdF1jG6sN0aXe"'),
    ("exactly 35, the real length", 'k = "AIzaSyD9fK2mQ7xZpLnR8tV3wY6bH1jC5sE0gAb"'),
    ("a long variant", 'k = "AIza' + "Qw7Er9TyUi3OpAs5DfGh1JkLzXcVbNm8QwErTyUi" + '"'),
    ("a fine-grained GitHub PAT",
     'k = "github_pat_11ABCDEFG0aiesK04pQyO_' + "x" * 50 + '"'),
    # No sequential digit runs: "123456789012" reads as synthetic to the
    # heuristic, which is that heuristic working, not the pattern failing.
    # No sequential runs anywhere: "123456789012" and "AbCdEfGh..." both read as
    # synthetic to the heuristic, which is that heuristic working correctly on a
    # lazily-typed fixture rather than the pattern failing. A real token is random.
    ("a Slack bot token", 'k = "xoxb-48217390556-71process-Kq7Rm2Wd9Fv4Xn6Bz1Ct8Jp"'),
]:
    _, hits, _declared = scan_text(line)
    check(f"caught: {label}", len(hits) >= 1, f"{len(hits)} hits")

print("\n7. a file may declare that its keys are fixtures")
REAL_SHAPE = 'x = "AIzaSyD9fK2mQ7xZpLnR8tV3wY6bH1jC5sE0gAb"'

_, hits, declared = scan_text(f"{pts.DECLARE}\n{REAL_SHAPE}\n")
check("a declared file's key-shaped lines are not reported", len(hits) == 0,
      str(hits))
check("and the file is named in the declared list", len(declared) == 1,
      str([str(p) for p in declared]))

_, hits, declared = scan_text(f"# {pts.DECLARE}\n{REAL_SHAPE}\n")
check("the marker works inside a comment", len(hits) == 0 and len(declared) == 1)

_, hits, _ = scan_text(f"{REAL_SHAPE}\n")
check("an undeclared file with the same line IS reported", len(hits) == 1,
      str(hits))

# The marker has to be near the top, where a reader will see it. Burying it at
# the bottom of a long file would make it a hidden suppression.
buried = "\n".join(["pad"] * (pts.DECLARE_SCAN_LINES + 5) + [pts.DECLARE, REAL_SHAPE])
_, hits, declared = scan_text(buried)
check("a marker buried past the header does not count",
      len(hits) == 1 and len(declared) == 0, f"hits={hits} declared={declared}")

# The property that matters most: this must not become a way to ship a .env.
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / ".env").write_text(f"{pts.DECLARE}\nGEMINI_API_KEY=AIzaSyD9fK2mQ7xZpLnR8tV3wY6bH1jC5sE0gAb\n",
                               encoding="utf-8")
    original = pts.ROOT
    pts.ROOT = root
    try:
        named, _, _ = pts.scan()
    finally:
        pts.ROOT = original
    check("a .env CANNOT declare itself safe -- still reported by name",
          len(named) == 1, str([str(p) for p, _ in named]))

# And the declaration must be visible in the output, not applied silently.
import io as _io
import contextlib as _contextlib
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / "fixtures.py").write_text(f"{pts.DECLARE}\n{REAL_SHAPE}\n", encoding="utf-8")
    original, orig_argv = pts.ROOT, sys.argv
    pts.ROOT, sys.argv = root, ["prepare_to_share.py"]
    buf = _io.StringIO()
    try:
        with _contextlib.redirect_stdout(buf):
            code = pts.main()
    finally:
        pts.ROOT, sys.argv = original, orig_argv
    out = buf.getvalue()
    check("a clean run still exits 0", code == 0, f"exit={code}")
    check("the suppression is printed, not silent",
          "BY THEIR OWN DECLARATION" in out and "fixtures.py" in out, out[:200])
    check("the output never contains the fixture key", "AIzaSyD9fK2m" not in out)

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
