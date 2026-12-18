$pidFile = Join-Path $PSScriptRoot "data\pids.json"
if (Test-Path -LiteralPath $pidFile) {
    $pids = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
    foreach ($name in @("web", "agent", "pool")) {
        if (!$pids.$name) { continue }
        $proc = Get-Process -Id $pids.$name -ErrorAction SilentlyContinue
        if ($proc -and $proc.StartTime.ToUniversalTime().Ticks.ToString() -eq $pids.started.$name) {
            & taskkill.exe /PID $proc.Id /T /F | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "Could not stop $name." }
        }
    }
    Remove-Item -LiteralPath $pidFile -Force
}
Write-Output "Muse Studio stopped."
