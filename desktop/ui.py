"""tkinter UI: the rewrite panel and the settings window.

All widget calls must happen on the thread running the Tk mainloop. Worker
threads marshal in with root.after(0, ...).
"""

from __future__ import annotations

import tkinter as tk
from dataclasses import dataclass
from tkinter import font as tkfont

import winapi

PANEL_WIDTH = 470


@dataclass(frozen=True)
class Theme:
    bg: str
    card: str
    text: str
    muted: str
    border: str
    accent: str
    accent_text: str
    chip: str
    chip_active: str
    chip_active_text: str
    field: str
    error: str

    @staticmethod
    def current() -> "Theme":
        if winapi.is_dark_mode():
            return Theme(
                bg="#1e1f22", card="#1e1f22", text="#ededed", muted="#9a9a9a",
                border="#3a3b40", accent="#ededed", accent_text="#16171a",
                chip="#292a2e", chip_active="#ededed", chip_active_text="#16171a",
                field="#26272b", error="#ff8b8b",
            )
        return Theme(
            bg="#ffffff", card="#ffffff", text="#1a1a1a", muted="#767676",
            border="#d8d8da", accent="#1a1a1a", accent_text="#ffffff",
            chip="#ffffff", chip_active="#1a1a1a", chip_active_text="#ffffff",
            field="#f5f5f6", error="#b4232a",
        )


def _flat_button(parent, text, theme, command, primary=False, width=None):
    btn = tk.Button(
        parent, text=text, command=command, relief="flat", bd=0,
        highlightthickness=1, cursor="hand2", padx=12, pady=5,
        font=("Segoe UI", 9, "bold"),
        bg=theme.accent if primary else theme.chip,
        fg=theme.accent_text if primary else theme.text,
        activebackground=theme.accent if primary else theme.border,
        activeforeground=theme.accent_text if primary else theme.text,
        highlightbackground=theme.border, highlightcolor=theme.border,
        disabledforeground=theme.muted,
    )
    if width:
        btn.configure(width=width)
    return btn


class RewritePanel:
    """One panel per hotkey press. The app owns all logic; this is only view."""

    def __init__(self, root, theme, actions, provider_label, current_action,
                 custom_instruction, original_text, callbacks):
        self.root = root
        self.theme = theme
        self.actions = actions
        self.callbacks = callbacks
        self.current_action = current_action
        self._chips = {}
        self._destroyed = False
        self._result = ""

        t = theme
        win = tk.Toplevel(root)
        self.win = win
        win.withdraw()
        win.overrideredirect(True)
        win.attributes("-topmost", True)
        win.configure(bg=t.border)

        outer = tk.Frame(win, bg=t.border)
        outer.pack(fill="both", expand=True, padx=1, pady=1)
        card = tk.Frame(outer, bg=t.card)
        card.pack(fill="both", expand=True)

        # ---- header
        head = tk.Frame(card, bg=t.card)
        head.pack(fill="x", padx=12, pady=(10, 0))
        tk.Label(head, text="Rewrite Buddy", bg=t.card, fg=t.text,
                 font=("Segoe UI", 9, "bold")).pack(side="left")
        tk.Label(head, text=provider_label, bg=t.card, fg=t.muted,
                 font=("Segoe UI", 8)).pack(side="left", padx=(8, 0))
        close = tk.Label(head, text="\u2715", bg=t.card, fg=t.muted,
                         font=("Segoe UI", 10), cursor="hand2")
        close.pack(side="right")
        close.bind("<Button-1>", lambda e: self.close())

        # ---- action chips
        chips = tk.Frame(card, bg=t.card)
        chips.pack(fill="x", padx=12, pady=(8, 0))
        self._chips_frame = chips
        row = tk.Frame(chips, bg=t.card)
        row.pack(fill="x")
        for i, action in enumerate(actions):
            if i == 4:
                row = tk.Frame(chips, bg=t.card)
                row.pack(fill="x", pady=(4, 0))
            chip = tk.Button(
                row, text=action["label"], relief="flat", bd=0, highlightthickness=1,
                cursor="hand2", padx=9, pady=3, font=("Segoe UI", 9),
                bg=t.chip, fg=t.text, activebackground=t.border, activeforeground=t.text,
                highlightbackground=t.border, highlightcolor=t.border,
                disabledforeground=t.muted,
                command=lambda a=action["id"]: self._pick(a),
            )
            chip.pack(side="left", padx=(0, 4))
            self._chips[action["id"]] = chip

        # ---- custom instruction
        self.custom_wrap = tk.Frame(card, bg=t.card)
        self.custom_var = tk.StringVar(value=custom_instruction or "")
        self.custom_entry = tk.Entry(
            self.custom_wrap, textvariable=self.custom_var, relief="flat", bd=0,
            highlightthickness=1, highlightbackground=t.border, highlightcolor=t.accent,
            bg=t.field, fg=t.text, insertbackground=t.text, font=("Segoe UI", 9),
        )
        self.custom_entry.pack(fill="x", ipady=5, ipadx=6)
        self.custom_entry.bind("<Return>", lambda e: self._pick("custom"))

        # ---- original
        tk.Label(card, text="ORIGINAL", bg=t.card, fg=t.muted,
                 font=("Segoe UI", 7, "bold")).pack(anchor="w", padx=12, pady=(10, 2))
        self.orig = tk.Text(
            card, height=3, wrap="word", relief="flat", bd=0, highlightthickness=0,
            bg=t.field, fg=t.muted, font=("Segoe UI", 9), padx=8, pady=6,
        )
        self.orig.pack(fill="x", padx=12)
        self.orig.insert("1.0", original_text)
        self.orig.configure(state="disabled")

        # ---- result
        self.out = tk.Text(
            card, height=5, wrap="word", relief="flat", bd=0, highlightthickness=1,
            highlightbackground=t.border, highlightcolor=t.border,
            bg=t.card, fg=t.text, font=("Segoe UI", 10), padx=8, pady=6,
            insertbackground=t.text,
        )
        self.out.pack(fill="both", expand=True, padx=12, pady=(8, 0))
        self.out.configure(state="disabled")

        # ---- footer
        foot = tk.Frame(card, bg=t.card)
        foot.pack(fill="x", padx=12, pady=(10, 11))
        self.btn_replace = _flat_button(foot, "Replace", t, self._accept, primary=True)
        self.btn_replace.pack(side="left")
        self.btn_copy = _flat_button(foot, "Copy", t, self._copy)
        self.btn_copy.pack(side="left", padx=(6, 0))
        self.btn_retry = _flat_button(foot, "Retry", t, self._retry)
        self.btn_retry.pack(side="left", padx=(6, 0))
        tk.Label(foot, text="Ctrl+Enter replace  \u00b7  Esc close", bg=t.card, fg=t.muted,
                 font=("Segoe UI", 8)).pack(side="right")

        for widget in (win, self.custom_entry, self.out, self.orig):
            widget.bind("<Escape>", lambda e: self.close())
            widget.bind("<Control-Return>", lambda e: self._accept())

        self._set_enabled(False)
        self._sync_chips()
        self.set_custom_visible(current_action == "custom")

    # ------------------------------ placement -------------------------------

    def show_near_cursor(self):
        self.win.update_idletasks()
        w = PANEL_WIDTH
        h = self.win.winfo_reqheight()
        x, y = winapi.cursor_position()
        left, top, right, bottom = winapi.work_area_at(x, y)

        px = min(max(x - 40, left + 8), right - w - 8)
        py = y + 22
        if py + h > bottom - 8:
            py = max(top + 8, y - h - 18)

        self.win.geometry(f"{w}x{h}+{int(px)}+{int(py)}")
        self.win.deiconify()
        self.win.lift()
        self.win.focus_force()
        if self.current_action == "custom":
            self.custom_entry.focus_set()

    # -------------------------------- state ---------------------------------

    def _pick(self, action_id):
        self.current_action = action_id
        self._sync_chips()
        is_custom = action_id == "custom"
        self.set_custom_visible(is_custom)
        if is_custom:
            self.custom_entry.focus_set()
            if not self.custom_var.get().strip():
                return
        self.callbacks["run"](action_id, self.custom_var.get().strip())

    def _sync_chips(self):
        t = self.theme
        for action_id, chip in self._chips.items():
            active = action_id == self.current_action
            chip.configure(
                bg=t.chip_active if active else t.chip,
                fg=t.chip_active_text if active else t.text,
            )

    def set_custom_visible(self, visible):
        if visible:
            self.custom_wrap.pack(fill="x", padx=12, pady=(8, 0), after=self._chips_frame)
        else:
            self.custom_wrap.pack_forget()

    def _set_enabled(self, has_result):
        self._result_ready = has_result
        state = "normal" if has_result else "disabled"
        self.btn_replace.configure(state=state)
        self.btn_copy.configure(state=state)

    def set_chips_enabled(self, enabled):
        for chip in self._chips.values():
            chip.configure(state="normal" if enabled else "disabled")
        self.btn_retry.configure(state="normal" if enabled else "disabled")

    def _write(self, text, color=None):
        self.out.configure(state="normal")
        self.out.delete("1.0", "end")
        self.out.insert("1.0", text)
        self.out.configure(state="disabled", fg=color or self.theme.text)

    def set_streaming(self):
        self._result = ""
        self._write("", self.theme.muted)
        self._set_enabled(False)
        self.set_chips_enabled(False)

    def append_chunk(self, chunk):
        self._result += chunk
        self._write(self._result)
        self.out.see("end")

    def set_result(self, text):
        self._result = text
        self._write(text)
        self._set_enabled(True)
        self.set_chips_enabled(True)
        if self.callbacks.get("auto_replace"):
            self._accept()

    def set_error(self, message):
        self._result = ""
        self._write(message, self.theme.error)
        self._set_enabled(False)
        self.set_chips_enabled(True)

    def set_placeholder(self, message):
        self._write(message, self.theme.muted)

    # ------------------------------- actions --------------------------------

    def _retry(self):
        """Retry must bypass the cache: the point is a different result."""
        self.callbacks["retry"](self.current_action, self.custom_var.get().strip())

    def set_status(self, message):
        """Transient note shown while waiting (rate limit, retry countdown)."""
        self._write(message, self.theme.muted)

    def _accept(self):
        if self._result:
            self.callbacks["accept"](self._result)

    def _copy(self):
        if self._result:
            # Only say "Copied" if it was. The clipboard can refuse a write --
            # another process holding it open, say -- and a button that claims
            # success regardless sends the user off to paste nothing.
            if self.callbacks["copy"](self._result) is False:
                return
            self.btn_copy.configure(text="Copied")
            self.win.after(1200, lambda: self._destroyed or self.btn_copy.configure(text="Copy"))

    def close(self):
        self.callbacks["close"]()

    def destroy(self):
        if self._destroyed:
            return
        self._destroyed = True
        try:
            self.win.destroy()
        except Exception:
            pass


class SettingsWindow:
    """Provider, key, model, hotkey and behaviour. One instance at a time."""

    def __init__(self, root, theme, cfg, on_save, on_test, on_close):
        self.theme = theme
        self.cfg = cfg
        self.on_save = on_save
        self.on_test = on_test
        self.on_close = on_close
        self._destroyed = False

        t = theme
        win = tk.Toplevel(root)
        self.win = win
        win.title("Rewrite Buddy — Settings")
        win.configure(bg=t.card)
        win.resizable(False, False)
        win.protocol("WM_DELETE_WINDOW", self.close)

        pad = {"padx": 18}
        tk.Label(win, text="Rewrite Buddy", bg=t.card, fg=t.text,
                 font=("Segoe UI", 13, "bold")).pack(anchor="w", pady=(16, 0), **pad)
        tk.Label(win, text="Works in every Windows app. Select text, press the hotkey.",
                 bg=t.card, fg=t.muted, font=("Segoe UI", 9)).pack(anchor="w", pady=(2, 12), **pad)

        self.vars = {
            "provider": tk.StringVar(value=cfg["provider"]),
            "gemini_key": tk.StringVar(value=cfg["gemini"]["apiKey"]),
            "gemini_model": tk.StringVar(value=cfg["gemini"]["model"]),
            "or_key": tk.StringVar(value=cfg["openrouter"]["apiKey"]),
            "or_model": tk.StringVar(value=cfg["openrouter"]["model"]),
            "ol_endpoint": tk.StringVar(value=cfg["ollama"]["endpoint"]),
            "ol_model": tk.StringVar(value=cfg["ollama"]["model"]),
            "hotkey": tk.StringVar(value=cfg["hotkey"]),
            "default_action": tk.StringVar(value=cfg["defaultAction"]),
            "auto_replace": tk.BooleanVar(value=bool(cfg["autoReplace"])),
            "restore_clipboard": tk.BooleanVar(value=bool(cfg["restoreClipboard"])),
            "live_underline": tk.BooleanVar(value=bool(cfg.get("liveUnderline"))),
            "live_grammar": tk.BooleanVar(
                value=cfg.get("liveGrammar") is not False),
            "live_style": tk.BooleanVar(
                value=cfg.get("liveStyleSuggestions") is True),
        }

        # provider radio row
        prow = tk.Frame(win, bg=t.card)
        prow.pack(anchor="w", pady=(0, 8), **pad)
        tk.Label(prow, text="Provider", bg=t.card, fg=t.text,
                 font=("Segoe UI", 9, "bold")).pack(anchor="w")
        opts = tk.Frame(prow, bg=t.card)
        opts.pack(anchor="w", pady=(4, 0))
        for value, label in (("gemini", "Google Gemini"), ("openrouter", "OpenRouter"), ("ollama", "Ollama (local)")):
            tk.Radiobutton(
                opts, text=label, value=value, variable=self.vars["provider"],
                command=self._sync_panels, bg=t.card, fg=t.text, selectcolor=t.field,
                activebackground=t.card, activeforeground=t.text, font=("Segoe UI", 9),
                highlightthickness=0, bd=0,
            ).pack(side="left", padx=(0, 12))

        self.panels = {}
        for pid in ("gemini", "openrouter", "ollama"):
            self.panels[pid] = tk.Frame(win, bg=t.card)

        self._field(self.panels["gemini"], "API key", self.vars["gemini_key"], secret=True)
        self._field(self.panels["gemini"], "Model", self.vars["gemini_model"])
        tk.Label(self.panels["gemini"],
                 text="Free key: aistudio.google.com/apikey\n"
                      "On the free tier Google may use your text to improve their products.",
                 bg=t.card, fg=t.muted, font=("Segoe UI", 8), justify="left").pack(anchor="w", pady=(4, 0))

        self._field(self.panels["openrouter"], "API key", self.vars["or_key"], secret=True)
        self._field(self.panels["openrouter"], "Model", self.vars["or_model"])

        self._field(self.panels["ollama"], "Endpoint", self.vars["ol_endpoint"])
        self._field(self.panels["ollama"], "Model", self.vars["ol_model"])
        tk.Label(self.panels["ollama"],
                 text="Runs on this PC. Nothing leaves the machine.",
                 bg=t.card, fg=t.muted, font=("Segoe UI", 8)).pack(anchor="w", pady=(4, 0))

        # test row
        trow = tk.Frame(win, bg=t.card)
        trow.pack(anchor="w", pady=(10, 0), **pad)
        self.btn_test = _flat_button(trow, "Test connection", t, self._test)
        self.btn_test.pack(side="left")
        self.test_label = tk.Label(trow, text="", bg=t.card, fg=t.muted,
                                   font=("Segoe UI", 8), wraplength=300, justify="left")
        self.test_label.pack(side="left", padx=(10, 0))

        tk.Frame(win, bg=t.border, height=1).pack(fill="x", pady=(14, 12), **pad)

        brow = tk.Frame(win, bg=t.card)
        brow.pack(anchor="w", **pad)
        self._field(brow, "Hotkey", self.vars["hotkey"], width=18)
        tk.Label(brow, text="e.g. Ctrl+Alt+K. Keep it different from the browser extension's.",
                 bg=t.card, fg=t.muted, font=("Segoe UI", 8)).pack(anchor="w")

        arow = tk.Frame(win, bg=t.card)
        arow.pack(anchor="w", pady=(8, 0), **pad)
        tk.Label(arow, text="Default action", bg=t.card, fg=t.text,
                 font=("Segoe UI", 9)).pack(anchor="w")
        import core
        menu_row = tk.Frame(arow, bg=t.card)
        menu_row.pack(anchor="w", pady=(3, 0))
        tk.OptionMenu(menu_row, self.vars["default_action"],
                      *[a["id"] for a in core.ACTIONS]).pack(side="left")

        for var, text in (
            ("auto_replace", "Replace immediately, without showing the result first"),
            ("restore_clipboard", "Restore my previous clipboard after pasting"),
            ("live_underline", "Underline mistakes as I type, in any application"),
            ("live_grammar",
             "Check grammar with the model (uses your API key)"),
            ("live_style",
             "Also suggest clarity and style, not only mistakes (off by default)"),
        ):
            tk.Checkbutton(
                win, text=text, variable=self.vars[var], bg=t.card, fg=t.text,
                selectcolor=t.field, activebackground=t.card, activeforeground=t.text,
                font=("Segoe UI", 9), highlightthickness=0, bd=0, anchor="w",
            ).pack(anchor="w", pady=(6, 0), **pad)

        frow = tk.Frame(win, bg=t.card)
        frow.pack(fill="x", pady=(16, 16), **pad)
        _flat_button(frow, "Save", t, self._save, primary=True).pack(side="left")
        _flat_button(frow, "Close", t, self.close).pack(side="left", padx=(6, 0))
        self.save_label = tk.Label(frow, text="", bg=t.card, fg=t.muted, font=("Segoe UI", 8))
        self.save_label.pack(side="left", padx=(10, 0))

        self._sync_panels()
        win.update_idletasks()
        x, y = winapi.cursor_position()
        left, top, right, bottom = winapi.work_area_at(x, y)
        w, h = win.winfo_reqwidth(), win.winfo_reqheight()
        win.geometry(f"+{left + (right - left - w) // 2}+{max(top + 20, top + (bottom - top - h) // 2)}")
        win.lift()
        win.focus_force()

    def _field(self, parent, label, var, secret=False, width=44):
        t = self.theme
        tk.Label(parent, text=label, bg=t.card, fg=t.text,
                 font=("Segoe UI", 9)).pack(anchor="w", pady=(6, 2))
        entry = tk.Entry(
            parent, textvariable=var, width=width, relief="flat", bd=0,
            highlightthickness=1, highlightbackground=t.border, highlightcolor=t.accent,
            bg=t.field, fg=t.text, insertbackground=t.text, font=("Segoe UI", 9),
            show="\u2022" if secret else "",
        )
        entry.pack(anchor="w", ipady=4, ipadx=6)
        if secret:
            shown = {"v": False}

            def toggle():
                shown["v"] = not shown["v"]
                entry.configure(show="" if shown["v"] else "\u2022")
                link.configure(text="Hide" if shown["v"] else "Show")

            link = tk.Label(parent, text="Show", bg=t.card, fg=t.muted,
                            font=("Segoe UI", 8, "underline"), cursor="hand2")
            link.pack(anchor="w")
            link.bind("<Button-1>", lambda e: toggle())
        return entry

    def _sync_panels(self):
        for pid, panel in self.panels.items():
            panel.pack_forget()
        active = self.vars["provider"].get()
        if active in self.panels:
            self.panels[active].pack(anchor="w", padx=18, fill="x")
        self.test_label.configure(text="")

    def collect(self) -> dict:
        return {
            "provider": self.vars["provider"].get(),
            "gemini": {"apiKey": self.vars["gemini_key"].get().strip(),
                       "model": self.vars["gemini_model"].get().strip()},
            "openrouter": {"apiKey": self.vars["or_key"].get().strip(),
                           "model": self.vars["or_model"].get().strip()},
            "ollama": {"endpoint": self.vars["ol_endpoint"].get().strip(),
                       "model": self.vars["ol_model"].get().strip()},
            "hotkey": self.vars["hotkey"].get().strip(),
            "defaultAction": self.vars["default_action"].get(),
            "autoReplace": bool(self.vars["auto_replace"].get()),
            "restoreClipboard": bool(self.vars["restore_clipboard"].get()),
            "liveUnderline": bool(self.vars["live_underline"].get()),
            "liveStyleSuggestions": bool(self.vars["live_style"].get()),
            "liveGrammar": bool(self.vars["live_grammar"].get()),
        }

    def _save(self):
        message, ok = self.on_save(self.collect())
        self.save_label.configure(text=message, fg=self.theme.text if ok else self.theme.error)
        self.win.after(4000, lambda: self._destroyed or self.save_label.configure(text=""))

    def _test(self):
        self.btn_test.configure(state="disabled")
        self.test_label.configure(text="Checking\u2026", fg=self.theme.muted)
        self.on_test(self.collect())

    def show_test_result(self, message, ok):
        if self._destroyed:
            return
        self.test_label.configure(text=message, fg=self.theme.text if ok else self.theme.error)
        self.btn_test.configure(state="normal")

    def close(self):
        self.on_close()

    def destroy(self):
        if self._destroyed:
            return
        self._destroyed = True
        try:
            self.win.destroy()
        except Exception:
            pass
