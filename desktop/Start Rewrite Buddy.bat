@echo off
REM Launches the app with no console window. Close it from the tray icon.
cd /d "%~dp0"
start "" pythonw.exe "%~dp0rewrite_buddy.py"
