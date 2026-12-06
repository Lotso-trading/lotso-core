@echo off
setlocal
deno run -A --node-modules-dir=none "%~dp0deploy.ts" %*
exit /b %ERRORLEVEL%
