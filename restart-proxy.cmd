@echo off
rem Pure-ASCII wrapper: UI text lives in restart-proxy.ps1 (UTF-8 with BOM).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-proxy.ps1"
