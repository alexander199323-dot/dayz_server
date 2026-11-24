@echo off
title SwedenGamingCenter DayZ Manager
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0ServerManager.ps1"
echo Manager stopped. Check ServerManager.log.
pause
