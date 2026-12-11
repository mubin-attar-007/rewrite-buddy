# Rewrite Buddy — Desktop (Windows)

System-wide AI rewriting. Select text in **any** Windows application, press a
hotkey, accept or reject the rewrite. Word, Outlook, Slack, Notepad, VS Code —
anywhere you can select and paste.

The companion to the Chrome extension in the folder above. Same prompts, same
providers, same behaviour; a test fails if the two ever drift apart.

## Install

Two ways. Pick one.

### A. The .exe — no Python needed

```
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r desktop/requirements.txt pyinstaller
cd desktop
..\.venv\Scripts\python.exe build_exe.py --check
```

Out comes `desktop/dist/RewriteBuddy.exe` — about 20 MB, one file, move it
anywhere. Python is baked in, so the machine running it needs nothing installed.

`--check` is worth keeping. It greps the finished binary for key-shaped strings
and inspects the bundle for a stray `.env`, because **a key baked into an exe you
hand to someone is a leaked key** and nothing about the file would show it.

`build_exe.py --clean` removes the build output.

### B. From source

```
pip install -r requirements.txt
```

Everything else is Python standard library.

Use the `.venv` above rather than your system Python if you can. Not only for
hygiene: PyInstaller bundles whatever it finds imported, so building from a
cluttered environment produces a needlessly fat exe.

## First run

Running the **.exe**: just run it. It goes straight to the system tray.

From **source**: double-click `Start Rewrite Buddy.bat` (no console window).

Settings opens automatically on first launch because no API key is set yet:

1. Pick **Google Gemini**
2. Paste your key from `aistudio.google.com/apikey`
3. **Test connection** — it does a real rewrite and shows you the result
4. **Save**

The app then lives in the system tray. Right-click the icon for Settings, Pause
or Quit.

### Where the key is read from

In this order, first one wins:

1. **Settings window** → `%APPDATA%\RewriteBuddy\config.json` — the normal path
2. A `GEMINI_API_KEY` environment variable
3. A `.env` file **beside the exe**, then one folder up, then the working directory

The key is never written into the exe, and never copied into `config.json` by
options 2 or 3 — so it keeps living in exactly one place.

### When it will not work

```
RewriteBuddy.exe --doctor
```

Checks dependencies, config, where your key came from (masked), the hotkey, the
clipboard, and does one real rewrite. The .exe has no console, so it shows the
report in a dialog **and** saves `rewrite-buddy-doctor.txt` next to itself —
a report you cannot copy out of a message box is no use in a bug report.

To launch it automatically when you sign in:

```powershell
.\add_to_startup.ps1          # undo with: .\add_to_startup.ps1 -Remove
```

## Use

Select text anywhere → **`Ctrl+Alt+K`** → pick an action → **Replace**
(or `Ctrl+Enter`). `Esc` closes without touching your text.

The hotkey is deliberately **different from the browser extension's
`Ctrl+Shift+K`**. A global hotkey is swallowed system-wide, so sharing one
would stop the extension's panel from ever opening in Chrome. In a browser, use
the extension; everywhere else, use this.

Same seven actions as the extension: Fix, Clarity, Shorten, Professional,
Friendly, Confident, Custom.

## How it works

```
Ctrl+Alt+K
   │
   ├─ remember the focused window and your current clipboard
   ├─ force every modifier key up      ← you are still holding Ctrl+Alt
   ├─ synthetic Ctrl+C
   ├─ wait for the clipboard sequence number to change
   │     no change → nothing was selected, say so and stop
   ├─ panel opens next to the cursor, result streams in
   │
   └─ you press Replace
         ├─ put the rewrite on the clipboard
         ├─ restore focus to the original window
         ├─ VERIFY that window really is focused   ← see below
         ├─ synthetic Ctrl+V
         └─ put your old clipboard back
```

Three details that are easy to get wrong, and are handled here:

- **Modifiers are forced up before the copy.** You are still holding `Ctrl+Alt`
  when the hotkey fires. A synthetic `Ctrl+C` on top of that arrives as
  `Ctrl+Alt+C`, which is a different command in many applications.
- **Clipboard change is detected by sequence number**, not by comparing text.
  Comparing text cannot tell "copied the same thing again" from "copy did
  nothing".
- **Focus is verified before pasting.** Windows can refuse to hand focus back
  (its foreground lock), and you may have clicked elsewhere while the panel was
  open. Pasting blindly would type your rewrite into the wrong application. If
  the target is not focused, the app stops, leaves the rewrite on your clipboard
  and tells you to press `Ctrl+V` yourself.

## Files

```
rewrite_buddy.py   tray, hotkey, orchestration, the copy/paste dance
winapi.py          ctypes Win32: hotkeys, clipboard, SendInput, focus, monitors
core.py            config + prompts (mirrors ../extension/background/prompts.js)
providers.py       Gemini, OpenRouter, Ollama — streaming
ui.py              tkinter panel and settings window
test_*.py          see Tests
```

Config lives at `%APPDATA%\RewriteBuddy\config.json`. Saves are atomic, and a
corrupt file falls back to defaults rather than refusing to start.

## Known limits

- **Windows only.** The whole mechanism is Win32.
- **Elevated apps.** If the target application runs as Administrator and this
  app does not, Windows (UIPI) silently blocks synthetic keystrokes. Run both at
  the same privilege level.
- **The clipboard is used as the transport.** Your previous clipboard is
  restored about half a second after pasting. Turn that off in Settings if it
  interferes with a clipboard manager.
- **No inline underlines.** This is the rewrite half only — pair it with
  [Harper](https://writewithharper.com/) for live spell/grammar checking.
- **Apps where `Ctrl+C` is not copy** (some terminals, remote-desktop sessions,
  DRM-protected viewers) will not work.
- Selections are capped at 8,000 characters.

## Tests

```
python run_tests.py
```

82 checks across four files, no API key and no network needed:

- **test_core.py** — shells out to node and proves this app and the extension
  build **byte-identical prompts**, plus config round-trip, corrupt-config
  recovery, and output cleanup.
- **test_providers.py** — all three providers against stubbed HTTP: SSE parsing,
  request shape, key placement, error mapping, safety blocks, cancellation.
- **test_e2e.py** — the real tkinter panel driven through streaming, replace,
  custom instructions and errors; then a genuine synthetic `Ctrl+C` / `Ctrl+V`
  round trip against a live window.
- **test_app.py** — registers a real Windows hotkey and proves it by having a
  second listener refused, then released and re-claimed.

The keystroke round trip **skips** rather than fails when Windows' foreground
lock prevents the test from taking focus (it will, if you are using another
window while it runs). It checks the foreground window's title before sending
any keystroke, so a test run can never type into your editor.
