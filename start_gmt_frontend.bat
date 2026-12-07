@echo off
rem ---------------------------------------------------------------------------
rem  Startet das lokale Green Metrics Tool Dashboard
rem  1. prueft Docker Desktop (startet es bei Bedarf)
rem  2. startet die GMT-Container (postgres, gunicorn, nginx, redis), falls noetig
rem  3. wartet, bis das Dashboard antwortet, und oeffnet es im Browser
rem ---------------------------------------------------------------------------
setlocal
set "GMT_DIR=%~dp0"
rem Dashboard-URL aus der vom Installer geschriebenen Frontend-Konfiguration lesen
set "URL=http://metrics.green-coding.internal:9142"
if exist "%GMT_DIR%frontend\js\helpers\config.js" (
    for /f "tokens=2 delims==" %%u in ('findstr /b /c:"METRICS_URL" "%GMT_DIR%frontend\js\helpers\config.js"') do set "URL=%%~u"
)
set "URL=%URL: =%"
set "URL=%URL:"=%"
set "DOCKER_EXE=%ProgramFiles%\Docker\Docker\Docker Desktop.exe"

echo [1/3] Docker Desktop pruefen ...
docker info >nul 2>&1
if not errorlevel 1 goto docker_ok
if not exist "%DOCKER_EXE%" (
    echo FEHLER: Docker Desktop ist nicht gestartet und wurde unter "%DOCKER_EXE%" nicht gefunden.
    goto fail
)
echo       Docker Desktop laeuft nicht - wird gestartet ...
start "" "%DOCKER_EXE%"
set /a TRIES=0
:wait_docker
timeout /t 3 /nobreak >nul
docker info >nul 2>&1
if not errorlevel 1 goto docker_ok
set /a TRIES+=1
if %TRIES% GEQ 60 (
    echo FEHLER: Docker Desktop antwortet nach 3 Minuten noch nicht.
    goto fail
)
goto wait_docker
:docker_ok
echo       Docker Desktop laeuft.

echo [2/3] GMT-Container pruefen ...
set "RUNNING="
for /f %%i in ('docker ps -q --filter "name=green-coding-nginx-container" --filter "status=running"') do set "RUNNING=1"
if defined RUNNING (
    echo       GMT-Container laufen bereits.
    goto wait_web
)
echo       Container werden gestartet ...
docker compose -f "%GMT_DIR%docker\compose.yml" up -d
if errorlevel 1 (
    echo FEHLER: docker compose konnte die GMT-Container nicht starten.
    goto fail
)

:wait_web
echo [3/3] Warte auf das Dashboard (%URL%) ...
set /a TRIES=0
:wait_loop
set "CODE="
for /f %%c in ('curl -s -k -o nul -w "%%{http_code}" "%URL%" 2^>nul') do set "CODE=%%c"
if "%CODE%"=="200" goto open
set /a TRIES+=1
if %TRIES% GEQ 30 (
    echo FEHLER: Das Dashboard antwortet nach 60 Sekunden nicht ^(letzter HTTP-Status: %CODE%^).
    echo         Pruefen: docker ps   und   docker compose -f "%GMT_DIR%docker\compose.yml" logs
    goto fail
)
timeout /t 2 /nobreak >nul
goto wait_loop

:open
echo       Dashboard erreichbar - wird im Browser geoeffnet.
start "" "%URL%"
endlocal
exit /b 0

:fail
echo.
pause
endlocal
exit /b 1
