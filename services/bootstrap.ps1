# Windows PowerShell 5.1. 安装范围仅限当前解压目录。
$runtime = Join-Path $dataDir "runtime"
[void][IO.Directory]::CreateDirectory($runtime)
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Install-PortableRuntime($name, $uri, $sha256, $entry) {
    $folder = Join-Path $runtime $name
    $exe = Join-Path $folder $entry
    if (Test-Path -LiteralPath $exe) { return $exe }
    Write-Host "正在下载 $name，首次下载可能需要几分钟..."
    $zip = "$folder.zip"
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            if (!(Test-Path -LiteralPath $zip) -or (Get-FileHash -LiteralPath $zip).Hash -ne $sha256) {
                $client = New-Object Net.WebClient
                try { $client.DownloadFile($uri, $zip) } finally { $client.Dispose() }
            }
            if ((Get-FileHash -LiteralPath $zip).Hash -ne $sha256) { throw "下载文件校验不通过" }
            break
        } catch {
            if ($attempt -eq 3) { throw "$name 下载失败，请检查网络后重新双击启动。$uri $($_.Exception.Message)" }
            Start-Sleep -Seconds 2
        }
    }
    $temp = "$folder-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $temp)
    if (!(Test-Path -LiteralPath (Join-Path $temp $entry))) { throw "$name 解压失败，请检查磁盘空间。" }
    if (Test-Path -LiteralPath $folder) { Move-Item -LiteralPath $folder -Destination "$temp.old" }
    [IO.Directory]::Move($temp, $folder)
    Remove-Item -LiteralPath $zip
    return $exe
}

Write-Host "[1/4] 检查号池环境..."
$pythonExe = Install-PortableRuntime "python-3.13.17" "https://api.nuget.org/v3-flatcontainer/python/3.13.17/python.3.13.17.nupkg" "dce409744b088f94c6e37ba41f8100c384c27e029e843237364c602d30d475e5" "tools\python.exe"
$env:PYTHONNOUSERSITE = "1"
$env:PYTHONUTF8 = "1"
$env:PYTHONHOME = $null
$env:PYTHONPATH = $null
$requirements = Join-Path $root "pool\requirements.txt"
$pythonStamp = Join-Path (Split-Path $pythonExe) "installed.sha256"
$hash = (Get-FileHash -LiteralPath $requirements).Hash
$ready = (Test-Path -LiteralPath $pythonStamp) -and (Get-Content -LiteralPath $pythonStamp -Raw).Trim() -eq $hash
if ($ready) {
    & $pythonExe -c "import fastapi, uvicorn, pydantic, requests, websocket, python_multipart, PIL.Image, edge_tts, imageio_ffmpeg; imageio_ffmpeg.get_ffmpeg_exe()"
    $ready = $LASTEXITCODE -eq 0
}
if (!$ready) {
    Write-Host "正在补齐号池和视频处理依赖..."
    & $pythonExe -m pip install --disable-pip-version-check --only-binary=:all: --timeout 45 --retries 3 -r $requirements
    if ($LASTEXITCODE -ne 0) { throw "号池依赖安装失败。请检查能否访问 PyPI，联网后重新双击启动。" }
    & $pythonExe -m pip check
    if ($LASTEXITCODE -ne 0) { throw "号池依赖版本冲突，请查看上方提示。" }
    [IO.File]::WriteAllText($pythonStamp, $hash)
}

Write-Host "[2/4] 检查网页和 Agent 环境..."
$nodeExe = Install-PortableRuntime "node-24.18.0" "https://nodejs.org/dist/v24.18.0/node-v24.18.0-win-x64.zip" "0ae68406b42d7725661da979b1403ec9926da205c6770827f33aac9d8f26e821" "node-v24.18.0-win-x64\node.exe"
$nodeDir = Split-Path $nodeExe
$env:Path = "$nodeDir;$(Split-Path $pythonExe);$env:Path"
$npm = Join-Path $nodeDir "node_modules\npm\bin\npm-cli.js"
$agentDir = Join-Path $root "canvas\canvas-agent"
$webDir = Join-Path $root "canvas\web"

function Build-Component($folder, $label, $output, $required, $options) {
    Push-Location -LiteralPath $folder
    try {
        $stamp = Join-Path $folder "node_modules\.muse-lock"
        $lock = (Get-FileHash -LiteralPath "package-lock.json").Hash
        $installed = (Test-Path -LiteralPath $stamp) -and (Get-Content -LiteralPath $stamp -Raw).Trim() -eq $lock
        if (!$installed -or !(Test-Path -LiteralPath $required)) {
            Write-Host "正在安装 $label 依赖，请不要关闭窗口..."
            if ($label -eq "Agent") { Write-Host "包含约 152 MB 的 Codex 组件，下载期间可能几分钟没有新输出。" }
            & $nodeExe $npm ci --include=dev --include=optional --fetch-timeout=1200000 --prefer-offline --no-audit --no-fund @options
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $required)) { throw "$label 安装失败。请检查网络和磁盘空间后重新双击启动。" }
            $installed = $false
        }
        $rebuild = !$installed -or !(Test-Path -LiteralPath $output)
        if (!$rebuild) {
            $builtAt = (Get-Item -LiteralPath $output).LastWriteTimeUtc
            $rebuild = $null -ne (Get-ChildItem -LiteralPath src -Recurse -File | Where-Object LastWriteTimeUtc -gt $builtAt | Select-Object -First 1)
        }
        if ($rebuild) {
            Write-Host "正在构建 $label ..."
            & $nodeExe $npm run build
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $output)) { throw "$label 构建失败，请查看上方错误。" }
            [IO.File]::WriteAllText($stamp, $lock)
        }
    } finally { Pop-Location }
}
Build-Component $agentDir "Agent" "dist\index.js" "node_modules\@openai\codex-win32-x64\package.json" @()
Build-Component $webDir "网页" "dist\index.html" "node_modules\vite\bin\vite.js" @("--legacy-peer-deps")
