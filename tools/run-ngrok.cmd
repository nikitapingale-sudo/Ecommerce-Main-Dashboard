@echo off
REM Keep the ngrok tunnel up. Idempotent: exits if an agent is already running.
REM
REM ngrok free allows ONE agent session, so a second instance would kill the
REM first - hence the guard rather than a blind start.
REM
REM %SystemRoot% paths are deliberate: Git for Windows ships a GNU `find` that
REM shadows the Windows one, and `find /I` then fails outright.
%SystemRoot%\System32\tasklist.exe /FI "IMAGENAME eq ngrok.exe" /NH 2>nul | %SystemRoot%\System32\find.exe /I "ngrok.exe" >nul
if %ERRORLEVEL%==0 exit /b 0
start "" /B "%~dp0ngrok.exe" http 8000 --log "%TEMP%\pw-ngrok.log" --log-format logfmt
exit /b 0
