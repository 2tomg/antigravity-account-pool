# Launch Antigravity with the account-pool relay enabled.
#
# Sets CLOUD_CODE_URL before starting Antigravity. The Electron shell inherits
# the environment and passes it to language_server.exe, which then routes every
# v1internal:* call through the local relay instead of straight to Google. That
# is what makes account switching hot: the relay swaps the Authorization header,
# so Antigravity never restarts and the running conversation never breaks.
#
# This file is ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less
# scripts using the ANSI codepage.

param(
    [int]$RelayPort = 18090,
    [switch]$NoRelay,
    [switch]$Restart,
    [string]$ExePath = ""
)

$ErrorActionPreference = 'Stop'

$DataDir = Join-Path $env:LOCALAPPDATA 'AntigravityAccountPool'
$RelayFile = Join-Path $DataDir 'relay.json'

function Write-Step($m) { Write-Host "  $m" }
function Write-Head($m) { Write-Host ""; Write-Host $m -ForegroundColor Cyan }

Write-Head "Antigravity launcher (account pool)"

# ------------------------------------------------------------------ locate exe

if (-not $ExePath) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe')
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $ExePath = $c; break }
    }
}
if (-not $ExePath -or -not (Test-Path $ExePath)) {
    throw "Antigravity.exe not found. Pass -ExePath."
}
Write-Step "exe: $ExePath"

# ------------------------------------------------------------- already running

$running = @(Get-Process Antigravity -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
    if (-not $Restart) {
        Write-Host ""
        Write-Host "Antigravity is already running ($($running.Count) processes)." -ForegroundColor Yellow
        Write-Host "A relay switch only applies to a newly started instance." -ForegroundColor Yellow
        Write-Host "Re-run with -Restart to close it and relaunch through the relay." -ForegroundColor Yellow
        exit 2
    }
    Write-Head "Closing running instance"
    foreach ($p in $running) {
        try { $p.CloseMainWindow() | Out-Null } catch { }
    }
    Start-Sleep -Seconds 3
    $left = @(Get-Process Antigravity -ErrorAction SilentlyContinue)
    if ($left.Count -gt 0) {
        Write-Step "force-closing $($left.Count) remaining process(es)"
        foreach ($p in $left) { try { Stop-Process -Id $p.Id -Force } catch { } }
        Start-Sleep -Seconds 2
    }
    Write-Step "closed"
}

# ---------------------------------------------------------------- relay config

$relayUrl = $null
if (-not $NoRelay) {
    if (-not (Test-Path $DataDir)) {
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
    }

    # If the sidecar already published a relay, reuse its port so the panel and
    # the launcher agree.
    if (Test-Path $RelayFile) {
        try {
            $info = Get-Content $RelayFile -Raw | ConvertFrom-Json
            if ($info.port) { $RelayPort = [int]$info.port }
            Write-Step "relay.json says port $RelayPort"
        } catch {
            Write-Step "relay.json unreadable, using -RelayPort $RelayPort"
        }
    }

    $relayUrl = "http://127.0.0.1:$RelayPort"

    # Probe it. The sidecar starts the relay; if it is not up yet, Antigravity
    # would have nothing to talk to, so fail loudly instead of hanging.
    $ok = $false
    for ($i = 0; $i -lt 20; $i++) {
        try {
            $r = Invoke-WebRequest -Uri "$relayUrl/__pool/health" -TimeoutSec 2 -UseBasicParsing
            if ($r.StatusCode -eq 200) { $ok = $true; break }
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }

    if ($ok) {
        Write-Step "relay reachable at $relayUrl"
    } else {
        Write-Host ""
        Write-Host "Relay is not answering at $relayUrl" -ForegroundColor Red
        Write-Host "Start Antigravity once normally so the plugin sidecar loads," -ForegroundColor Yellow
        Write-Host "then close it and run this launcher again." -ForegroundColor Yellow
        Write-Host ""
        Write-Host "Or run with -NoRelay to launch without hot switching." -ForegroundColor Yellow
        exit 3
    }
} else {
    Write-Step "relay disabled (-NoRelay)"
}

# --------------------------------------------------------------------- launch

Write-Head "Launching"

if ($relayUrl) {
    $env:CLOUD_CODE_URL = $relayUrl
    Write-Step "CLOUD_CODE_URL=$relayUrl"
} else {
    Remove-Item Env:\CLOUD_CODE_URL -ErrorAction SilentlyContinue
}

# Start-Process inherits this process's environment, which is where the
# CLOUD_CODE_URL value has to be for the language server to pick it up.
$proc = Start-Process -FilePath $ExePath -PassThru
Write-Step "started pid $($proc.Id)"

Write-Host ""
Write-Host "Hot switching is active." -ForegroundColor Green
Write-Host "Switching accounts in the panel now only changes relay routing;"
Write-Host "Antigravity and the current conversation keep running."
Write-Host ""
Write-Host "Verify the relay is in use:"
Write-Host "  Select-String -Path `"$env:APPDATA\Antigravity\logs\language_server.log`" -Pattern 'Overriding CloudCodeServerURL' | Select-Object -Last 1"
Write-Host ""
Write-Host "Panel: sidecar://antigravity-account-pool/pool/"
