"""Build RewriteBuddy.exe — a single file, no Python needed to run it.

    python build_exe.py            # build
    python build_exe.py --check    # build, then verify the result
    python build_exe.py --verify   # verify the exe that is already there

Run it with the project's virtual environment:

    ..\\.venv\\Scripts\\python.exe build_exe.py --check

Why a script instead of a documented PyInstaller command line: the flags below
are not optional decorations. `--windowed` is required because this is a tray
app and a console window would be permanent clutter; the two hidden imports are
required because PyInstaller's static analysis cannot see them (pystray picks
its backend at run time, and PIL finds tkinter through a shim); and the icon has
to be a .ico, which this generates from the extension's PNGs. A build done by
hand will eventually be done wrong, and the way it fails -- a tray icon that
never appears -- looks nothing like a packaging mistake.

The one rule this enforces: THE API KEY IS NEVER BUNDLED. Nothing from a .env
is added as data, and --check greps the finished binary to prove it.
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ENTRY = HERE / "rewrite_buddy.py"
ICON = HERE / "rewrite_buddy.ico"
DIST = HERE / "dist"
EXE = DIST / "RewriteBuddy.exe"

# Collected from a run and pinned, so a missing backend is a build error rather
# than a tray icon that silently never appears.
HIDDEN_IMPORTS = [
    "pystray._win32",        # chosen at run time, so analysis cannot see it
    "PIL._tkinter_finder",   # PIL reaches tkinter through this shim
    "dukpy",                 # imported only when live underlining is on
    "_dukpy",                # dukpy's compiled half
]

# The checking engine, shipped as its own source. These are the extension's
# files, read from the extension, so there is one copy in the repository and
# the desktop app cannot drift away from the browser one. They are checked for
# by --check, because an exe without them underlines nothing and says nothing.
ENGINE_FILES = [
    (ROOT / "extension" / "content" / "rules.js", "engine"),
    (ROOT / "extension" / "content" / "phrases.js", "engine"),
    (ROOT / "extension" / "content" / "checker.js", "engine"),
    (ROOT / "extension" / "content" / "aiedits.js", "engine"),
    (ROOT / "extension" / "background" / "dictionary.js", "engine"),
]

# Nothing here is imported by the app; excluding them keeps the binary smaller
# and the build faster. Test-only and scientific packages are the usual
# stowaways when a developer's environment is not clean -- which is a good
# reason to build from the project's .venv.
EXCLUDES = ["pytest", "numpy", "matplotlib", "pandas", "setuptools", "wheel"]


def make_icon() -> Path | None:
    """Turn the extension's PNG icons into the .ico Windows wants.

    Generated rather than committed so the exe icon can never drift from the
    extension's, and so there is one source of truth for the artwork.
    """
    try:
        from PIL import Image
    except ImportError:
        print("  ! Pillow is not installed, building without an icon")
        return None

    sources = [ROOT / "extension" / "icons" / f"icon{n}.png" for n in (128, 48, 32, 16)]
    found = [p for p in sources if p.exists()]
    if not found:
        print("  ! no PNG icons found, building without one")
        return None

    image = Image.open(found[0]).convert("RGBA")
    image.save(ICON, format="ICO",
               sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print(f"  icon   {ICON.name} from {found[0].name} ({image.size[0]}px)")
    return ICON


def exe_is_locked() -> bool:
    """Is the exe we are about to overwrite currently running?

    Windows will not let anything replace a running executable, and PyInstaller
    meets that as a PermissionError thirty lines deep in its own traceback --
    which tells you nothing about the tray icon sitting in your taskbar.

    Asked by opening the file for writing without writing anything. Windows
    opens a running image with read sharing only, so this is refused for
    exactly as long as the build would be. Renaming the file to itself is NOT
    a usable probe: Windows allows it even while the file is running.
    """
    if not EXE.exists():
        return False
    try:
        with open(EXE, "r+b"):
            return False
    except OSError:
        return True


def build() -> int:
    if not ENTRY.exists():
        print(f"ERROR: {ENTRY} not found")
        return 1
    if exe_is_locked():
        print("ERROR: Rewrite Buddy is running, so its .exe cannot be replaced.\n"
              f"       {EXE}\n"
              "       Right-click the tray icon and choose Quit, then run this again.\n"
              "       (A packaged build shows two processes of the same name: the\n"
              "       PyInstaller loader and the app it starts. Quitting ends both.)")
        return 1
    try:
        import PyInstaller  # noqa: F401
    except ImportError:
        print("ERROR: PyInstaller is not installed in this interpreter.\n"
              f"       This is {sys.executable}\n"
              "       Try:  ..\\.venv\\Scripts\\python.exe -m pip install pyinstaller")
        return 1

    icon = make_icon()

    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean",
        "--onefile",       # one file the user can move anywhere
        "--windowed",      # tray app: no console window, ever
        "--name", "RewriteBuddy",
        # The tray image. No .env, no config, no key -- see --check.
        "--add-data", f"{ROOT / 'extension' / 'icons' / 'icon128.png'};icons",
    ]
    # dukpy ships JavaScript of its own next to its compiled half, and a
    # --hidden-import does not bring data files with it. Without this the exe
    # starts, the tray works, and the first check fails with a missing
    # process_runtime.js -- which --doctor reports, and this line prevents.
    cmd += ["--collect-data", "dukpy"]
    for source, folder in ENGINE_FILES:
        if not source.is_file():
            print(f"  ! missing engine file {source}; live underlining will be off")
            continue
        cmd += ["--add-data", f"{source};{folder}"]
    if icon:
        cmd += ["--icon", str(icon)]
    for name in HIDDEN_IMPORTS:
        cmd += ["--hidden-import", name]
    for name in EXCLUDES:
        cmd += ["--exclude-module", name]
    cmd.append(str(ENTRY))

    print(f"  python {sys.executable}")
    print(f"  venv   {sys.prefix != sys.base_prefix}")
    print("  building (this takes about half a minute)...")
    result = subprocess.run(cmd, cwd=HERE, capture_output=True, text=True)
    if result.returncode != 0:
        print("\nBUILD FAILED\n")
        print(result.stdout[-3000:])
        print(result.stderr[-3000:])
        return result.returncode

    if not EXE.exists():
        print(f"\nBUILD REPORTED SUCCESS BUT {EXE} IS MISSING")
        return 1

    print(f"\n  built  {EXE}")
    print(f"         {EXE.stat().st_size / 1_048_576:.1f} MB")
    return 0


def verify() -> int:
    """Checks worth running on every build, because each failure is silent."""
    print("\nverifying")
    failures = 0

    def check(name: str, ok: bool, detail: str = "") -> None:
        nonlocal failures
        if ok:
            print(f"  [OK] {name}")
        else:
            failures += 1
            print(f"  [!!] {name}" + (f"  <- {detail}" if detail else ""))

    check("the exe exists", EXE.exists())
    if not EXE.exists():
        return 1
    check("it is a real binary, not a stub", EXE.stat().st_size > 5_000_000,
          f"{EXE.stat().st_size} bytes")

    blob = EXE.read_bytes()

    # The whole point. A key baked into a binary you hand to someone is a
    # leaked key, and nothing about the exe would show it.
    import re
    patterns = {
        "Google (AIza)": rb"AIza[0-9A-Za-z_-]{30,}",
        "Google (AQ.)": rb"AQ\.[A-Za-z0-9_-]{25,}",
        "OpenRouter": rb"sk-or-v1-[A-Za-z0-9]{32,}",
        "OpenAI/Anthropic": rb"sk-(?:ant-|proj-)?[A-Za-z0-9_-]{25,}",
    }
    for label, pattern in patterns.items():
        check(f"no {label} key inside the binary", not re.search(pattern, blob), "FOUND ONE")

    # A .env bundled as data would be read from the temp extraction folder and
    # would travel with the exe to whoever gets a copy.
    try:
        from PyInstaller.archive.readers import CArchiveReader
        entries = list(CArchiveReader(str(EXE)).toc)
        bundled = [e for e in entries if ".env" in str(e).lower()]
        check("no .env bundled as a data file", not bundled, str(bundled))
        check("the tray icon IS bundled",
              any("icon128" in str(e) for e in entries), "tray icon missing")
        # Without these the app starts, the tray works and live underlining
        # silently never finds a mistake -- the worst kind of broken build.
        for source, _ in ENGINE_FILES:
            check(f"the checker's {source.name} IS bundled",
                  any(source.name in str(e) for e in entries),
                  f"{source.name} missing")
        check("the JavaScript engine's own runtime IS bundled",
              any("process_runtime" in str(e) for e in entries),
              "dukpy's data files are missing; live underlining would fail")
    except Exception as exc:                        # noqa: BLE001
        print(f"  [--] could not read the archive ({exc!r}); skipping two checks")

    print(f"\n{'all checks passed' if not failures else f'{failures} CHECK(S) FAILED'}")
    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true",
                        help="verify the built exe (recommended)")
    parser.add_argument("--verify", action="store_true",
                        help="verify the exe already in dist/ and build nothing")
    parser.add_argument("--clean", action="store_true",
                        help="delete build/ and dist/ and stop")
    args = parser.parse_args()

    if args.clean:
        for path in (HERE / "build", DIST, ICON, HERE / "RewriteBuddy.spec"):
            if path.is_dir():
                shutil.rmtree(path, ignore_errors=True)
                print(f"  removed {path}")
            elif path.exists():
                path.unlink()
                print(f"  removed {path}")
        return 0

    if args.verify:
        # Reading the exe is not replacing it, so this works with the app
        # running -- which is when someone is most likely to want it. The
        # question "is my key inside the file I am about to send someone?"
        # should never require quitting the app, let alone a rebuild.
        return verify()

    code = build()
    if code == 0 and args.check:
        code = verify()
    if code == 0:
        print("\nTo use it:")
        print("  1. Move RewriteBuddy.exe wherever you like.")
        print("  2. Run it. It sits in the system tray.")
        print("  3. Right-click the tray icon -> Settings -> paste your API key.")
        print("     (Or drop a .env next to the exe. Both work; the key is never")
        print("      stored inside the exe.)")
        print("  4. Select text anywhere, press Ctrl+Alt+K.")
        print("\nIf something is wrong:  RewriteBuddy.exe --doctor")
        print("  It shows a report and saves rewrite-buddy-doctor.txt beside the exe.")
    return code


if __name__ == "__main__":
    sys.exit(main())
