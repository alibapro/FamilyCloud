# Публичный адрес для FamilyCloud без своего домена — через Tailscale Funnel (бесплатно).
# Адрес постоянный и трудноугадываемый: https://fc-xxxxxx.<ваша-сеть>.ts.net
# Запуск: правый клик → «Выполнить с помощью PowerShell»
$ErrorActionPreference = "Stop"

# Funnel настраивается от имени администратора
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
    Start-Process powershell -Verb RunAs -ArgumentList "-ExecutionPolicy Bypass -NoExit -File `"$PSCommandPath`""
    exit
}

$ts = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
if (-not (Test-Path $ts)) {
    Write-Host "Устанавливаю Tailscale..." -ForegroundColor Cyan
    winget install -e --id Tailscale.Tailscale --accept-package-agreements --accept-source-agreements
    Start-Sleep 5
}
if (-not (Test-Path $ts)) { throw "Tailscale не установился. Скачайте вручную: https://tailscale.com/download/windows" }

# 1. Вход в аккаунт Tailscale (откроется браузер)
$st = & $ts status --json | ConvertFrom-Json
if ($st.BackendState -ne "Running") {
    Write-Host "Войдите в Tailscale в открывшемся браузере (можно через Google)..." -ForegroundColor Yellow
    & $ts up
    $st = & $ts status --json | ConvertFrom-Json
}

# 2. Сложное имя компьютера в сети Tailscale (один раз)
$current = $st.Self.HostName
if ($current -notmatch '^fc-[a-z0-9]{6}$') {
    $chars = "abcdefghijkmnpqrstuvwxyz23456789".ToCharArray()
    $name = "fc-" + (-join (1..6 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] }))
    & $ts set --hostname=$name
    Write-Host "Имя компьютера в Tailscale: $name"
    Start-Sleep 3
}

# 3. Публикация. При первом запуске Tailscale попросит включить Funnel по ссылке — откройте её и подтвердите.
Write-Host "`nВключаю публичный доступ (Funnel) к http://127.0.0.1:8080 ..." -ForegroundColor Cyan
Write-Host "Если появится ссылка login.tailscale.com/f/funnel… — откройте её, нажмите Enable и дождитесь продолжения.`n"
& $ts funnel --bg 8080

$st = & $ts status --json | ConvertFrom-Json
$url = "https://" + $st.Self.DNSName.TrimEnd('.')
Write-Host "`nГотово! Адрес вашего облака:" -ForegroundColor Green
Write-Host "  $url" -ForegroundColor Green
Write-Host "Он постоянный и работает, пока включён компьютер (Tailscale запускается вместе с Windows)."
Set-Content -Path (Join-Path $PSScriptRoot "address.txt") -Value $url -Encoding UTF8
Start-Process $url
