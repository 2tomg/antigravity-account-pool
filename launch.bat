@echo off
rem ===========================================================================
rem  Antigravity launcher - hot-switch relay + local network proxy mode
rem
rem  Promotes any pending/staged local patches while Antigravity is closed,
rem  ensures the local relay daemon (:18090) and network proxy (:24088 -> Mihomo)
rem  are up, and launches Antigravity with CLOUD_CODE_URL + HTTP_PROXY flags.
rem
rem  ASCII-only on purpose: cmd renders UTF-8 source as mojibake under the
rem  default codepage.
rem
rem  Usage:
rem    launch.bat              start (closes a running instance)
rem    launch.bat 18090        start with an explicit daemon port
rem    launch.bat --norelay    start directly without the relay or local proxy
rem    launch.bat --keep       start only if Antigravity is not already running
rem    launch.bat --restore    restore official binaries before launching
rem ===========================================================================

setlocal EnableDelayedExpansion

set "RELAY_PORT=18090"
set "NO_RELAY=0"
set "KEEP_RUNNING=0"
set "RESTORE_OFFICIAL=0"

:parse
if "%~1"=="" goto parsed
if /i "%~1"=="--norelay" (
  set "NO_RELAY=1"
  shift
  goto parse
)
if /i "%~1"=="--keep" (
  set "KEEP_RUNNING=1"
  shift
  goto parse
)
if /i "%~1"=="--restore" (
  set "RESTORE_OFFICIAL=1"
  shift
  goto parse
)
set "RELAY_PORT=%~1"
shift
goto parse
:parsed

set "EXE=%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe"
set "DATA_DIR=%LOCALAPPDATA%\AntigravityAccountPool"
set "RELAY_URL=http://127.0.0.1:%RELAY_PORT%"

rem The installed plugin, which ships the relay daemon and node entry points.
rem Set PLUGIN_DIR before running if the plugin lives somewhere else.
if not defined PLUGIN_DIR set "PLUGIN_DIR=%USERPROFILE%\.gemini\config\plugins\antigravity-account-pool"

rem Node is used to run the relay daemon when nothing is listening.
if not defined NODE_EXE set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"

echo.
echo ================================================
echo   Antigravity launcher - account pool
echo ================================================
echo.

rem ------------------------------------------------------------------ exe check
if not exist "%EXE%" (
  echo [X] Antigravity.exe not found at:
  echo     %EXE%
  echo.
  echo     Install Antigravity, or edit EXE at the top of this file.
  goto fail
)
echo [.] exe: %EXE%

rem ----------------------------------------------------------- running instance
rem Use findstr, not find: Git for Windows puts its own `find` on PATH ahead of
rem the Windows one, and `find /I` then fails with "No such file or directory".
set "IS_RUNNING=0"
tasklist /FI "IMAGENAME eq Antigravity.exe" /NH 2>nul | findstr /I /C:"Antigravity.exe" >nul 2>&1
if not errorlevel 1 set "IS_RUNNING=1"

if "%IS_RUNNING%"=="1" (
  if "%KEEP_RUNNING%"=="1" (
    echo.
    echo [*] Antigravity is already running.
    echo     A relay switch only applies to a newly started instance.
    echo     Close it first, or run without --keep.
    goto fail
  )
  echo [.] closing running instance...
  taskkill /IM Antigravity.exe /F >nul 2>&1
  taskkill /IM language_server.exe /F >nul 2>&1
  rem Give the language server a moment to release its port and keyring handle.
  ping -n 4 127.0.0.1 >nul
  set "STILL_RUNNING=0"
  tasklist /FI "IMAGENAME eq Antigravity.exe" /NH 2>nul | findstr /I /C:"Antigravity.exe" >nul 2>&1
  if not errorlevel 1 set "STILL_RUNNING=1"
  if "!STILL_RUNNING!"=="1" (
    echo [X] Could not close Antigravity. Close it manually and retry.
    goto fail
  )
  echo [.] closed
) else (
  tasklist /FI "IMAGENAME eq language_server.exe" /NH 2>nul | findstr /I /C:"language_server.exe" >nul 2>&1
  if not errorlevel 1 (
    echo [.] closing lingering language_server.exe...
    taskkill /IM language_server.exe /F >nul 2>&1
    ping -n 2 127.0.0.1 >nul
  )
)

if "%RESTORE_OFFICIAL%"=="1" (
  if exist "%PLUGIN_DIR%\scripts\auto-patch.mjs" if exist "%NODE_EXE%" (
    echo [.] restoring official unmodified Antigravity binaries...
    "%NODE_EXE%" "%PLUGIN_DIR%\scripts\auto-patch.mjs" --restore
    if errorlevel 1 (
      echo [X] Failed to restore official binaries.
      goto fail
    )
  )
) else (
  if exist "%PLUGIN_DIR%\scripts\auto-patch.mjs" if exist "%NODE_EXE%" (
    echo [.] checking pending local patches...
    "%NODE_EXE%" "%PLUGIN_DIR%\scripts\auto-patch.mjs" --apply-on-launch >nul 2>&1
    if errorlevel 1 (
      echo [!] pending patch check returned warning ^(see %DATA_DIR%\logs\autopatch.log^)
    )
  )
)

rem --------------------------------------------------------------- relay check
if "%NO_RELAY%"=="1" (
  echo [.] relay disabled - hot switching OFF
  set "CLOUD_CODE_URL="
  goto launch
)

rem If the plugin published a relay.json, trust its port over the default.
rem Parse with PowerShell but keep the format string trivial so cmd quoting
rem cannot mangle it; a failure here just leaves RELAY_PORT at its default.
if exist "%DATA_DIR%\relay.json" (
  for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "$j = Get-Content -Raw -LiteralPath '%DATA_DIR%\relay.json' ^| ConvertFrom-Json; if ($j.port) { $j.port }" 2^>nul`) do (
    echo %%P | findstr /R "^[0-9][0-9]*$" >nul 2>&1
    if not errorlevel 1 set "RELAY_PORT=%%P"
  )
  set "RELAY_URL=http://127.0.0.1:!RELAY_PORT!"
)

echo [.] checking relay at %RELAY_URL% ...

rem Probe with the Windows system curl, addressed absolutely.
rem Two PATH hazards make the obvious version wrong here:
rem   - Git for Windows ships its own curl ahead of the system one
rem   - `%{http_code}` is eaten by cmd's percent expansion inside a batch file
rem The system curl is always at System32 on Win10 1803+; `-w` is avoided
rem entirely and the HTTP status is inferred from curl's own exit code, which
rem is 0 on any completed response (including 4xx) and non-zero on failure to
rem connect. That is exactly the signal needed: "is something listening".
set "CURL=%SystemRoot%\System32\curl.exe"
if not exist "%CURL%" set "CURL=curl"
set "RELAY_JS=%PLUGIN_DIR%\sidecars\pool\relay-daemon.mjs"

if exist "%RELAY_JS%" if exist "%NODE_EXE%" (
  "%NODE_EXE%" "%RELAY_JS%" --check-stale --port %RELAY_PORT% >NUL 2>&1
)

set "RELAY_OK=0"
set "TRIES=0"

:probe
set /a TRIES+=1
"%CURL%" -s -o NUL --max-time 2 "%RELAY_URL%/__pool/health" >NUL 2>&1
if not errorlevel 1 (
  set "RELAY_OK=1"
  goto probed
)
if %TRIES% GEQ 6 goto spawnrelay
ping -n 2 127.0.0.1 >NUL
goto probe

rem Nothing is listening. The in-plugin relay dies with Antigravity, so at this
rem point it is necessarily down. Start a standalone daemon that outlives
rem Antigravity restarts, then probe again.
:spawnrelay
echo [.] relay not running - starting standalone daemon...
if not exist "%RELAY_JS%" (
  echo [X] relay-daemon.mjs not found at:
  echo     %RELAY_JS%
  echo     Run install.ps1 from the plugin source directory first.
  goto fail
)
if not exist "%NODE_EXE%" (
  echo [X] node.exe not found at %NODE_EXE%
  echo     Install Node.js 18+ or edit NODE_EXE at the top of this file.
  goto fail
)

rem Clear relay/proxy env before spawning daemon so mihomo/relay never recurse into themselves.
set "CLOUD_CODE_URL="
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "http_proxy="
set "https_proxy="
set "all_proxy="

rem Detach: /B keeps it in this console's job, but the daemon is independent of
rem Antigravity. A hidden window avoids a stray terminal.
start "antigravity-pool-relay" /MIN "%NODE_EXE%" "%RELAY_JS%" --port %RELAY_PORT%
echo [.] daemon starting (node %NODE_EXE%)

set "TRIES=0"
:probe2
set /a TRIES+=1
ping -n 2 127.0.0.1 >NUL
"%CURL%" -s -o NUL --max-time 2 "%RELAY_URL%/__pool/health" >NUL 2>&1
if not errorlevel 1 (
  set "RELAY_OK=1"
  goto probed
)
if %TRIES% GEQ 15 goto probed
goto probe2

:probed
if "%RELAY_OK%"=="0" (
  echo.
  echo [X] Relay is not answering at %RELAY_URL% ^(tried %TRIES% times^)
  echo.
  echo     The relay lives inside the plugin sidecar, which Antigravity starts.
  echo     Do this once:
  echo       1. Start Antigravity normally ^(double-click the icon^)
  echo       2. Wait for the side panel to appear, then close Antigravity
  echo       3. Run this launcher again
  echo.
  echo     Or run:  launch.bat --norelay
  echo     to start without hot switching ^(fallback mode, switches restart^).
  goto fail
)
echo [.] relay OK

rem -------------------------------------------------------------------- launch
:launch
echo.
set "CLOUD_CODE_URL="
set "APP_PROXY_URL="
set "PROXY_ARGS="
if "%NO_RELAY%"=="0" (
  set "CLOUD_CODE_URL=%RELAY_URL%"
  if exist "%PLUGIN_DIR%\scripts\auto-patch.mjs" if exist "%NODE_EXE%" (
    for /f "usebackq delims=" %%C in (`""%NODE_EXE%" "%PLUGIN_DIR%\scripts\auto-patch.mjs" --resolve-cloud-code-url --relay-port !RELAY_PORT!" 2^>nul`) do (
      echo %%C| findstr /R "^http://127\.0\.0\.1:[0-9][0-9]*$" >nul 2>&1
      if not errorlevel 1 if /i not "%%C"=="%RELAY_URL%" (
        set "CLOUD_CODE_URL=%%C"
      )
    )
  )
  echo [.] Hot-switch relay CLOUD_CODE_URL=!CLOUD_CODE_URL!
  set "APP_PROXY_PORT=24088"
  if exist "%DATA_DIR%\relay.json" (
    for /f "usebackq delims=" %%A in (`powershell -NoProfile -Command "$j = Get-Content -Raw -LiteralPath '%DATA_DIR%\relay.json' ^| ConvertFrom-Json; if ($j.appProxyPort) { $j.appProxyPort }" 2^>nul`) do (
      echo %%A | findstr /R "^[0-9][0-9]*$" >nul 2>&1
      if not errorlevel 1 set "APP_PROXY_PORT=%%A"
    )
  )
  set "APP_PROXY_CAND=http://127.0.0.1:!APP_PROXY_PORT!"
  "%CURL%" -s -o NUL --max-time 2 "!APP_PROXY_CAND!/__app_proxy/health" >NUL 2>&1
  if not errorlevel 1 (
    set "APP_PROXY_URL=!APP_PROXY_CAND!"
    set "HTTP_PROXY=!APP_PROXY_URL!"
    set "HTTPS_PROXY=!APP_PROXY_URL!"
    set "ALL_PROXY=!APP_PROXY_URL!"
    set "http_proxy=!APP_PROXY_URL!"
    set "https_proxy=!APP_PROXY_URL!"
    set "all_proxy=!APP_PROXY_URL!"
    set "NO_PROXY=127.0.0.1,localhost,::1"
    set "no_proxy=127.0.0.1,localhost,::1"
    set "PROXY_ARGS=--proxy-server=!APP_PROXY_URL! --proxy-bypass-list=localhost;127.0.0.1;[::1]"
    echo [.] Network Proxy=!APP_PROXY_URL!
  ) else (
    echo [.] Network Proxy not active on !APP_PROXY_CAND!
  )
) else (
  set "CLOUD_CODE_URL="
  echo [.] local network proxy and relay skipped ^(--norelay^), CLOUD_CODE_URL unset
)

echo [.] starting Antigravity...
set "ELECTRON_RUN_AS_NODE="
start "" "%EXE%" %PROXY_ARGS%

rem Clear relay/proxy env from launcher process so guardian respawns of relay-daemon never inherit it.
set "CLOUD_CODE_URL="
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "ALL_PROXY="
set "http_proxy="
set "https_proxy="
set "all_proxy="

rem Guardian loop.
rem
rem Antigravity holds CLOUD_CODE_URL pointing at the relay for its whole
rem lifetime. If the relay dies the client cannot reach Google at all: it shows
rem "There was an unexpected issue setting up your account" and stops working,
rem even though Antigravity itself is fine. Nothing inside the client can
rem recover from that, so the watchdog lives out here.
rem
rem This window stays open on purpose. Closing it stops the guardian (the relay
rem itself keeps running); leaving it minimised is the intended steady state.
if "%NO_RELAY%"=="0" (
  if /i not "%POOL_NO_GUARD%"=="1" goto guardian
)
goto summary

:guardian
echo.
echo [.] guardian active - this window watches the relay and restarts it.
echo     Leave it open (minimise it). Closing it stops hot-switch recovery.
echo.
:guard_loop
ping -n 11 127.0.0.1 >NUL
"%CURL%" -s -o NUL --max-time 3 "%RELAY_URL%/__pool/health" >NUL 2>&1
if not errorlevel 1 goto guard_loop

rem Relay is down. Antigravity is now broken until it comes back.
echo [%TIME%] relay unreachable - restarting
tasklist /FI "IMAGENAME eq Antigravity.exe" /NH 2>NUL | findstr /I /C:"Antigravity.exe" >NUL 2>&1
start "antigravity-pool-relay" /MIN "%NODE_EXE%" "%PLUGIN_DIR%\sidecars\pool\relay-daemon.mjs" --port %RELAY_PORT%

set "WAIT=0"
:guard_wait
ping -n 2 127.0.0.1 >NUL
"%CURL%" -s -o NUL --max-time 2 "%RELAY_URL%/__pool/health" >NUL 2>&1
if not errorlevel 1 (
  echo [%TIME%] relay back up
  goto guard_loop
)
set /a WAIT+=1
if %WAIT% LSS 15 goto guard_wait
echo [%TIME%] relay did not come back after 15s - retrying next cycle
goto guard_loop

:summary
echo.
if "%NO_RELAY%"=="0" (
  echo ================================================
  echo   Hot-Switch Relay ACTIVE
  echo ================================================
  echo   CLOUD_CODE_URL : %RELAY_URL%
  if defined APP_PROXY_URL (
    echo   Network Proxy  : %APP_PROXY_URL%
  ) else (
    echo   Network Proxy  : direct ^(not active^)
  )
  echo   Antigravity launched with hot-switch relay enabled.
  echo.
  echo   Panel:  sidecar://antigravity-account-pool/pool/
) else (
  echo ================================================
  echo   Started directly ^(--norelay^)
  echo ================================================
  echo   Antigravity runs without hot-switch relay or the local proxy.
)
echo.

endlocal
exit /b 0

:fail
echo.
rem Only hold the window open when a human is watching. POOL_NO_PAUSE is set by
rem callers that need the exit code without interaction (tests, shortcuts).
if not defined POOL_NO_PAUSE pause
endlocal
exit /b 1
