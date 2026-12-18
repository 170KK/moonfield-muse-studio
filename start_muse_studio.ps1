$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$dataDir = Join-Path $root "data"
$logDir = Join-Path $dataDir "logs"
$profileDir = Join-Path $dataDir "browser-profiles"
New-Item -ItemType Directory -Force -Path $logDir, (Join-Path $dataDir "agent"), $profileDir | Out-Null

$pidFile = Join-Path $dataDir "pids.json"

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

function Find-Python {
    # Windows PowerShell 5.1 会把重定向的 stderr 当成异常。
    $ErrorActionPreference = "Continue"
    $candidates = @($env:MUSE_PYTHON)
    $candidates += (Get-Command python.exe, python3.exe -All -ErrorAction SilentlyContinue).Source
    $candidates += @(
        "$env:LocalAppData\Programs\Python\Python311\python.exe",
        "$env:USERPROFILE\miniconda3\python.exe",
        "$env:USERPROFILE\anaconda3\python.exe",
        "$env:ProgramData\miniconda3\python.exe",
        "$env:ProgramData\anaconda3\python.exe"
    )
    foreach ($p in $candidates) {
        if (-not $p -or $p -match "WindowsApps\\python" -or -not (Test-Path -LiteralPath $p)) { continue }
        & $p -c "import sys, venv, ensurepip; sys.exit(sys.version_info < (3, 10))" 2>$null
        if ($LASTEXITCODE -eq 0) { return $p }
    }
}

function Ensure-PythonVenv {
    $venvPython = Join-Path $root ".venv\Scripts\python.exe"
    if (Test-Path $venvPython) { return $venvPython }

    $sysPython = Find-Python
    if (-not $sysPython) {
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            Write-Host "[1/4] 未检测到 Python，正在通过 winget 自动安装 Python 3.11..."
            & winget install -e --id Python.Python.3.11 --silent --accept-package-agreements --accept-source-agreements | Out-Host
            $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
            $sysPython = Find-Python
        }
    }
    if (-not $sysPython) {
        throw "未找到 Python 3.10+，请先安装 Python (https://www.python.org/downloads/) 并勾选 Add to PATH 后重试。"
    }

    Write-Host "[1/4] 首次启动：正在创建 Python 虚拟环境..."
    & $sysPython -m venv (Join-Path $root ".venv") | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "创建 Python 虚拟环境失败，请检查 Python 安装。" }
    return $venvPython
}

function Ensure-PoolDependencies {
    $requirements = Join-Path $root "pool\requirements.txt"
    # 先离线检查，已有虚拟环境也可能只安装了一部分依赖。
    $ErrorActionPreference = "Continue"
    & $pythonExe -m pip install --disable-pip-version-check --no-index --dry-run -q -r $requirements 2>$null
    $ErrorActionPreference = "Stop"
    if ($LASTEXITCODE -eq 0) { return }
    Write-Host "[1/4] 正在补齐号池依赖..."
    & $pythonExe -m pip install --disable-pip-version-check -r $requirements
    if ($LASTEXITCODE -ne 0) { throw "号池依赖安装失败，请检查上方 pip 错误后重新启动。" }
}

function Ensure-NodeExe {
    $found = Get-Command node -ErrorAction SilentlyContinue
    if ($found) { return $found.Source }
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        Write-Host "[2/4] 未检测到 Node.js，正在通过 winget 自动安装 Node.js LTS..."
        & winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements | Out-Host
        $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
        $found = Get-Command node -ErrorAction SilentlyContinue
        if ($found) { return $found.Source }
    }
    throw "未找到 Node.js，请先安装 Node.js LTS (https://nodejs.org/) 后重试。"
}

function Ensure-PoolEnv {
    $poolEnvPath = Join-Path $root "pool\.env"
    if (Test-Path $poolEnvPath) {
        $raw = Get-Content $poolEnvPath -Raw -Encoding UTF8
        $m = [regex]::Match($raw, '(?m)^\s*MUSE2API_KEY\s*=\s*(.+?)\s*$')
        if ($m.Success) { return $m.Groups[1].Value.Trim("'`"") }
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
    Set-Content -Path $poolEnvPath -Value ($lines -join "`n") -Encoding UTF8
    Write-Host "[3/4] 已自动生成本机号池配置 pool\.env"
    return $apiKey
}

$pythonExe = [string](Ensure-PythonVenv | Select-Object -Last 1)
Ensure-PoolDependencies
$nodeExe = [string](Ensure-NodeExe | Select-Object -Last 1)
$npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
if (-not $npmCmd) { throw "未找到 npm.cmd，请修复 Node.js LTS 安装。" }

$agentDir = Join-Path $root "canvas\canvas-agent"
$webDir = Join-Path $root "canvas\web"
$buildWeb = -not (Test-Path (Join-Path $webDir "dist\index.html"))
if ($buildWeb) {
    $version = [version](& $nodeExe -p "process.versions.node")
    if (-not (($version.Major -eq 20 -and $version.Minor -ge 19) -or $version -ge [version]"22.12")) {
        throw "当前 Node.js $version 无法构建前端，请安装 Node.js LTS（20.x 至少 20.19，或 22.12+）。"
    }
}

$installOptions = @("--include=optional", "--prefer-offline", "--no-save", "--no-audit", "--no-fund")
Push-Location -LiteralPath $agentDir
try {
    $buildAgent = -not (Test-Path "dist\index.js")
    $arch = & $nodeExe -p "process.arch"
    $codexPackage = "node_modules\@openai\codex-win32-$arch\package.json"
    $scope = if ($buildAgent) { "--include=dev" } else { "--omit=dev" }
    & $npmCmd ls --all $scope --silent | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $codexPackage) -or ($buildAgent -and -not (Test-Path "node_modules\.bin\tsc.cmd"))) {
        Write-Host "[2/4] 正在补齐 Agent 依赖..."
        if (Test-Path "node_modules\typescript") { $scope = "--include=dev" }
        & $npmCmd install $scope @installOptions
        if ($LASTEXITCODE -ne 0) { throw "Agent 依赖安装失败，请检查上方 npm 错误。" }
        if (-not (Test-Path $codexPackage)) { throw "未能安装 Windows $arch 版 Codex，请检查 npm 下载日志。" }
    }
    if ($buildAgent) {
        & $npmCmd run build -- --noEmitOnError
        if ($LASTEXITCODE -ne 0) { throw "Agent 编译失败，请检查上方 TypeScript 错误。" }
    }
} finally { Pop-Location }

if ($buildWeb) {
    Write-Host "[2/4] 正在补齐前端依赖并构建页面..."
    Push-Location -LiteralPath $webDir
    try {
        # 仅前端沿用锁文件中的 antd 6 与 Pro Components 组合。
        & $npmCmd install --include=dev --legacy-peer-deps @installOptions
        if ($LASTEXITCODE -ne 0) { throw "前端依赖安装失败，请检查上方 npm 错误。" }
        & $npmCmd run build
        if ($LASTEXITCODE -ne 0) { throw "前端构建失败，请检查上方 Vite 错误。" }
    } finally { Pop-Location }
}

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

Ensure-AppShortcuts

Write-Output "[4/4] 正在启动 Muse Studio 服务..."

# 1. Start Muse Studio Pool (18620)
$env:MUSE2API_HOME = Join-Path $root "pool"
$poolProc = Start-Process -FilePath $pythonExe -ArgumentList "-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", "18620" -WorkingDirectory (Join-Path $root "pool") -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "pool.out.log") -RedirectStandardError (Join-Path $logDir "pool.err.log")

# 2. Start Muse Studio Agent (17381)
$env:PORT = "17381"
$env:CANVAS_AGENT_CONFIG_DIR = Join-Path $dataDir "agent"
$agentProc = Start-Process -FilePath $nodeExe -ArgumentList "dist\index.js" -WorkingDirectory $agentDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "agent.out.log") -RedirectStandardError (Join-Path $logDir "agent.err.log")

# 3. Start Muse Studio Web (3010)
$env:MUSE_STUDIO_WEB_PORT = "3010"
$webProc = Start-Process -FilePath $nodeExe -ArgumentList "services\web_server.mjs" -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir "web.out.log") -RedirectStandardError (Join-Path $logDir "web.err.log")

@{
    pool = $poolProc.Id
    agent = $agentProc.Id
    web = $webProc.Id
} | ConvertTo-Json | Set-Content $pidFile -Encoding UTF8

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
    if (-not $ok) { throw "$($check.name) 启动失败，请查看日志目录: $logDir" }
}

Write-Output ""
Write-Output "=========================================="
Write-Output "  Muse Studio 已就绪！"
Write-Output "  画布主页 : http://127.0.0.1:3010"
Write-Output "  月域号池 : http://127.0.0.1:18620/admin?key=$poolKey"
Write-Output "  Agent    : http://127.0.0.1:17381"
Write-Output "=========================================="

Start-Process "http://127.0.0.1:3010" | Out-Null
