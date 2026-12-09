@echo off
rem B3 bench launcher: node.exe is not on system PATH, so prepend it here.
rem 2026-12-03: route through scripts\dev-unc-workaround.mjs - on Z: (network
rem drive) vite crashes resolving bare imports (net use GBK mojibake leaks UNC
rem paths, see dev-unc-workaround.mjs header). That wrapper patches
rem fs.realpathSync.native before handing over to the vite CLI.
rem NOTE: keep this file ASCII-only - cmd.exe reads it with the OEM codepage.
set PATH=C:\Users\32063\infra\node-v24.10.0-win-x64;%PATH%
cd /d "%~dp0.."
call C:\Users\32063\infra\node-v24.10.0-win-x64\node.exe scripts\dev-unc-workaround.mjs
