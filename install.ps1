# Install / update the Antigravity Account Pool plugin.
#
# Copies this tree into ~/.gemini/config/plugins/antigravity-account-pool/.
# Idempotent: safe to re-run after editing the source.
#
#   .\install.ps1              install or update
#   .\install.ps1 -Uninstall   remove the plugin (leaves the account pool data)
#   .\install.ps1 -DryRun      show what would change
#
# NOTE: This file is deliberately ASCII-only. Windows PowerShell 5.1 reads
# BOM-less scripts as the ANSI codepage, so non-ASCII characters corrupt.

param(
    [switch]$Uninstall,
    [switch]$DryRun,
    [string]$NodePath = ""
)

$ErrorActionPreference = 'Stop'

$PluginId  = 'antigravity-account-pool'
$Source    = $PSScriptRoot
$ConfigDir = Join-Path $env:USERPROFILE '.gemini\config'
$Target    = Join-Path $ConfigDir "plugins\$PluginId"
$DataDir   = Join-Path $env:LOCALAPPDATA 'AntigravityAccountPool'

function Write-Step($msg) { Write-Host "  $msg" }
function Write-Head($msg) { Write-Host ""; Write-Host $msg -ForegroundColor Cyan }

if ($Uninstall) {
    $mode = 'uninstall'
} else {
    $mode = 'install'
}

Write-Head "Antigravity Account Pool - $mode"
Write-Step "source : $Source"
Write-Step "target : $Target"

# -------------------------------------------------------------------- checks

if (-not (Test-Path (Join-Path $Source 'plugin.json'))) {
    throw "plugin.json not found in $Source - run this from the plugin source directory"
}

if (-not (Test-Path $ConfigDir)) {
    throw "Antigravity config directory not found: $ConfigDir (is Antigravity installed?)"
}

# ----------------------------------------------------------------- unhide

if ($Uninstall) {
    if (Test-Path $Target) {
        if ($DryRun) {
            Write-Step "DRY RUN: would remove $Target"
        } else {
            Remove-Item -Recurse -Force $Target
            Write-Step "removed $Target"
        }
    } else {
        Write-Step "not installed"
    }
    Write-Step "account pool data kept at $DataDir"
    Write-Host ""
    Write-Host "Restart Antigravity (or reload the side panel) to finish." -ForegroundColor Yellow
    exit 0
}

# -------------------------------------------------------------- node check

Write-Head "Node runtime"

$nodeExe = if ($NodePath) { $NodePath } else { 'C:\Program Files\nodejs\node.exe' }
if (-not (Test-Path $nodeExe)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not (Test-Path $nodeExe)) {
    throw "node.exe not found. Install Node.js or pass -NodePath."
}
$nodeVersion = & $nodeExe -v
Write-Step "node : $nodeExe ($nodeVersion)"

$nodeMajor = [int]($nodeVersion.TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 18) {
    throw "Node 18+ required (found $nodeVersion): fetch and ESM are used"
}

# hooks.json references the absolute node path, so rewrite it if it differs.
$hooksPath = Join-Path $Source 'hooks.json'
if (Test-Path $hooksPath) {
    $hooksRaw = Get-Content $hooksPath -Raw
    $hooks = $hooksRaw | ConvertFrom-Json
    $needsRewrite = $false
    foreach ($name in $hooks.PSObject.Properties.Name) {
        $hook = $hooks.$name
        foreach ($evt in @('SessionStart','PreToolUse','PostToolUse','PreInvocation','PostInvocation','Stop')) {
            if (-not $hook.$evt) { continue }
            foreach ($h in $hook.$evt) {
                if ($h.command -and $h.command -notlike "*$nodeExe*") { $needsRewrite = $true }
            }
        }
    }
    if ($needsRewrite) {
        Write-Step "hooks.json references a different node path; patching"
        if (-not $DryRun) {
            $escaped = $nodeExe.Replace('\', '\\')
            $patched = [regex]::Replace($hooksRaw, '"[^"]*node\.exe"', '"' + $escaped + '"')
            [System.IO.File]::WriteAllText($hooksPath, $patched, (New-Object System.Text.UTF8Encoding($false)))
        }
    }
}

# ------------------------------------------------------------------- copy

Write-Head "Files"

$items = @('plugin.json', 'hooks.json', 'hooks', 'sidecars', 'mathmodel', 'README.md', 'launch.ps1', 'launch.bat', 'deploy-ssh.ps1', 'install-mathmodel.ps1')

if ($DryRun) {
    foreach ($i in $items) {
        $p = Join-Path $Source $i
        if (Test-Path $p) { Write-Step "DRY RUN: would copy $i" }
    }
    $scriptsSrc = Join-Path $Source 'scripts'
    if (Test-Path $scriptsSrc) { Write-Step "DRY RUN: would copy scripts\cred-*.ps1" }
} else {
    if (-not (Test-Path $Target)) { New-Item -ItemType Directory -Path $Target -Force | Out-Null }

    foreach ($i in $items) {
        $p = Join-Path $Source $i
        if (-not (Test-Path $p)) { continue }
        $dest = Join-Path $Target $i
        if (Test-Path $p -PathType Container) {
            # In-place copy preserves directory handles when sidecars\pool is
            # the running sidecar's working directory on Windows.
            if (-not (Test-Path $dest)) { New-Item -ItemType Directory -Path $dest -Force | Out-Null }
            $srcFiles = Get-ChildItem -Path $p -Recurse -File
            foreach ($sf in $srcFiles) {
                $rel = $sf.FullName.Substring($p.Length + 1)
                $df = Join-Path $dest $rel
                $dp = Split-Path $df -Parent
                if (-not (Test-Path $dp)) { New-Item -ItemType Directory -Path $dp -Force | Out-Null }
                Copy-Item -Force -LiteralPath $sf.FullName -Destination $df
            }
        } else {
            Copy-Item -Force -LiteralPath $p -Destination $dest
        }
        Write-Step "copied $i"
    }

    # The credential helpers are invoked at runtime, so they ship with the
    # plugin. The probe scripts do not.
    $scriptsSrc = Join-Path $Source 'scripts'
    $scriptsDst = Join-Path $Target 'scripts'
    if (Test-Path $scriptsSrc) {
        if (-not (Test-Path $scriptsDst)) { New-Item -ItemType Directory -Path $scriptsDst -Force | Out-Null }
        foreach ($f in @('cred-read.ps1', 'cred-write.ps1', 'cred-delete.ps1', 'auto-patch.mjs')) {
            $s = Join-Path $scriptsSrc $f
            if (Test-Path $s) {
                Copy-Item -Force -LiteralPath $s -Destination (Join-Path $scriptsDst $f)
                Write-Step "copied scripts\$f"
            }
        }
    }
}

if (-not $DryRun) {
    $cfgFile = Join-Path $ConfigDir 'config.json'
    $cfgScript = @'
const fs = require('fs');
const p = process.argv[1];
let cfg = {};
if (fs.existsSync(p)) {
  try { cfg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { process.exit(0); }
}
if (!cfg || typeof cfg !== 'object') cfg = {};
if (!cfg.plugins || typeof cfg.plugins !== 'object' || Array.isArray(cfg.plugins)) cfg.plugins = {};
const cur = cfg.plugins['antigravity-account-pool'];
if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, 'enabled')) {
  cfg.plugins['antigravity-account-pool'] = { ...(cur && typeof cur === 'object' ? cur : {}), enabled: true };
  const tmp = p + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
  console.log('enabled');
} else {
  console.log('ok');
}
'@
    $cfgB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($cfgScript))
    try {
        $cfgRes = & $nodeExe -e "eval(Buffer.from('$cfgB64','base64').toString())" $cfgFile 2>&1
        if ("$cfgRes" -match 'enabled') {
            Write-Step "enabled $PluginId in $cfgFile"
        }
    } catch {
        Write-Step "config.json update skipped: $($_.Exception.Message)"
    }
} else {
    Write-Step "DRY RUN: would ensure $PluginId enabled in $ConfigDir\config.json"
}

# ------------------------------------------------------------- data dir

Write-Head "Account pool data"

if (-not (Test-Path $DataDir)) {
    if ($DryRun) {
        Write-Step "DRY RUN: would create $DataDir"
    } else {
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
        Write-Step "created $DataDir"
    }
} else {
    $poolFile = Join-Path $DataDir 'pool.json'
    if (Test-Path $poolFile) {
        try {
            $pool = Get-Content $poolFile -Raw -Encoding UTF8 | ConvertFrom-Json
            Write-Step "existing pool: $($pool.accounts.Count) accounts"
        } catch {
            Write-Step "existing pool present"
        }
    } else {
        Write-Step "data dir present, no pool.json yet"
    }
}

# ------------------------------------------------------------------ done

Write-Head "Done"

if ($DryRun) {
    Write-Host "Dry run only - nothing was written." -ForegroundColor Yellow
    exit 0
}

Write-Host ""
Write-Host "Next steps:" -ForegroundColor Green
Write-Host "  1. Restart Antigravity so the plugin loads."
Write-Host "  2. Enable the plugin in Customizations if it is not already on:"
Write-Host "     customization://$PluginId"
Write-Host "  3. Open the panel:"
Write-Host "     sidecar://$PluginId/pool/"
Write-Host ""
Write-Host "For compliant network proxy routing (:24088 -> Mihomo):" -ForegroundColor Green
Write-Host "  Close Antigravity, then start it through the launcher:"
Write-Host "     powershell -ExecutionPolicy Bypass -File `"$Target\launch.ps1`""
Write-Host "  (Use -RestoreOfficial once if upgrading from an older patched build.)"
Write-Host ""
Write-Host "Logs:    $DataDir\logs\sidecar.log"
Write-Host "Pool:    $DataDir\pool.json"
Write-Host "Backups: $DataDir\backups"
