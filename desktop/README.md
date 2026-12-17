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

`build_exe.py --verify` runs those same checks on the exe already in `dist/`,
without building anything. Reading a file is not replacing it, so it works with
the app running — which is when you are most likely to ask the question.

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

### Underline mistakes as I type

Off until you switch it on, from the tray icon. Once on, mistakes are underlined
in place in whatever you are typing in — Word, Outlook, a browser, an editor —
in the same colours the extension uses: red for wrong, blue for hard to read,
green for bland, purple for the wrong register.

It reads the focused control through the Windows accessibility API, checks the
text **in this process** with the extension's own checker, and draws on a
see-through window that clicks pass straight through. Spelling, punctuation and
style never leave the machine — grammar does, and has its own switch; see below.
Password boxes and read-only text are never read.

To change something, point at it. A card opens under the underlined word with up
to three corrections, **Ignore** and **Add to dictionary**; clicking one types it
into the document in place. A circle sits in the bottom-right corner of the box
you are typing in — green when there is nothing to fix, otherwise the number of
suggestions in the colour of the most serious — and clicking it lists them all,
each a click away from being applied. Neither window ever takes the foreground,
so the caret never moves and your typing is never interrupted.

Or do all of it from the keyboard, in whatever application you are typing in:

| Key | Does |
|---|---|
| `Ctrl+Alt+.` | The next suggestion — opens its card, wrapping round at the end |
| `Ctrl+Alt+,` | The previous one |
| `Ctrl+Alt+Enter` | Take the correction the card is showing |
| `Ctrl+Alt+Backspace` | Dismiss that suggestion |

A card opened with a key stays put while you read it, and hands control back to the
pointer the moment the pointer actually moves. These four are held only while
underlining is on, so switching the feature off gives the shortcuts back to the rest
of the machine; if another program already owns one, that one is skipped and reported
and the others carry on.

**Style suggestions are off by default.** A misspelling is a fact; whether a sentence
is too long is an opinion, and an opinion offered unasked in a chat box or a commit
message is nagging. Switch them on in Settings when you are writing something that
wants them. They used to be on, and a settings file written before this has them
switched off once, the first time the new version reads it -- a changed default is
no use to anyone who already has a file with the old one in it. Switch them back on
and they stay on.

**Ignore dismisses the mistake, not one engine's opinion of it.** Dismissing a
misspelling does not leave the model free to underline the same word again a second
later.

`Ctrl+Alt+K` over a selection still does a full rewrite, as before.

**Spelling is local; grammar is the model's job.** The word list runs in this
process, offline, and underlines a typo the moment you make one. When the
typing stops for a second, the paragraph goes to whichever model you have
configured and comes back corrected; what changed becomes more underlines.
That split is not a preference, it is a measurement: on the BEA-2019
benchmark the local checker finds 88% of misspellings and about 1% of the
mistakes in punctuation, verbs and articles, which together are more than
half of everything a proofreader marks.

Turn grammar checking off in Settings and the app is entirely local again.

`RewriteBuddy.exe --doctor` reports whether the checker, the word list and the
accessibility layer are all working.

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
uia.py             reads other applications' text through UI Automation
jsengine.py        runs ../extension/content/checker.js inside this process
overlay.py         the click-through window the underlines are drawn on
aicheck.py         asks the model about the paragraph, on its own thread
card.py            the fix-it card, and the window plumbing it shares
badge.py           the circle in the corner of the box, and the list it opens
live.py            the loop joining those five: read, check, place, draw, fix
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
- **The card and the circle are pointer-driven.** There is no keyboard route to
  either; `Ctrl+Alt+K` over a selection is still the keyboard route to a rewrite.
- **Grammar checking sends the paragraph you are editing to your model**, and a
  free API key will rate-limit it. The checker backs off and keeps going;
  spelling never stops, because it never left the machine.
- **A correction is typed, not pasted.** An application that filters synthetic
  input can refuse it, in which case nothing happens rather than something
  landing in the wrong place.
- **Some applications tell Windows nothing about their text.** Anything built on
  a standard edit control, Word, a browser and Electron apps are all readable; a
  few that draw their own text are not, and stay unmarked rather than wrongly
  marked.
- **Live underlining needs `dukpy`.** It is in `requirements.txt`. Without it the
  app runs exactly as before and `--doctor` says why the feature is unavailable.
- **Apps where `Ctrl+C` is not copy** (some terminals, remote-desktop sessions,
  DRM-protected viewers) will not work.
- Selections are capped at 8,000 characters.

## Tests

```
python run_tests.py
```

757 checks across thirteen files, no API key and no network needed. A few need the
test window to take focus, which Windows refuses to a background process; a run
started from another window reports those as skipped rather than failed.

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
- **test_jsengine.py** — that this app really runs the extension's checker:
  the whole 275,114-word list, the same suggestions, offsets that survive an
  emoji, and 2,730 characters checked well inside the 550ms typing budget.
- **test_uia.py** — a real Win32 edit control, created by the test and read back
  through UI Automation, including the provider that returns `\r\n` and counts
  it as one character.
- **test_overlay.py** — the window styles Windows actually reports: clicks pass
  through, it cannot be activated, it is not in Alt-Tab, and creating it does
  not move the foreground away from a window placed in front of it.
- **test_card.py** — the card against Windows: that the pointer really lands on
  it, that it never takes the foreground, and that it is where it says it is.
- **test_badge.py** — the circle and its list: where the dot goes for a field
  half off the screen, what colour a mixture of issues gives it, that the
  pointer hits the round part, and that clicking a row runs that row's fix.
- **test_aicheck.py** — the model's half against a stubbed provider: the
  throttle, the backoff when the quota runs out, what happens to a reply that
  is not a correction, and the diff that turns corrected text into underlines.
- **test_live.py** — the live loop one tick at a time, mostly its refusals.

The keystroke round trip **skips** rather than fails when Windows' foreground
lock prevents the test from taking focus (it will, if you are using another
window while it runs). It checks the foreground window's title before sending
any keystroke, so a test run can never type into your editor.
