@echo off
REM Wrapper so schtasks /TR stays short and quoting-safe.
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tunnel-watchdog.ps1"
