@echo off
cd /d "%~dp0..\server" || exit /b 1
node --experimental-transform-types --import ./resolve-hook.mjs --test test/*.test.ts > t.out 2> t.err
echo code=%ERRORLEVEL% > t.exit
