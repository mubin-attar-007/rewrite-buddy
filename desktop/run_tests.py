"""Run every desktop test file and report a grand total.

Exit code 0 only if every suite passed.

Output is captured and echoed rather than inherited, for two reasons: the
parent's own prints are buffered when stdout is a pipe, which scrambled the
ordering and made a failure look like it produced no output at all; and
capturing lets a failing suite's FAIL lines be repeated at the end, so an
intermittent failure leaves evidence instead of a mystery.
"""
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FILES = ["test_core.py", "test_providers.py", "test_reliability.py",
         "test_ui.py", "test_app.py", "test_e2e.py",
         "test_jsengine.py", "test_uia.py", "test_overlay.py",
         "test_card.py", "test_badge.py", "test_live.py",
         "test_aicheck.py"]

SUMMARY = re.compile(r"(\d+) passed, (\d+) failed(?:, (\d+) skipped)?")

totals = {"passed": 0, "failed": 0, "skipped": 0}
bad = []
evidence = []

# Children must not buffer either, or their output arrives out of order.
env = {**os.environ, "PYTHONUNBUFFERED": "1"}

for name in FILES:
    print("=" * 62)
    print(name)
    print("=" * 62, flush=True)

    res = subprocess.run(
        [sys.executable, "-u", str(HERE / name)],
        cwd=HERE, env=env, capture_output=True, text=True,
    )
    output = (res.stdout or "") + (res.stderr or "")
    print(output.rstrip(), flush=True)

    match = None
    for match in SUMMARY.finditer(output):
        pass                                  # keep the last summary line
    if match:
        totals["passed"] += int(match.group(1))
        totals["failed"] += int(match.group(2))
        totals["skipped"] += int(match.group(3) or 0)

    if res.returncode != 0:
        bad.append(name)
        failures = [ln for ln in output.splitlines() if ln.lstrip().startswith("FAIL")]
        if not failures:
            # No FAIL line but a non-zero exit: a crash or an early exit. Keep
            # the tail, which is where the traceback will be.
            failures = output.strip().splitlines()[-12:] or [
                f"(no output; exit code {res.returncode})"]
        evidence.append((name, failures))
    print(flush=True)

print("=" * 62)
print(f"{totals['passed']} passed, {totals['failed']} failed, "
      f"{totals['skipped']} skipped across {len(FILES)} suites")

if bad:
    print("=" * 62)
    print("FAILED:", ", ".join(bad))
    for name, lines in evidence:
        print(f"\n-- {name} " + "-" * (58 - len(name)))
        for line in lines:
            print("  " + line.strip())
    sys.exit(1)

print("All desktop tests passed.")
