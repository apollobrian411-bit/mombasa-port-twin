@echo off
REM Double-click this file to start the demo.
cd /d "%~dp0"
start "" http://localhost:8080
node tools\serve.mjs
