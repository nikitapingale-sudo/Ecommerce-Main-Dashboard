@echo off
REM Start the API backend if it is not already running.
REM
REM Checks for an api.py PROCESS, not a health probe: during a heavy
REM aggregation the backend does not answer within a few seconds, and a probe
REM concluded it was dead and started a SECOND instance. Two backends each held
REM a ~2.5GB dataset and served snapshot builds from different copies.
REM
REM %SystemRoot% paths are deliberate - see run-ngrok.cmd.
REM
REM PowerShell/CIM, not WMIC: WMIC.exe was removed from Windows (gone on build
REM 26300, found 28 Nov 2026). With it missing the check always said "not
REM running", so this script could never see a live backend.
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "if (Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -match 'api\.py' }) { exit 0 } else { exit 1 }"
if %ERRORLEVEL%==0 exit /b 0
start "" /B "C:\Python314\python.exe" -u "%~dp0..\trial\scripts\api.py" > "%TEMP%\pw-api.out.log" 2> "%TEMP%\pw-api.err.log"
exit /b 0
