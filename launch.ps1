# Launch Antigravity with the hot-switch relay (:18090) and local network proxy (:24088 -> Mihomo).
#
# Promotes any pending/staged local patches while Antigravity is closed,
# starts the relay daemon / network proxy if needed, and passes CLOUD_CODE_URL
# plus standard HTTP_PROXY / HTTPS_PROXY / --proxy-server flags.
#
# This file is ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less
# scripts using the ANSI codepage.

param(
    [int]$RelayPort = 18090,
    [switch]$NoRelay,
    [switch]$Restart,
    [switch]$RestoreOfficial,
    [switch]$SkipAutoPatch,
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
    foreach ($ls in @(Get-Process language_server -ErrorAction SilentlyContinue)) {
        try { Stop-Process -Id $ls.Id -Force } catch { }
    }
    Write-Step "closed"
} else {
    $leftLs = @(Get-Process language_server -ErrorAction SilentlyContinue)
    if ($leftLs.Count -gt 0) {
        Write-Step "closing $($leftLs.Count) lingering language_server process(es)"
        foreach ($ls in $leftLs) { try { Stop-Process -Id $ls.Id -Force } catch { } }
        Start-Sleep -Seconds 1
    }
}

# ---------------------------------------------------------------- relay config

$relayUrl = $null
$appProxyUrl = $null
$PluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\antigravity-account-pool'
$RelayJs = Join-Path $PluginDir 'sidecars\pool\relay-daemon.mjs'
$NodeExe = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $NodeExe)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $NodeExe = $cmd.Source }
}

$AutoPatchJs = Join-Path $PluginDir 'scripts\auto-patch.mjs'
if ($RestoreOfficial -and (Test-Path $AutoPatchJs) -and $NodeExe -and (Test-Path $NodeExe)) {
    Write-Head "Restoring official Antigravity binaries"
    & $NodeExe $AutoPatchJs --restore
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to restore official Antigravity binaries (exit $LASTEXITCODE)."
    }
    Write-Step "official binaries restored"
} elseif (-not $RestoreOfficial -and -not $SkipAutoPatch -and (Test-Path $AutoPatchJs) -and $NodeExe -and (Test-Path $NodeExe)) {
    try {
        Write-Step "checking pending local patches..."
        & $NodeExe $AutoPatchJs --apply-on-launch | Out-Null
    } catch {
        Write-Step "pending patch check warning: $($_.Exception.Message)"
    }
}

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

    if ((Test-Path $RelayJs) -and $NodeExe -and (Test-Path $NodeExe)) {
        try { & $NodeExe $RelayJs --check-stale --port $RelayPort | Out-Null } catch { }
    }

    # Probe it. If not running yet, spawn the standalone daemon automatically.
    $ok = $false
    for ($i = 0; $i -lt 4; $i++) {
        try {
            $r = Invoke-WebRequest -Uri "$relayUrl/__pool/health" -TimeoutSec 2 -UseBasicParsing
            if ($r.StatusCode -eq 200) { $ok = $true; break }
        } catch {
            Start-Sleep -Milliseconds 300
        }
    }

    if (-not $ok -and (Test-Path $RelayJs) -and $NodeExe -and (Test-Path $NodeExe)) {
        Write-Step "starting standalone relay daemon..."
        foreach ($v in @('CLOUD_CODE_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy')) {
            Remove-Item "Env:$v" -ErrorAction SilentlyContinue
        }
        Start-Process -FilePath $NodeExe -ArgumentList @($RelayJs, '--port', "$RelayPort") -WindowStyle Hidden | Out-Null
        for ($i = 0; $i -lt 30; $i++) {
            try {
                $r = Invoke-WebRequest -Uri "$relayUrl/__pool/health" -TimeoutSec 2 -UseBasicParsing
                if ($r.StatusCode -eq 200) { $ok = $true; break }
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
    }

    if ($ok) {
        Write-Step "relay reachable at $relayUrl"
        $appProxyPort = 24088
        if (Test-Path $RelayFile) {
            try {
                $info2 = Get-Content $RelayFile -Raw | ConvertFrom-Json
                if ($info2.appProxyPort) { $appProxyPort = [int]$info2.appProxyPort }
            } catch { }
        }
        $candAppUrl = "http://127.0.0.1:$appProxyPort"
        try {
            $ap = Invoke-WebRequest -Uri "$candAppUrl/__app_proxy/health" -TimeoutSec 2 -UseBasicParsing
            if ($ap.StatusCode -eq 200) {
                $appProxyUrl = $candAppUrl
                Write-Step "app proxy reachable at $appProxyUrl"
            }
        } catch {
            Write-Step "app proxy not active on $candAppUrl"
        }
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

Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
if (-not $NoRelay -and $relayUrl) {
    $env:CLOUD_CODE_URL = $relayUrl
    $chainNote = ""
    if ((Test-Path $AutoPatchJs) -and $NodeExe -and (Test-Path $NodeExe)) {
        try {
            $resolvedUrl = (& $NodeExe $AutoPatchJs --resolve-cloud-code-url --relay-port "$RelayPort" 2>$null | Select-Object -First 1)
            if ($resolvedUrl) { $resolvedUrl = $resolvedUrl.Trim() }
            if ($resolvedUrl -match '^http://127\.0\.0\.1:\d+$' -and $resolvedUrl -ne $relayUrl) {
                $env:CLOUD_CODE_URL = $resolvedUrl
                $chainNote = " (via $resolvedUrl)"
            }
        } catch { }
    }
    Write-Step "Hot-switch relay CLOUD_CODE_URL=$($env:CLOUD_CODE_URL)$chainNote"
} else {
    Remove-Item Env:\CLOUD_CODE_URL -ErrorAction SilentlyContinue
}
$launchArgs = @()
if ($appProxyUrl) {
    $env:HTTP_PROXY = $appProxyUrl
    $env:HTTPS_PROXY = $appProxyUrl
    $env:ALL_PROXY = $appProxyUrl
    $env:http_proxy = $appProxyUrl
    $env:https_proxy = $appProxyUrl
    $env:all_proxy = $appProxyUrl
    $env:NO_PROXY = "127.0.0.1,localhost,::1"
    $env:no_proxy = "127.0.0.1,localhost,::1"
    $launchArgs = @("--proxy-server=$appProxyUrl", "--proxy-bypass-list=localhost;127.0.0.1;[::1]")
    Write-Step "Network Proxy=$appProxyUrl"
} else {
    Write-Step "Launching directly without local proxy override"
}

if ($launchArgs.Count -gt 0) {
    $proc = Start-Process -FilePath $ExePath -ArgumentList $launchArgs -PassThru
} else {
    $proc = Start-Process -FilePath $ExePath -PassThru
}
Write-Step "started pid $($proc.Id)"

Write-Host ""
Write-Host "Launch complete." -ForegroundColor Green
if (-not $NoRelay -and $relayUrl) {
    if ($appProxyUrl) {
        Write-Host "Antigravity launched with hot-switch relay ($relayUrl) and proxy ($appProxyUrl)."
    } else {
        Write-Host "Antigravity launched with hot-switch relay ($relayUrl)."
    }
} else {
    Write-Host "Antigravity runs without hot-switch relay (-NoRelay)."
}
Write-Host ""
Write-Host "Panel: sidecar://antigravity-account-pool/pool/"
