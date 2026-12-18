$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
trap {
    Write-Host ""
    Write-Host "Muse Studio 未能启动" -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Yellow
    exit 1
}
$dataDir = Join-Path $root "data"
$logDir = Join-Path $dataDir "logs"
$profileDir = Join-Path $dataDir "browser-profiles"
New-Item -ItemType Directory -Force -Path $logDir, (Join-Path $dataDir "agent"), $profileDir | Out-Null

$pidFile = Join-Path $dataDir "pids.json"
try {
    $launchLock = [IO.File]::Open((Join-Path $dataDir "starting.lock"), "OpenOrCreate", "ReadWrite", "None")
} catch [IO.IOException] {
    Write-Host "Muse Studio 正在启动，请等待原窗口完成。"
    exit 0
}

function Resolve-BrowserPath {
    $candidates = @(
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
        "$env:LocalAppData\Google\Chrome\Application\chrome.exe",
        "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
        "$env:LocalAppData\Microsoft\Edge\Application\msedge.exe"
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    foreach ($regPath in @(
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
        "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe",
        "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"
    )) {
        try {
            $val = (Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue).'(default)'
            if ($val -and (Test-Path $val)) { return $val }
        } catch {}
    }
    return ""
}

function Ensure-PoolEnv {
    $poolEnvPath = Join-Path $root "pool\.env"
    if (Test-Path -LiteralPath $poolEnvPath) {
        $raw = Get-Content -LiteralPath $poolEnvPath -Raw -Encoding UTF8
        $m = [regex]::Match($raw, '(?m)^\s*MUSE2API_KEY\s*=\s*(.+?)\s*$')
        if ($m.Success) { return $m.Groups[1].Value.Trim("'`"") }
        throw "已有 pool\.env 缺少 MUSE2API_KEY，请检查配置。为保留原设置，未覆盖文件。"
    }
    $bytes = New-Object byte[] 16
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $apiKey = "m2a_studio_" + ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
    $browserPath = Resolve-BrowserPath
    $lines = @(
        "MUSE2API_KEY=$apiKey",
        "MUSE2API_HOST=127.0.0.1",
        "MUSE2API_PORT=18620",
        "MUSE2API_PUBLIC_BASE=http://127.0.0.1:18620",
        "MUSE2API_CHROMIUM=$browserPath",
        "MUSE2API_CDP_PORT=19220",
        "MUSE2API_PROFILE_ROOT=$profileDir",
        "MUSE2API_IMAGE_TIMEOUT=360",
        "MUSE2API_VIDEO_TIMEOUT=1800",
        "MUSE2API_CHAT_TIMEOUT=300",
        "MUSE2API_CONCURRENCY=2",
        "MUSE2API_KEEPALIVE_DISABLED_ACCOUNTS=0",
        "MUSE2API_REF_IMAGE_LOCAL_FILES=0",
        "MUSE2API_REF_IMAGE_PRIVATE_FETCH=0"
    )
    [IO.File]::WriteAllText($poolEnvPath, ($lines -join "`n"))
    Write-Host "[3/4] 已自动生成本机号池配置 pool\.env"
    return $apiKey
}

if (![Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {
    throw "此启动包需要 Windows 10/11 x64。"
}
if (!(Resolve-BrowserPath)) { throw "请先安装 Microsoft Edge 或 Google Chrome，再双击启动。" }
if (!(Test-Path -LiteralPath (Join-Path $root "canvas\web\package-lock.json"))) {
    throw "请先把 ZIP 完整解压，再双击启动。"
}
$ports = @(18620, 17381, 3010, 19220)
$busy = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
    Where-Object { $_.Port -in $ports } | Select-Object -ExpandProperty Port -Unique)
if ($busy.Count) {
    if (Test-Path -LiteralPath $pidFile) {
        $existing = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
        $running = @("web","pool","agent" | Where-Object {
            $process = Get-Process -Id $existing.$_ -ErrorAction SilentlyContinue
            $process -and $process.StartTime.ToUniversalTime().Ticks.ToString() -eq $existing.started.$_
        })
        if ($running.Count -eq 3 -and 3010 -in $busy -and 18620 -in $busy -and 17381 -in $busy) {
            Write-Host "Muse Studio 已在运行，正在打开网页。"
            Start-Process "http://127.0.0.1:3010"
            exit 0
        }
    }
    throw "端口 $($busy -join ', ') 正在使用。请先关闭其他版本或占用端口的程序，再重新启动。未结束任何进程。"
}

. (Join-Path $root "services\bootstrap.ps1")
Write-Host "[3/4] 检查本机配置..."
$poolKey = Ensure-PoolEnv

function Ensure-AppShortcuts {
    $icoPath = Join-Path $root "assets\muse-studio.ico"
    $batPath = Join-Path $root "启动 Muse Studio.bat"
    if (-not (Test-Path $icoPath) -or -not (Test-Path $batPath)) { return }
    try {
        $wsh = New-Object -ComObject WScript.Shell
        $desktop = [Environment]::GetFolderPath("Desktop")
        $targets = @(
            (Join-Path $root "Muse Studio.lnk"),
            (Join-Path $desktop "Muse Studio.lnk")
        )
        foreach ($lnkPath in $targets) {
            if (-not $lnkPath) { continue }
            $sc = $wsh.CreateShortcut($lnkPath)
            $sc.TargetPath = $batPath
            $sc.WorkingDirectory = $root
            $sc.IconLocation = "$icoPath,0"
            $sc.WindowStyle = 7
            $sc.Description = "启动月域 · Muse Studio 一体化 AI 导演工作台"
            $sc.Save()
        }
    } catch { }
}

Write-Output "[4/4] 正在启动 Muse Studio 服务..."

# 1. Start Muse Studio Pool (18620)
$env:MUSE2API_HOME = Join-Path $root "pool"
$env:MUSE2API_KEY = $poolKey
$env:MUSE2API_PROFILE_ROOT = $profileDir
try {
$poolProc = Start-Process -FilePath $pythonExe -ArgumentList "-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", "18620" -WorkingDirectory (Join-Path $root "pool") -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "pool.out.log") -RedirectStandardError (Join-Path $logDir "pool.err.log")

# 2. Start Muse Studio Agent (17381)
$env:PORT = "17381"
$env:CANVAS_AGENT_CONFIG_DIR = Join-Path $dataDir "agent"
$agentProc = Start-Process -FilePath $nodeExe -ArgumentList "dist\index.js" -WorkingDirectory $agentDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "agent.out.log") -RedirectStandardError (Join-Path $logDir "agent.err.log")

# 3. Start Muse Studio Web (3010)
$env:MUSE_STUDIO_WEB_PORT = "3010"
$webProc = Start-Process -FilePath $nodeExe -ArgumentList "services\web_server.mjs" -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "web.out.log") -RedirectStandardError (Join-Path $logDir "web.err.log")

$processInfo = @{
    started = @{
        pool = $poolProc.StartTime.ToUniversalTime().Ticks.ToString()
        agent = $agentProc.StartTime.ToUniversalTime().Ticks.ToString()
        web = $webProc.StartTime.ToUniversalTime().Ticks.ToString()
    }
    pool = $poolProc.Id
    agent = $agentProc.Id
    web = $webProc.Id
}
[IO.File]::WriteAllText($pidFile, ($processInfo | ConvertTo-Json))

foreach ($check in @(
    @{ name = "pool"; url = "http://127.0.0.1:18620/healthz" },
    @{ name = "agent"; url = "http://127.0.0.1:17381/health" },
    @{ name = "web"; url = "http://127.0.0.1:3010/health" }
)) {
    $ok = $false
    for ($i = 0; $i -lt 50; $i++) {
        try {
            $r = Invoke-WebRequest -UseBasicParsing -Uri $check.url -TimeoutSec 2
            if ($r.StatusCode -eq 200) { $ok = $true; break }
        } catch { }
        Start-Sleep -Milliseconds 300
    }
    if (-not $ok) { throw "$($check.name) 启动失败，请查看 $logDir\$($check.name).err.log" }
}
$models = Invoke-RestMethod -Uri "http://127.0.0.1:18620/v1/models" -Headers @{ Authorization = "Bearer $poolKey" } -TimeoutSec 5
if ("muse-video" -notin $models.data.id) { throw "未能连接 Muse 视频模型，请检查号池配置。" }
} catch {
    foreach ($child in @($webProc, $agentProc, $poolProc)) {
        if ($child -and !$child.HasExited) { $child.Kill() }
    }
    throw
}

Ensure-AppShortcuts
$launchLock.Dispose()
Write-Output ""
Write-Output "=========================================="
Write-Output "  Muse Studio 已就绪！"
Write-Output "  画布主页 : http://127.0.0.1:3010"
Write-Output "  月域号池 : http://127.0.0.1:3010/pool"
Write-Output "  Agent    : http://127.0.0.1:17381"
Write-Output "=========================================="

Start-Process "http://127.0.0.1:3010" | Out-Null
