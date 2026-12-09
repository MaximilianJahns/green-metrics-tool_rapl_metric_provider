@echo off
rem Misst einmalig die Kompressionsraten der Energy-ID-Kompressionsszenarien in Docker (fedora:44)
rem und schreibt compression_ratios.json neben diese Datei. Dauer: ca. 3-5 Minuten (+ einmalig ~35 MB Download).
setlocal
set "HERE=%~dp0"
set "OUT=%HERE%compression_ratios.json"
set "TMPOUT=%HERE%compression_ratios.tmp"
docker info >nul 2>&1
if errorlevel 1 (
    echo FEHLER: Docker Desktop laeuft nicht. Bitte starten und erneut ausfuehren.
    pause
    exit /b 1
)
if not exist "%HERE%.cache" mkdir "%HERE%.cache"
echo Messe Kompressionsraten (fedora:44, enwik8) ...
docker run --rm -v "%HERE%:/work:ro" -v "%HERE%.cache:/cache" fedora:44 bash /work/measure_compression_ratios.sh > "%TMPOUT%"
if errorlevel 1 (
    echo FEHLER: Messung fehlgeschlagen, compression_ratios.json bleibt unveraendert.
    del "%TMPOUT%" >nul 2>&1
    pause
    exit /b 1
)
move /y "%TMPOUT%" "%OUT%" >nul
echo Fertig: %OUT%
type "%OUT%"
endlocal
