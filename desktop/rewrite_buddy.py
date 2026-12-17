"""Rewrite Buddy — system-wide AI rewriting for Windows.

Select text in any application, press the hotkey, accept or reject the rewrite.

Threading:
  main thread   tkinter mainloop (every widget call happens here)
  tray thread   pystray icon
  hotkey thread Win32 message loop (RegisterHotKey is thread-affine)
  live thread   reads the focused control and checks it (live.py)
  workers       clipboard capture and model streaming
Worker threads touch the UI only through root.after(0, ...).
"""

from __future__ import annotations

import ctypes
import os
import sys
import threading
import time
import tkinter as tk
import traceback
from pathlib import Path
from tkinter import messagebox

import core
import envfile
import aicheck
import badge as badgewin
import card as cardwin
import jsengine
import live as livecheck
import overlay as overlaywin
import providers
import reliability
import ui
import winapi

APP_TITLE = "Rewrite Buddy"
MUTEX_NAME = "Global\\RewriteBuddy_SingleInstance_v1"

# "no argument given" has to be distinguishable from "restore None", which is
# what an empty clipboard reads as.
_UNSET = object()

COPY_TIMEOUT = 1.0          # how long to wait for Ctrl+C to land
FOCUS_SETTLE = 0.12         # pause after restoring focus, before pasting
CLIPBOARD_RESTORE_DELAY = 0.45  # must outlast the target app's paste


def icon_candidates() -> list[Path]:
    """Where icon128.png might be, best guess first.

    Frozen, build_exe.py bundles it and PyInstaller unpacks it to
    sys._MEIPASS/icons -- NOT beside the exe, and NOT where __file__ points
    once you walk up a level. From source it lives with the extension, which
    ships the same artwork. Both are tried because a wrong guess here costs
    the user the tray icon, and the tray icon is the only way to quit.
    """
    here = Path(__file__).resolve().parent
    bundled = getattr(sys, "_MEIPASS", None)
    paths = []
    if bundled:
        paths.append(Path(bundled) / "icons" / "icon128.png")
    paths.append(here.parent / "extension" / "icons" / "icon128.png")
    paths.append(here / "icons" / "icon128.png")
    return paths


def already_running(name: str = MUTEX_NAME) -> bool:
    """Is another process holding the single-instance mutex?

    The name is a parameter so a test can claim one of its own: asserting on
    the real name would mean the test passes or fails depending on whether the
    user happens to have Rewrite Buddy open, which is no kind of test.
    """
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    handle = kernel32.CreateMutexW(None, False, name)
    if not handle:
        return False
    return ctypes.get_last_error() == 183  # ERROR_ALREADY_EXISTS


class App:
    def __init__(self):
        self.cfg = core.load_config()
        self.theme = ui.Theme.current()

        self.log = reliability.setup_logging(
            core.config_dir() / "logs", bool(self.cfg.get("verboseLogging")))
        self.cache = reliability.ResponseCache(
            max_entries=int(self.cfg.get("cacheEntries") or 200),
            ttl_seconds=float(self.cfg.get("cacheTtlSeconds") or 3600))
        self.limiter = reliability.RateLimiter(
            per_minute=int(self.cfg.get("rateLimitPerMinute") or 12))
        self.log.info("starting; provider=%s key-source=%s",
                      self.cfg["provider"], providers.key_source(self.cfg, self.cfg["provider"]))

        self.root = tk.Tk()
        self.root.withdraw()
        self.root.title(APP_TITLE)

        self.panel: ui.RewritePanel | None = None
        self.settings: ui.SettingsWindow | None = None

        self.target_hwnd = 0
        self.saved_clipboard = None
        # True between taking the user's clipboard and handing it back. A
        # second hotkey press while a panel is open must not mistake the first
        # capture for the user's own text.
        self.clipboard_held = False
        # What the clipboard sequence number was when we last put something
        # there. If it has moved on, the user has copied something themselves
        # and ours is no longer the thing to put back.
        self.clipboard_seq = 0
        self.original_text = ""
        self.paused = False

        self._stop_stream = threading.Event()
        self._busy = threading.Lock()

        self.hotkey_listener = None
        self.hotkey_thread = None
        self.tray = None

        # Live underlining. All three stay None until someone switches it on,
        # so an app that never uses it never pays for the word list.
        self.engine = None
        self.overlay = None
        self.card = None
        self.badge = None
        self.panel = None
        self.ai = None
        self.live = None
        self.live_problem = ""
        self.live_loading = False

    # ----------------------------- hotkey -----------------------------------

    # The keys that walk the underlines. They exist because the card and the
    # circle were reachable only with a pointer: a keyboard user could see
    # every suggestion and open none of them. Registered only while
    # underlining is on, so the app does not hold three global keys hostage
    # for a feature that is switched off.
    LIVE_KEYS = (
        ("Ctrl+Alt+.", "cycle", 1),          # the next suggestion
        ("Ctrl+Alt+,", "cycle", -1),         # the previous one
        ("Ctrl+Alt+Enter", "apply", 0),      # take the correction shown
        ("Ctrl+Alt+Backspace", "ignore", 0),  # dismiss the suggestion shown
    )

    def live_hotkeys(self):
        """[(Hotkey, callback)] for the keys that walk the underlines."""
        if not self.cfg.get("liveUnderline"):
            return []
        out = []
        for spec, what, step in self.LIVE_KEYS:
            try:
                key = winapi.Hotkey.parse(spec)
            except ValueError:
                continue
            out.append((key, self._live_key(what, step)))
        return out

    def _live_key(self, what: str, step: int):
        """A hotkey handler that does nothing unless underlining is running."""
        def pressed():
            if self.paused or self.live is None or not self.live.running:
                return
            if what == "cycle":
                self.live.cycle(step)
            elif what == "apply":
                self.live.apply_shown()
            else:
                self.live.ignore_shown()
        return pressed

    def start_hotkey(self) -> tuple[bool, str]:
        try:
            hotkey = winapi.Hotkey.parse(self.cfg["hotkey"])
        except ValueError as e:
            return False, f"{self.cfg['hotkey']!r} is not a usable hotkey: {e}"

        self.hotkey_listener = winapi.HotkeyListener(
            hotkey, self.on_hotkey, self.live_hotkeys())
        self.hotkey_thread = threading.Thread(
            target=self.hotkey_listener.run, name="hotkey", daemon=True)
        self.hotkey_thread.start()

        if not self.hotkey_listener.wait_until_ready():
            return False, self.hotkey_listener.error or "Could not register the hotkey."
        return True, hotkey.label

    def sync_live_keys(self) -> None:
        """Hold the walk-the-underlines keys only while underlining is on.

        Three global hotkeys reserved for a switched-off feature would be
        taken from every other program on the machine for nothing, so they
        come and go with the feature. Re-registering means restarting the
        listener thread, which is why this does nothing unless what we hold
        and what we want have actually diverged.
        """
        listener = self.hotkey_listener
        if listener is None:
            return
        wanted = bool(self.cfg.get("liveUnderline"))
        if wanted == bool(listener.extras):
            return
        ok, info = self.restart_hotkey()
        if not ok:
            self.log.warning("re-registering the hotkey failed: %s", info)
            self._notify(f"The hotkey stopped working: {info}")
            return
        refused = self.hotkey_listener.refused if self.hotkey_listener else []
        if refused:
            self.log.warning("hotkeys refused: %s", ", ".join(refused))
            self._notify("Another program already uses "
                         + ", ".join(refused)
                         + ". Everything else still works.")

    def restart_hotkey(self):
        if self.hotkey_listener:
            self.hotkey_listener.stop()
        if self.hotkey_thread:
            self.hotkey_thread.join(timeout=1.5)
        return self.start_hotkey()

    def on_hotkey(self):
        if self.paused:
            return
        threading.Thread(target=self._hotkey_work, name="capture", daemon=True).start()

    # --------------------------- selection capture ---------------------------

    def _hotkey_work(self):
        if not self._busy.acquire(blocking=False):
            return
        saved = None
        try:
            hwnd = winapi.get_foreground_window()
            saved = winapi.get_clipboard_text()
            seq_before = winapi.clipboard_sequence()

            # The user is still holding the hotkey's modifiers; a synthetic
            # Ctrl+C on top of them would read as Ctrl+Alt+C in the target app.
            winapi.release_modifiers()
            if not winapi.send_ctrl("c"):
                # A short count means another thread is holding input. Release
                # again: the Ctrl we pressed may have gone in on its own, and a
                # latched Ctrl affects every app on the machine.
                winapi.release_modifiers()
                if winapi.clipboard_sequence() != seq_before:
                    # SendInput reports how many events it inserted, so a short
                    # count can still mean a complete Ctrl+C went in and took
                    # the user's clipboard with it. Put theirs back -- but only
                    # if something actually moved, because an unconditional
                    # write here would spend a sequence number for nothing.
                    self._restore_clipboard(saved)
                self.root.after(0, lambda: self._notify(
                    "Windows blocked the keystroke -- another program is holding "
                    "input. Try the hotkey again in a moment."))
                return

            deadline = time.time() + COPY_TIMEOUT
            copied = False
            while time.time() < deadline:
                if winapi.clipboard_sequence() != seq_before:
                    copied = True
                    break
                time.sleep(0.02)

            if not copied:
                # The elevation case lands here, not in the send_ctrl check
                # above: Microsoft documents a UIPI block as silent, so the
                # keystroke is reported as delivered and simply does nothing.
                # Saying only "select some text" sent a user whose selection
                # was fine hunting for a problem that was not there.
                self.root.after(0, lambda: self._notify(
                    "Nothing was copied. Select some text first, then press the "
                    "hotkey.\n\nIf that app is running as administrator, Rewrite "
                    "Buddy has to be too -- Windows blocks keystrokes into it "
                    "without saying so."))
                return

            time.sleep(0.04)  # let the source app finish publishing formats
            text = winapi.get_clipboard_text()
            if not text or not text.strip():
                # Something was copied -- an image, say -- so the clipboard did
                # change and the user's own content needs putting back.
                self._restore_clipboard(saved)
                self.root.after(0, lambda: self._notify(
                    "That selection has no text in it."))
                return

            cap = int(self.cfg.get("maxChars") or 8000)
            if len(text) > cap:
                self._restore_clipboard(saved)
                msg = f"That selection is {len(text):,} characters. Select at most {cap:,}."
                self.root.after(0, lambda: self._notify(msg))
                return

            self.target_hwnd = hwnd
            # Keep the FIRST capture's saved value. Press the hotkey again
            # because you picked the wrong selection and `saved` is now the
            # first capture, not anything the user ever copied.
            if not self.clipboard_held:
                self.saved_clipboard = saved
                self.clipboard_held = True
            self.clipboard_seq = winapi.clipboard_sequence()
            self.original_text = text
            self.root.after(0, self._open_panel)
        except Exception:
            traceback.print_exc()
            self._restore_clipboard(saved)
            self.root.after(0, lambda: self._notify("Something went wrong capturing the selection."))
        finally:
            self._busy.release()

    def _restore_clipboard(self, saved=_UNSET, seq=None):
        """Put back whatever the user had copied before we took the clipboard.

        Reading a selection out of another Windows application means pressing
        Ctrl+C for the user, which overwrites their clipboard. Every path that
        does not deliberately leave something there has to undo that, or
        pressing the hotkey and then changing your mind quietly costs them what
        they had copied -- with no hint that this app was what took it.

        Not unconditionally, though. The panel has no timeout and no
        close-on-focus-loss, so it can sit open while the user goes off and
        copies something else; writing our text over theirs would be the same
        theft in the other direction. The clipboard sequence number says
        whether what we put there is still what is there.
        """
        if saved is _UNSET:
            if not self.clipboard_held:
                return
            saved = self.saved_clipboard
            seq = self.clipboard_seq
            self.clipboard_held = False
            self.saved_clipboard = None
        if saved is None or not self.cfg.get("restoreClipboard"):
            return
        if seq is not None and winapi.clipboard_sequence() != seq:
            self.log.info("clipboard moved on; leaving the user's own copy alone")
            return
        try:
            if not winapi.set_clipboard_text(saved):
                self.log.warning("could not put the user's clipboard back")
            elif self.clipboard_held:
                # This was a bail-out between two captures, so we still owe the
                # user the FIRST capture's saved value. Writing just now
                # advanced the real sequence number; if the watermark does not
                # move with it, the restore that finally pays that debt will
                # compare against a stale number, decide the user copied
                # something of their own, and leave our text on their clipboard
                # for good.
                self.clipboard_seq = winapi.clipboard_sequence()
        except Exception:
            self.log.warning("could not put the user's clipboard back", exc_info=True)

    def _notify(self, message):
        if self.tray:
            try:
                self.tray.notify(message, APP_TITLE)
                return
            except Exception:
                pass
        messagebox.showinfo(APP_TITLE, message)

    # -------------------------------- panel ----------------------------------

    def _open_panel(self):
        self._close_panel()
        provider = providers.get_provider(self.cfg["provider"])
        label = provider["label"] if provider else self.cfg["provider"]

        self.panel = ui.RewritePanel(
            self.root, self.theme, core.ACTIONS, label,
            self.cfg["defaultAction"], self.cfg["customInstruction"],
            self.original_text,
            callbacks={
                "run": self.run_action,
                "accept": self.accept,
                "copy": self.copy_only,
                "retry": self.retry_action,
                "close": self._dismiss_panel,
                "auto_replace": bool(self.cfg.get("autoReplace")),
            },
        )
        self.panel.show_near_cursor()

        if self.cfg["defaultAction"] == "custom":
            self.panel.set_placeholder("Type an instruction and press Enter.")
        else:
            self.run_action(self.cfg["defaultAction"], self.cfg["customInstruction"])

    def _close_panel(self):
        self._stop_stream.set()
        if self.panel:
            self.panel.destroy()
            self.panel = None

    def _dismiss_panel(self):
        """Esc or the close button: the user wants nothing from this rewrite.

        Separate from _close_panel because that one also runs when a panel is
        replaced by the next one, and when a replace is on its way -- neither
        of which should hand the clipboard back.
        """
        self._close_panel()
        self._restore_clipboard()

    # ------------------------------ streaming --------------------------------

    def retry_action(self, action_id, custom_instruction):
        """Retry exists to re-roll a result the user did not like, so it must
        never be served from the cache."""
        self.run_action(action_id, custom_instruction, use_cache=False)

    def run_action(self, action_id, custom_instruction, use_cache=True):
        if not self.panel:
            return

        provider = providers.get_provider(self.cfg["provider"])
        if not provider:
            self.panel.set_error(f"Unknown provider {self.cfg['provider']!r}. Fix it in Settings.")
            return

        problem = provider["validate"](self.cfg)
        if problem:
            self.panel.set_error(problem)
            return

        if custom_instruction:
            self.cfg["customInstruction"] = custom_instruction

        self._stop_stream.set()          # cancel any previous run
        self._stop_stream = threading.Event()
        token = self._stop_stream

        text = self.original_text
        provider_id = self.cfg["provider"]
        model = (self.cfg.get(provider_id) or {}).get("model", "")
        cache_key = self.cache.key(provider_id, model, action_id, custom_instruction, text)

        if use_cache:
            cached = self.cache.get(cache_key)
            if cached:
                self.log.info("cache hit action=%s chars=%d", action_id, len(text))
                self.panel.set_streaming()
                self.root.after(0, lambda: self._on_done(token, cached))
                return

        self.panel.set_streaming()
        system, user = core.build_prompt(action_id, text, custom_instruction)
        attempts = max(1, int(self.cfg.get("retryAttempts") or 3))

        def work():
            started = time.monotonic()
            collected = []
            try:
                # Shape our own traffic rather than discovering the cap via 429s.
                if not self.limiter.try_acquire():
                    wait = self.limiter.wait_time()
                    if wait > 0.4:
                        self.root.after(0, lambda w=wait: self.panel and self.panel.set_status(
                            f"Staying under the rate limit\u2026 {w:.0f}s"))
                    if not self.limiter.acquire(timeout=30.0):
                        raise reliability.RetryableError(
                            "Rate limit reached and it has not cleared. Try again shortly.")
                    if token.is_set():
                        return

                def announce(attempt, delay, message):
                    self.root.after(0, lambda: self.panel and self.panel.set_status(
                        f"{message.split('.')[0]}.\nRetrying in {delay:.0f}s "
                        f"(attempt {attempt + 1} of {attempts})\u2026"))

                def make_stream():
                    collected.clear()
                    return provider["stream"](self.cfg, system, user, token.is_set)

                for chunk in reliability.stream_with_retry(
                        make_stream, attempts=attempts, on_retry=announce):
                    if token.is_set():
                        return
                    collected.append(chunk)
                    self.root.after(0, lambda c=chunk: self._on_chunk(token, c))

                if token.is_set():
                    return
                raw = "".join(collected)
                if not raw.strip():
                    raise reliability.FatalError(
                        "The model returned nothing. Try again, or switch model.")

                final = core.clean_output(raw, text)
                self.cache.put(cache_key, final)
                self.log.info("ok action=%s chars=%d->%d in %.1fs",
                              action_id, len(text), len(final), time.monotonic() - started)
                self.root.after(0, lambda: self._on_done(token, final))
            except Exception as e:
                message = str(e) or e.__class__.__name__
                self.log.warning("failed action=%s after %.1fs: %s",
                                 action_id, time.monotonic() - started, message)
                self.root.after(0, lambda: self._on_error(token, message))

        threading.Thread(target=work, name="stream", daemon=True).start()

    def _on_chunk(self, token, chunk):
        if self.panel and not token.is_set():
            self.panel.append_chunk(chunk)

    def _on_done(self, token, text):
        if self.panel and not token.is_set():
            self.panel.set_result(text)

    def _on_error(self, token, message):
        if self.panel and not token.is_set():
            self.panel.set_error(message)

    # ------------------------------- replace ---------------------------------

    def accept(self, text):
        hwnd = self.target_hwnd
        saved = self.saved_clipboard
        seq = self.clipboard_seq
        # Hold the capture lock across the paste. _paste spends well over half a
        # second switching windows and sending Ctrl+V; a hotkey press landing
        # inside that window used to find clipboard_held already cleared, adopt
        # our own rewrite as "the user's clipboard", and take the sequence
        # number past the one _paste checks -- so the genuine original was
        # never put back. One synthetic-input operation at a time.
        held = self._busy.acquire(blocking=False)
        # _paste restores it once the rewrite has landed; nothing else should.
        self.saved_clipboard = None
        self.clipboard_held = False
        self._close_panel()
        threading.Thread(target=self._paste, args=(hwnd, text, saved, seq, held),
                         name="paste", daemon=True).start()

    def _paste(self, hwnd, text, saved, seq=None, held=False):
        """Put the rewrite back where it came from.

        A synthetic Ctrl+V goes wherever Windows focus actually is. Windows can
        refuse SetForegroundWindow (its foreground lock), and the user may have
        clicked elsewhere while the panel was open. Pasting blindly would then
        type into the wrong application, so we verify the target really is
        focused and otherwise leave the text on the clipboard.
        """
        try:
            # Sample this before writing, not after. winapi empties the
            # clipboard before it sets anything, so a failed write of our own
            # advances the sequence number too -- asking afterwards whether the
            # clipboard moved would always say yes, and the one path whose
            # whole job is handing the clipboard back would refuse to.
            ours_still = seq is None or winapi.clipboard_sequence() == seq
            if not winapi.set_clipboard_text(text):
                if ours_still:
                    self._restore_clipboard(saved)
                else:
                    self.log.info("clipboard moved on; leaving the user's own copy alone")
                self.root.after(0, lambda: self._notify("Could not write to the clipboard."))
                return
            mine = winapi.clipboard_sequence()

            winapi.focus_window(hwnd)
            time.sleep(FOCUS_SETTLE)

            if winapi.get_foreground_window() != hwnd:
                where = winapi.window_title(hwnd) or "the original window"
                self.root.after(0, lambda: self._notify(
                    f"Could not switch back to {where}. The rewrite is on your "
                    "clipboard — click where you want it and press Ctrl+V."))
                return  # leave the rewrite on the clipboard; do not restore

            winapi.release_modifiers()
            if not winapi.send_ctrl("v"):
                winapi.release_modifiers()
                self.root.after(0, lambda: self._notify(
                    "Windows blocked the paste -- another program is holding input. "
                    "The rewrite is on your clipboard: press Ctrl+V where you want it."))
                return  # leave the rewrite there; restoring would destroy it

            if self.cfg.get("restoreClipboard") and saved is not None:
                time.sleep(CLIPBOARD_RESTORE_DELAY)
                # Only if the rewrite is still what is on the clipboard. If the
                # user copied something in the meantime, that is theirs.
                if winapi.clipboard_sequence() == mine:
                    winapi.set_clipboard_text(saved)
        except Exception:
            traceback.print_exc()
        finally:
            if held:
                self._busy.release()

    def copy_only(self, text) -> bool:
        """Put the rewrite on the clipboard and leave it there."""
        if not winapi.set_clipboard_text(text):
            # Clearing the hold on a write that failed would strand the user:
            # their own copy is gone (winapi empties before it sets) and
            # nothing would ever put it back.
            self._notify("Could not write to the clipboard.")
            return False
        # The user asked for it on the clipboard; do not undo it.
        self.saved_clipboard = None
        self.clipboard_held = False
        return True

    # ------------------------------- settings --------------------------------

    def open_settings(self):
        self.root.after(0, self._open_settings)

    def _open_settings(self):
        if self.settings:
            try:
                self.settings.win.lift()
                self.settings.win.focus_force()
                return
            except Exception:
                self.settings = None

        self.settings = ui.SettingsWindow(
            self.root, self.theme, self.cfg,
            on_save=self._save_settings,
            on_test=self._test_settings,
            on_close=self._close_settings,
        )

    def _close_settings(self):
        if self.settings:
            self.settings.destroy()
            self.settings = None

    def _save_settings(self, new_cfg):
        old_hotkey = self.cfg["hotkey"]
        was_live = bool(self.cfg.get("liveUnderline"))
        self.cfg = core._merge(self.cfg, new_cfg)
        core.save_config(self.cfg)
        self._apply_live_settings(was_live)

        if self.cfg["hotkey"] != old_hotkey:
            ok, info = self.restart_hotkey()
            if not ok:
                self.cfg["hotkey"] = old_hotkey
                core.save_config(self.cfg)
                self.restart_hotkey()
                return f"Saved, but {info} Reverted to {old_hotkey}.", False
            return f"Saved. Hotkey is now {info}.", True

        provider = providers.get_provider(self.cfg["provider"])
        problem = provider["validate"](self.cfg) if provider else "Unknown provider."
        if problem:
            return f"Saved, but: {problem}", False
        return "Saved.", True

    def _apply_live_settings(self, was_live: bool) -> None:
        """Follow whatever the saved settings now say about underlining."""
        now_live = bool(self.cfg.get("liveUnderline"))
        if now_live and not was_live:
            self.start_live(announce=True)
        elif was_live and not now_live:
            self.stop_live()
        elif now_live and self.live is not None:
            # Still on, but the dialect, personal words or rule switches may
            # have changed; the next check has to use them.
            self.live.set_options(self.live_options())
            self._apply_grammar_setting()
        self._refresh_tray()

    def _apply_grammar_setting(self) -> None:
        """Start or stop the model's half without restarting the rest."""
        wanted = self.cfg.get("liveGrammar") is not False
        if self.ai is None:
            return
        if wanted and not self.ai.running:
            self.ai.start()
        elif not wanted and self.ai.running:
            self.ai.stop()

    def _test_settings(self, candidate_cfg):
        cfg = core._merge(self.cfg, candidate_cfg)

        def work():
            try:
                provider = providers.get_provider(cfg["provider"])
                if not provider:
                    raise RuntimeError("Unknown provider.")
                problem = provider["validate"](cfg)
                if problem:
                    raise RuntimeError(problem)

                system, user = core.build_prompt("fix", "teh cat sat on teh mat.", "")
                out = []
                for chunk in provider["stream"](cfg, system, user, lambda: False):
                    out.append(chunk)
                    if sum(len(c) for c in out) > 200:
                        break
                result = core.clean_output("".join(out), "teh cat sat on teh mat.")
                if not result.strip():
                    raise RuntimeError("Connected, but the model returned nothing.")
                message, ok = f'Works. Test rewrite: "{result.strip()[:60]}"', True
            except Exception as e:
                message, ok = str(e) or e.__class__.__name__, False

            self.root.after(0, lambda: self.settings and self.settings.show_test_result(message, ok))

        threading.Thread(target=work, name="test", daemon=True).start()

    # --------------------------------- tray -----------------------------------

    # --------------------------- live underlining ---------------------------

    def live_options(self) -> dict:
        """The checker settings, in the shape extension/content/checker.js wants."""
        return {
            "dialect": self.cfg.get("liveDialect") or "us",
            "dictionary": list(self.cfg.get("liveDictionary") or []),
            "style": self.cfg.get("liveStyleSuggestions") is True,
        }

    def start_live(self, announce: bool = False) -> bool:
        """Switch live underlining on, loading the checker if need be."""
        ok, why = jsengine.available()
        if not ok:
            self.live_problem = why
            self.log.warning("live underlining unavailable: %s", why)
            if announce:
                self._notify(f"Live underlining is not available: {why}")
            return False
        self.live_problem = ""
        if self.live is not None and self.live.running:
            self.live.set_options(self.live_options())
            return True
        if self.engine is None:
            self.engine = jsengine.Engine()
        if self.engine.ready:
            return self._live_go(announce)
        if self.live_loading:
            return True

        # Loading the word list takes a few seconds. Doing it here would
        # freeze the tray menu that was just clicked.
        self.live_loading = True

        def work():
            loaded = self.engine.load()
            self.root.after(0, lambda: self._live_loaded(loaded, announce))

        threading.Thread(target=work, name="engine-load", daemon=True).start()
        return True

    def _live_loaded(self, loaded: bool, announce: bool) -> None:
        self.live_loading = False
        if not loaded:
            self.live_problem = self.engine.error or "the checker would not load"
            self.log.warning("live underlining: %s", self.live_problem)
            self._notify(f"Live underlining is off: {self.live_problem}")
            self.cfg["liveUnderline"] = False
            self._refresh_tray()
            return
        self.log.info("live checker loaded; %s words", self.engine.words)
        if self.cfg.get("liveUnderline"):
            self._live_go(announce)

    def _live_go(self, announce: bool = False) -> bool:
        if self.overlay is None:
            self.overlay = overlaywin.Overlay(self.root)
        if self.card is None:
            self.card = cardwin.Card(self.root, self.theme)
        if self.badge is None:
            self.badge = badgewin.Badge(self.root, self.theme)
        if self.panel is None:
            self.panel = badgewin.Panel(self.root, self.theme)
        if self.ai is None and self.cfg.get("liveGrammar") is not False:
            # Grammar is the model's job: the offline checker finds about one
            # mistake in six on its own. See aicheck.py for the measurements.
            self.ai = aicheck.AiChecker(self.engine, lambda: self.cfg,
                                        on_problem=self._live_failed)
        if self.live is None:
            self.live = livecheck.LiveChecker(
                self.root, self.engine, self.overlay, card=self.card,
                badge=self.badge, panel=self.panel, ai=self.ai,
                winapi_module=winapi, our_pids=(os.getpid(),),
                options=self.live_options(),
                ignored=self.cfg.get("liveIgnored") or [],
                on_problem=self._live_failed,
                on_ignore=self._live_ignore,
                on_learn=self._live_learn)
        else:
            self.live.set_options(self.live_options())
        started = self.live.start()
        if started:
            self.sync_live_keys()
        if started and announce:
            self._notify("Live underlining is on.")
        return started

    def _live_ignore(self, issue) -> None:
        """Remember a dismissal, so it survives a restart.

        Capped at the same 500 the extension keeps: this is a convenience,
        not a record, and an unbounded list in a config file is a slow leak.
        """
        key = livecheck.key_of(issue)
        kept = [k for k in (self.cfg.get("liveIgnored") or []) if k != key]
        kept.append(key)
        self.cfg["liveIgnored"] = kept[-500:]
        core.save_config(self.cfg)

    def _live_learn(self, word: str) -> None:
        """Add a word to the personal dictionary and use it immediately."""
        word = (word or "").strip()
        if not word:
            return
        words = list(self.cfg.get("liveDictionary") or [])
        if not any(w.lower() == word.lower() for w in words):
            words.append(word)
            self.cfg["liveDictionary"] = words
            core.save_config(self.cfg)
        if self.live is not None:
            self.live.set_options(self.live_options())

    def _live_failed(self, message: str) -> None:
        self.live_problem = message
        self.log.warning("live underlining stopped: %s", message)
        self.root.after(0, lambda: self._notify(f"Live underlining is off: {message}"))

    def stop_live(self) -> None:
        if self.live is not None:
            self.live.stop()
        for window in (self.overlay, self.card, self.panel, self.badge):
            if window is not None:
                window.hide()
        self.sync_live_keys()

    def _refresh_tray(self) -> None:
        try:
            if self.tray:
                self.tray.update_menu()
        except Exception:                           # noqa: BLE001
            pass

    def _tray_image(self):
        from PIL import Image, ImageDraw
        for icon_path in icon_candidates():
            try:
                return Image.open(icon_path).convert("RGBA")
            except Exception:
                continue
        # Last resort: draw something rather than show no tray icon at all,
        # because an invisible tray icon leaves no way to quit the app.
        img = Image.new("RGBA", (64, 64), (26, 26, 28, 255))
        d = ImageDraw.Draw(img)
        for i, w in enumerate((36, 26, 18)):
            d.rounded_rectangle([14, 16 + i * 12, 14 + w, 22 + i * 12], 3,
                                fill=(122, 167, 240, 255) if i == 2 else (255, 255, 255, 255))
        return img

    def start_tray(self, hotkey_label):
        import pystray

        def toggle_pause(icon, item):
            self.paused = not self.paused
            icon.update_menu()

        def toggle_live(icon, item):
            wanted = not bool(self.cfg.get("liveUnderline"))
            self.cfg["liveUnderline"] = wanted
            core.save_config(self.cfg)
            # Tk work has to happen on Tk's thread, and this runs on the
            # tray's; the overlay window is created inside start_live.
            self.root.after(0, lambda: (self.start_live(announce=True) if wanted
                                        else self.stop_live()))
            icon.update_menu()

        menu = pystray.Menu(
            pystray.MenuItem(f"Rewrite selection  ({hotkey_label})", lambda i, it: self.on_hotkey(),
                             default=True),
            pystray.MenuItem("Settings\u2026", lambda i, it: self.open_settings()),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Underline mistakes as I type", toggle_live,
                             checked=lambda it: bool(self.cfg.get("liveUnderline"))),
            pystray.MenuItem("Paused", toggle_pause, checked=lambda it: self.paused),
            pystray.MenuItem("Quit", lambda i, it: self.quit()),
        )
        self.tray = pystray.Icon("rewrite_buddy", self._tray_image(), APP_TITLE, menu)
        threading.Thread(target=self.tray.run, name="tray", daemon=True).start()

    # --------------------------------- lifecycle -------------------------------

    def quit(self):
        self._restore_clipboard()
        try:
            self.stop_live()
        except Exception:                           # noqa: BLE001
            pass
        try:
            if self.tray:
                self.tray.stop()
        except Exception:
            pass
        if self.hotkey_listener:
            self.hotkey_listener.stop()
        try:
            self.log.info("shutting down; cache=%s", self.cache.stats())
            reliability.shutdown_logging()
        except Exception:
            pass
        self.root.after(0, self.root.quit)

    def run(self):
        ok, info = self.start_hotkey()
        self.start_tray(info if ok else self.cfg["hotkey"])
        if self.cfg.get("liveUnderline"):
            # After the tray exists, so a failure has somewhere to be reported.
            self.root.after(0, self.start_live)

        if not ok:
            self.root.after(300, lambda: messagebox.showwarning(
                APP_TITLE,
                f"{info}\n\nThe app is running in the tray. Open Settings from the tray "
                "icon and choose a different hotkey."))
            self.root.after(600, self.open_settings)
        else:
            needs_key = providers.get_provider(self.cfg["provider"])
            problem = needs_key["validate"](self.cfg) if needs_key else "Unknown provider."
            if problem:
                self.root.after(400, self.open_settings)
            else:
                try:
                    if self.tray:
                        self.tray.notify(f"Running. Select text anywhere and press {info}.", APP_TITLE)
                except Exception:
                    pass

        self.root.mainloop()


def doctor() -> int:
    """Check every moving part and say exactly what is wrong. Prints no secrets."""
    import envfile

    ok = True

    def line(label, good, detail=""):
        nonlocal ok
        if not good:
            ok = False
        print(f"  [{'OK' if good else '--'}] {label}" + (f"  {detail}" if detail else ""))

    def note(label, detail=""):
        """Context, not a verdict.

        Some things are worth printing without being pass/fail. A missing .env
        is the clearest case: the file is one of three places a key can come
        from, and the supported path for the packaged exe -- paste the key into
        Settings -- leaves no .env at all. Reporting that as a failed check
        told a user whose app worked perfectly that something was wrong.
        """
        print(f"       {label}" + (f"  {detail}" if detail else ""))

    print("\nRewrite Buddy — self check\n" + "-" * 48)

    print("\nDependencies")
    for mod in ("tkinter", "pystray", "PIL"):
        try:
            __import__(mod)
            line(mod, True)
        except Exception as e:
            line(mod, False, f"missing: {e}")

    print("\nConfiguration")
    cfg = core.load_config()
    path = core.config_path()
    line("config file", True, str(path) if path.exists() else f"{path} (using defaults)")
    line("provider", True, cfg["provider"])
    model = (cfg.get(cfg["provider"]) or {}).get("model", "n/a")
    line("model", True, model)

    env_path = envfile.found_env_path()

    key = providers.effective_key(cfg, cfg["provider"]) if cfg["provider"] != "ollama" else "n/a"
    source = providers.key_source(cfg, cfg["provider"]) if cfg["provider"] != "ollama" else "n/a"
    if cfg["provider"] != "ollama":
        line("API key", bool(key), f"{envfile.mask(key)} from {source}"
             if key else "not set — open Settings and paste one")
        if env_path is None:
            note(".env", "none found (not needed — Settings and the environment both work)")
        else:
            note(".env", str(env_path))
            # "I put my key in .env" plus ".env found" reads as "my key is in
            # use". It is not, if something earlier in the order won -- and
            # when the two hold DIFFERENT keys, the one being debugged is not
            # the one running.
            if not source.startswith(env_path.name):
                in_file = envfile.load_env_file()
                names = (envfile.GEMINI_KEYS if cfg["provider"] == "gemini"
                         else envfile.OPENROUTER_KEYS)
                from_file = next((in_file[n] for n in names if (in_file.get(n) or "").strip()), "")
                if from_file and from_file != key:
                    note("", f"heads up: that file holds a DIFFERENT key "
                             f"({envfile.mask(from_file)}); {source} wins")
                elif from_file:
                    note("", f"the same key is also in {env_path.name}")
    else:
        line("API key", True, "not needed for Ollama")

    print("\nHotkey")
    # Asked once, and before the probe: a second call would see this very
    # process holding the mutex and answer yes whatever the truth.
    running_elsewhere = already_running()
    try:
        hk = winapi.Hotkey.parse(cfg["hotkey"])
        listener = winapi.HotkeyListener(hk, lambda: None)
        t = threading.Thread(target=listener.run, daemon=True)
        t.start()
        got = listener.wait_until_ready(timeout=2.0)
        if got:
            line(f"{hk.label} available", True)
        elif running_elsewhere:
            # The likeliest moment to run --doctor is while the app is open and
            # something seems wrong. Reporting "another program is using your
            # hotkey" then is both a failure and a lie: the other program is
            # us, and the hotkey is working exactly as it should.
            note(f"{hk.label}", "held by the copy of Rewrite Buddy already running "
                                "-- that is what you press")
        else:
            line(f"{hk.label} available", False, listener.error or "in use")
        listener.stop()
        t.join(timeout=1.5)
    except ValueError as e:
        line(cfg["hotkey"], False, str(e))

    print("\nLive underlining")
    # note(), not line(): having it switched off is a choice, not a fault,
    # and --doctor's exit code is what a support script reads.
    note("switched on" if cfg.get("liveUnderline") else "switched off",
         "" if cfg.get("liveUnderline") else "turn it on from the tray icon")
    engine_ok, engine_why = jsengine.available()
    line("local checker", engine_ok, engine_why or "the extension's own engine")
    try:
        import uia as _uia
        line("accessibility layer", _uia.available(), "UI Automation")
    except Exception as e:                          # noqa: BLE001
        line("accessibility layer", False, str(e))
    if engine_ok:
        engine = jsengine.Engine()
        started = time.time()
        if engine.load():
            took = time.time() - started
            found = engine.check("teh cat sat on teh mat")
            line("word list", True, f"{engine.words:,} words in {took:.1f}s")
            line("checking works", len(found) == 2,
                 f"{len(found)} issues in a sentence with 2 mistakes")
            if cfg.get("liveGrammar") is False:
                note("grammar by the model", "switched off in Settings")
            else:
                try:
                    import aicheck as _aicheck
                    checker = _aicheck.AiChecker(engine, lambda: cfg)
                    started = time.time()
                    issues = checker._ask("i has went to the store yesterday")
                    took = time.time() - started
                    line("grammar by the model", bool(issues),
                         f"{len(issues)} correction"
                         f"{'' if len(issues) == 1 else 's'} in {took:.1f}s"
                         if issues else "the model found nothing to fix")
                except Exception as e:              # noqa: BLE001
                    line("grammar by the model", False, str(e)[:110])
        else:
            line("word list", False, engine.error)

    print("\nClipboard")
    probe = "rewrite-buddy-self-check"
    saved = winapi.get_clipboard_text()
    wrote = winapi.set_clipboard_text(probe)
    read_back = winapi.get_clipboard_text()
    line("read/write round trip", wrote and read_back == probe)
    if saved is not None:
        winapi.set_clipboard_text(saved)

    print("\nModel (live request)")
    provider = providers.get_provider(cfg["provider"])
    if not provider:
        line("provider known", False, cfg["provider"])
    else:
        problem = provider["validate"](cfg)
        if problem:
            line("ready", False, problem)
        else:
            sample = "teh quick brown fox jumpd over teh lazy dog"
            try:
                started = time.monotonic()
                system, user = core.build_prompt("fix", sample, "")
                pieces = []
                for chunk in provider["stream"](cfg, system, user, lambda: False):
                    pieces.append(chunk)
                result = core.clean_output("".join(pieces), sample)
                took = time.monotonic() - started
                line("live rewrite", bool(result.strip()), f"{took:.1f}s")
                print(f"\n     in : {sample}")
                print(f"     out: {result}")
            except Exception as e:
                line("live rewrite", False, reliability.redact(str(e))[:200])

    print("\n" + "-" * 48)
    print("All checks passed." if ok else "Some checks failed — see the [--] lines above.")
    return 0 if ok else 1


def _doctor_windowed() -> int:
    """Run --doctor with no console: save the report and show it in a dialog.

    The file matters as much as the dialog -- a report you cannot copy out of a
    message box is no use in a bug report.
    """
    import contextlib
    import io as _io

    buffer = _io.StringIO()
    try:
        with contextlib.redirect_stdout(buffer), contextlib.redirect_stderr(buffer):
            code = doctor()
    except Exception as exc:                       # noqa: BLE001 - last resort
        buffer.write(f"\n--doctor itself failed: {exc!r}\n")
        code = 1

    report = buffer.getvalue() or "--doctor produced no output."
    target = envfile.app_dir() / "rewrite-buddy-doctor.txt"
    saved = ""
    try:
        target.write_text(report, encoding="utf-8", errors="replace")
        saved = f"\n\nSaved to:\n{target}"
    except OSError as exc:
        saved = f"\n\n(Could not save the report: {exc})"

    root = tk.Tk()
    root.withdraw()
    # Dialogs truncate; the file has the whole thing either way.
    shown = report if len(report) <= 3000 else report[:3000] + "\n... (truncated)"
    if code == 0:
        messagebox.showinfo(APP_TITLE, shown + saved)
    else:
        messagebox.showerror(APP_TITLE, shown + saved)
    root.destroy()
    return code


def main():
    winapi.enable_dpi_awareness()

    if "--doctor" in sys.argv or "--check" in sys.argv:
        # A windowed build has no console at all: sys.stdout is None, print()
        # silently discards everything, and --doctor would appear to do nothing
        # whatsoever. Since --doctor exists precisely for the user who cannot
        # work out why their key is not being found, failing invisibly is the
        # worst thing it could do. Collect the report and show it instead.
        if getattr(sys, "frozen", False) and sys.stdout is None:
            return _doctor_windowed()

        # Piped or redirected, Python falls back to the locale encoding, which
        # on Windows mangles any non-ASCII character in the report. --doctor
        # output gets pasted into bug reports, so make it survive the trip.
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (AttributeError, ValueError):
                pass        # already wrapped, or not a real stream
        return doctor()

    if already_running():
        root = tk.Tk()
        root.withdraw()
        messagebox.showinfo(APP_TITLE, "Rewrite Buddy is already running — look in the system tray.")
        return 0

    App().run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
