# Установка FamilyCloud на Windows.
# Запуск: правый клик по файлу → «Выполнить с помощью PowerShell»
#   или:  powershell -ExecutionPolicy Bypass -File install.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Ask([string]$q, [string]$def) {
    $a = Read-Host "$q [$def]"
    if ([string]::IsNullOrWhiteSpace($a)) { return $def } else { return $a.Trim() }
}
function Step([string]$t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }

Step "1. Python"
if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    Write-Host "Python не найден — устанавливаю через winget..."
    winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}
python --version

Step "2. Зависимости"
if (-not (Test-Path ".venv")) { python -m venv .venv }
& .\.venv\Scripts\python.exe -m pip install --upgrade pip -q
& .\.venv\Scripts\python.exe -m pip install -r requirements.txt -q
Write-Host "OK"

Step "3. Где хранить файлы"
if (-not (Test-Path "config.toml")) {
    $primary = Ask "Папка для хранения" "D:\FamilyCloud"
    $mirror  = Ask "Папка-копия на ДРУГОМ физическом диске (пусто = без копии)" ""
    # если указан корень диска (E:\ или E:), кладём в папку FamilyCloud на нём
    if ($primary -match '^[A-Za-z]:\\?$') { $primary = $primary.Substring(0,2) + '\FamilyCloud' }
    if ($mirror  -match '^[A-Za-z]:\\?$') { $mirror  = $mirror.Substring(0,2)  + '\FamilyCloud' }
    $net     = Ask "Разрешить вход по паролю из интернета? (да/нет; нет = снаружи работают только гостевые ссылки)" "да"
    $cfg = Get-Content "config.example.toml" -Raw -Encoding UTF8
    $cfg = $cfg -replace 'primary = "[^"]*"', ('primary = "' + ($primary -replace '\\', '/') + '"')
    $cfg = $cfg -replace 'mirror = "[^"]*"',  ('mirror = "'  + ($mirror  -replace '\\', '/') + '"')
    if ($net -match '^н') { $cfg = $cfg -replace 'internet_login = true', 'internet_login = false' }
    [IO.File]::WriteAllText("$PSScriptRoot\config.toml", $cfg, (New-Object Text.UTF8Encoding $false))
    Write-Host "Настройки сохранены в config.toml"
} else {
    Write-Host "config.toml уже есть — оставляю как есть"
}
$cfgText = Get-Content "config.toml" -Raw -Encoding UTF8
$primaryPath = ([regex]::Match($cfgText, 'primary = "([^"]*)"').Groups[1].Value) -replace '/', '\'
$mirrorPath  = ([regex]::Match($cfgText, 'mirror = "([^"]*)"').Groups[1].Value) -replace '/', '\'

Step "4. Пользователь"
$users = & .\.venv\Scripts\python.exe cli.py users
if (-not $users) {
    do {
        $u = Ask "Логин администратора (латиница и цифры, без @ — это НЕ пароль)" "alibek"
        $ok = $u -match '^[a-zA-Z0-9_.-]{2,32}$'
        if (-not $ok) { Write-Host "Недопустимый логин, попробуйте ещё раз" -ForegroundColor Yellow }
    } until ($ok)
    & .\.venv\Scripts\python.exe cli.py adduser $u --admin
} else {
    Write-Host "Пользователи уже есть:"; $users
}

Step "5. Защита папок (доступ только у вас, SYSTEM и администраторов)"
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
foreach ($p in @($primaryPath, $mirrorPath)) {
    if ([string]::IsNullOrWhiteSpace($p)) { continue }
    New-Item -ItemType Directory -Force -Path $p | Out-Null
    icacls "$p" /inheritance:r /grant:r "${me}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
    if (Test-Path "$p\.familycloud") { attrib +h "$p\.familycloud" | Out-Null }
    Write-Host "  $p — доступ ограничен"
}

Step "6. Автозапуск при входе в Windows"
$bat = Join-Path $PSScriptRoot "start.bat"
schtasks /Create /TN "FamilyCloud" /TR "cmd /c start `"FamilyCloud`" /min `"$bat`"" /SC ONLOGON /RL LIMITED /F | Out-Null
Write-Host "Задача «FamilyCloud» создана"

Step "Готово"
Write-Host "Запускаю сервер... Откройте в браузере: http://127.0.0.1:8080" -ForegroundColor Green
Write-Host "Дальше: запустите cloudflare.ps1, чтобы открыть доступ из интернета."
Start-Process "cmd" -ArgumentList "/c start `"FamilyCloud`" /min `"$bat`""
Start-Sleep 3
Start-Process "http://127.0.0.1:8080"
