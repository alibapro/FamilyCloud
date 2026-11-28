@echo off
cd /d "%~dp0"
title FamilyCloud
.venv\Scripts\python.exe cli.py serve
