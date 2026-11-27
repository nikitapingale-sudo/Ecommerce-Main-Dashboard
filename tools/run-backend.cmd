@echo off
REM Start the API backend if it is not already running.
REM
REM Checks for an api.py PROCESS, not a health probe: during a heavy
REM aggregation the backend does not answer within a few seconds, and a probe
REM concluded it was dead and started a SECOND instance. Two backends each held
REM a ~2.5GB dataset and served snapshot builds from different copies.
REM
REM %SystemRoot% paths are deliberate - see run-ngrok.cmd.
%SystemRoot%\System32\wbem\WMIC.exe process where "name='python.exe'" get commandline 2>nul | %SystemRoot%\System32\find.exe /I "api.py" >nul
if %ERRORLEVEL%==0 exit /b 0
start "" /B "C:\Python314\python.exe" -u "%~dp0..\trial\scripts\api.py" > "%TEMP%\pw-api.out.log" 2> "%TEMP%\pw-api.err.log"
exit /b 0
