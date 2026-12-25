@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js from https://nodejs.org first, then run this again. & pause & exit /b 1)
call npx --yes wrangler@4 login || (pause & exit /b 1)
call npx --yes wrangler@4 deploy
pause
