@echo off
rem Abre el panel del copiador. Se puede copiar a cualquier carpeta: no depende de dónde esté.
chcp 65001 >nul
setlocal
title Panel del copiador
set "CARPETA=D:\copytrade santi\panel"
set "DIRECCION=http://127.0.0.1:7801/"
set "NPM_CONFIG_UPDATE_NOTIFIER=false"
rem Quién contesta en esa dirección: 0, este panel; 1, nadie; 2, otro programa.
set "MIRAR=fetch('%DIRECCION%',{signal:AbortSignal.timeout(10000)}).then(r=>r.text()).then(t=>t.includes('<title>Copiador</title>')?0:2).catch(e=>e.cause?.code==='ECONNREFUSED'?1:2)"

if not exist "%CARPETA%\package.json" goto sin_carpeta
where node >nul 2>nul
if errorlevel 1 goto sin_node
where npm >nul 2>nul
if errorlevel 1 goto sin_node

node -e "%MIRAR%.then(n=>process.exitCode=n)"
if errorlevel 2 goto ocupado
if not errorlevel 1 goto abierto

if not exist "%CARPETA%\node_modules\next" goto sin_compilar
if not exist "%CARPETA%\.next\BUILD_ID" goto sin_compilar

cd /d "%CARPETA%"
echo Abriendo el panel. El navegador se abre solo en cuanto esté listo.
echo Deja esta ventana abierta mientras lo uses. Para cerrar el panel, cierra esta ventana.
echo.
start "" /b node -e "const abrir=n=>%MIRAR%.then(r=>r===0?require('child_process').exec('start %DIRECCION%'):n&&setTimeout(abrir,500,n-1));abrir(120)"
call npm run start

echo.
rem Al abrirlo dos veces seguidas, la segunda encuentra el puerto ocupado por la primera.
node -e "%MIRAR%.then(n=>process.exitCode=n)"
if not errorlevel 1 goto repetido
echo El panel se ha parado. Si no lo has parado tú, el motivo está más arriba.
echo Para volver a abrirlo, cierra esta ventana y abre Panel.bat otra vez.
goto fin

:abierto
start "" "%DIRECCION%"
exit /b 0

:repetido
echo El panel ya está abierto en otra ventana. Esta la puedes cerrar.
goto fin

:ocupado
echo No se puede abrir el panel: otro programa está usando su puerto, el 7801.
echo Cierra ese programa y abre Panel.bat otra vez. Si no sabes cuál es, reinicia el PC.
goto fin

:sin_carpeta
echo No se encuentra el panel en "%CARPETA%".
echo Si has movido la carpeta, escribe la nueva en este archivo, en la línea que empieza por: set "CARPETA=
goto fin

:sin_node
echo Falta Node.js, el programa que hace funcionar el panel.
echo Instálalo desde https://nodejs.org, versión LTS, y abre Panel.bat otra vez.
goto fin

:sin_compilar
echo El panel no está preparado. Hay que hacerlo la primera vez y después de cada actualización, con internet:
echo.
echo   1. Pulsa Inicio, escribe cmd y abre "Símbolo del sistema".
echo   2. Copia estas líneas, una a una, y pulsa Intro en cada una:
echo.
echo        cd /d "%CARPETA%"
echo        set DO_NOT_TRACK=1
echo        npm install
echo        npm run build
echo.
echo   3. Abre Panel.bat otra vez.

:fin
echo.
echo Pulsa una tecla para cerrar esta ventana.
pause >nul
exit /b 1
