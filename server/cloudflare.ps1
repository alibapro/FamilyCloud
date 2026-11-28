# Доступ к FamilyCloud из интернета через Cloudflare Tunnel.
# Порты на роутере открывать не нужно, домашний IP никто не увидит.
# Запуск: powershell -ExecutionPolicy Bypass -File cloudflare.ps1
param([string]$Token)
$ErrorActionPreference = "Stop"

if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) {
    Write-Host "Устанавливаю cloudflared..." -ForegroundColor Cyan
    winget install -e --id Cloudflare.cloudflared --accept-package-agreements --accept-source-agreements
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}

if (-not $Token) {
    Write-Host ""
    Write-Host "1 — Быстрая проверка: временный адрес *.trycloudflare.com (работает, пока открыто это окно)"
    Write-Host "2 — Постоянный адрес на вашем домене (нужен токен туннеля из панели Cloudflare, см. README)"
    $c = Read-Host "Выберите 1 или 2"
    if ($c -eq "1") {
        Write-Host "Ищите в выводе строку https://….trycloudflare.com — это адрес вашего облака." -ForegroundColor Green
        cloudflared tunnel --url http://127.0.0.1:8080
        exit
    }
    $Token = Read-Host "Вставьте токен туннеля (или всю команду из панели Cloudflare)"
}
$m = [regex]::Match($Token, 'eyJ[A-Za-z0-9_\-\.=]+')
if (-not $m.Success) { throw "Не похоже на токен туннеля Cloudflare (он начинается с eyJ...)" }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
    Write-Host "Нужны права администратора — подтвердите запрос Windows." -ForegroundColor Yellow
    Start-Process powershell -Verb RunAs -ArgumentList "-ExecutionPolicy Bypass -File `"$PSCommandPath`" -Token $($m.Value)"
    exit
}
cloudflared service install $m.Value
Write-Host "Готово: туннель установлен как служба Windows и запускается вместе с компьютером." -ForegroundColor Green
Read-Host "Нажмите Enter"
