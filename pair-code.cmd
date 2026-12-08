@echo off
rem Pure-ASCII wrapper: the Chinese UI text lives in pair-code.ps1 (UTF-8 with BOM).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pair-code.ps1"
