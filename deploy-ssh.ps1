<#
.SYNOPSIS
    Deploy Antigravity Account Pool to a remote SSH host running Antigravity Hub Server.

.DESCRIPTION
    1. Verifies batch-mode SSH connectivity and checks remote OS/architecture.
    2. Provisions Node.js v22 LTS in ~/.local/antigravity-node (no sudo needed) if Node >= 18 is missing.
    3. Uploads plugin.json, hooks.json, hooks/, and sidecars/pool/ to ~/.gemini/config/plugins/antigravity-account-pool.
    4. Patches remote sidecar.json and hooks.json to use the resolved absolute remote node path.
    5. Optionally syncs local DPAPI-encrypted pool accounts directly into remote AES-256-GCM (0600) storage via stdin.
    6. Configures CLOUD_CODE_URL in ~/.bashrc and ~/.profile and starts relay-daemon.mjs on RelayPort.

.EXAMPLE
    .\deploy-ssh.ps1 -HostSpec "azureuser@20.210.136.222"
    .\deploy-ssh.ps1 -HostSpec "azureuser@20.210.136.222" -RestartRemoteLs
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$HostSpec,

    [int]$RelayPort = 18090,

    [switch]$SkipAccountSync,

    [switch]$RestartRemoteLs
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$PluginRoot = $PSScriptRoot
$SshBaseArgs = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=25', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'StrictHostKeyChecking=accept-new')
$NodeVersion = 'v22.14.0'

function Write-Head($msg) { Write-Host "`n== $msg ==" -ForegroundColor Cyan }
function Write-Step($msg) { Write-Host "  -> $msg" -ForegroundColor Gray }
function Write-Ok($msg)   { Write-Host "  [OK] $msg" -ForegroundColor Green }

function Invoke-RemoteBash {
    param(
        [Parameter(Mandatory = $true)][string]$Script,
        [int]$TimeoutSec = 180
    )
    $lf = $Script -replace "`r`n", "`n"
    $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($lf)
    $psi = [System.Diagnostics.ProcessStartInfo]::new('ssh', (($SshBaseArgs + @($HostSpec, 'bash -s')) -join ' '))
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)

    $proc = [System.Diagnostics.Process]::Start($psi)
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $proc.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $proc.StandardInput.Close()

    if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
        try { $proc.Kill() } catch {}
        throw "Remote command timed out after ${TimeoutSec}s"
    }
    $stdout = $outTask.GetAwaiter().GetResult()
    $stderr = $errTask.GetAwaiter().GetResult()
    if ($proc.ExitCode -ne 0) {
        throw "Remote command failed (exit $($proc.ExitCode)):`n$stderr`n$stdout"
    }
    return $stdout
}

# 1. Check SSH connectivity
Write-Head "1. Checking SSH target ($HostSpec)"
$uname = (Invoke-RemoteBash -Script "uname -srm" -TimeoutSec 20).Trim()
Write-Ok "Connected: $uname"
if ($uname -notmatch '^Linux\s') {
    throw "Unsupported remote OS: $uname (expected Linux)"
}

# 2. Ensure Node.js >= 18 on remote host (no sudo)
Write-Head "2. Checking / Installing Node.js ($NodeVersion LTS)"
$ensureNodeScript = @'
set -euo pipefail
mkdir -p "$HOME/.local/bin"

check_node() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  local major
  major=$("$bin" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)
  [ "$major" -ge 18 ] 2>/dev/null
}

NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  cand=$(command -v node)
  if check_node "$cand"; then NODE_BIN="$cand"; fi
fi
if [ -z "$NODE_BIN" ] && check_node "$HOME/.local/antigravity-node/bin/node"; then
  NODE_BIN="$HOME/.local/antigravity-node/bin/node"
fi

if [ -z "$NODE_BIN" ]; then
  arch=$(uname -m)
  case "$arch" in
    x86_64|amd64) dist_arch="x64" ;;
    aarch64|arm64) dist_arch="arm64" ;;
    *) echo "Unsupported CPU architecture: $arch" >&2; exit 1 ;;
  esac
  url="https://nodejs.org/dist/__NODE_VER__/node-__NODE_VER__-linux-${dist_arch}.tar.xz"
  tmp_dir=$(mktemp -d)
  trap 'rm -rf "$tmp_dir"' EXIT
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 15 --max-time 90 "$url" -o "$tmp_dir/node.tar.xz"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$tmp_dir/node.tar.xz" --timeout=30 "$url"
  else
    echo "Neither curl nor wget found on remote host" >&2
    exit 1
  fi
  rm -rf "$HOME/.local/antigravity-node"
  mkdir -p "$HOME/.local/antigravity-node"
  tar -xJf "$tmp_dir/node.tar.xz" --strip-components=1 -C "$HOME/.local/antigravity-node"
  NODE_BIN="$HOME/.local/antigravity-node/bin/node"
fi

if [ "$NODE_BIN" != "$HOME/.local/bin/node" ]; then
  ln -sf "$NODE_BIN" "$HOME/.local/bin/node"
  dir=$(dirname "$NODE_BIN")
  [ -x "$dir/npm" ] && ln -sf "$dir/npm" "$HOME/.local/bin/npm" || true
  [ -x "$dir/npx" ] && ln -sf "$dir/npx" "$HOME/.local/bin/npx" || true
fi

RESOLVED=$("$NODE_BIN" -e "console.log(require('fs').realpathSync(process.execPath))")
VER=$("$NODE_BIN" -v)
echo "NODE_BIN=$NODE_BIN"
echo "NODE_REAL=$RESOLVED"
echo "NODE_VER=$VER"
'@.Replace('__NODE_VER__', $NodeVersion)
$nodeOut = Invoke-RemoteBash -Script $ensureNodeScript -TimeoutSec 240
$remoteNode = $null
$remoteVer = $null
foreach ($line in ($nodeOut -split "`r?`n")) {
    if ($line -match '^NODE_BIN=(.+)$') { $remoteNode = $matches[1].Trim() }
    if ($line -match '^NODE_VER=(.+)$') { $remoteVer = $matches[1].Trim() }
}
if (-not $remoteNode) { throw "Failed to resolve remote Node path:`n$nodeOut" }
Write-Ok "Remote Node ready: $remoteNode ($remoteVer)"

# 3. Upload plugin files via tar over SSH
Write-Head "3. Uploading plugin files"
$remoteRelDir = '.gemini/config/plugins/antigravity-account-pool'
$items = @('plugin.json', 'hooks.json', 'hooks', 'sidecars')
foreach ($item in $items) {
    $full = Join-Path $PluginRoot $item
    if (-not (Test-Path $full)) { throw "Missing source item: $full" }
}

$tarCmd = "tar -cf - -C `"$PluginRoot`" --exclude=node_modules --exclude=.git $($items -join ' ') | ssh $($SshBaseArgs -join ' ') $HostSpec `"mkdir -p `$HOME/$remoteRelDir && tar --warning=no-unknown-keyword -xf - -C `$HOME/$remoteRelDir && chmod +x `$HOME/$remoteRelDir/hooks/guard.mjs `$HOME/$remoteRelDir/sidecars/pool/*.mjs`""
Write-Step "Streaming plugin archive to $HostSpec`:~/$remoteRelDir"
cmd /c $tarCmd
if ($LASTEXITCODE -ne 0) {
    throw "tar/ssh upload failed with exit code $LASTEXITCODE"
}
Write-Ok "Plugin files uploaded"

# 4. Patch sidecar.json & hooks.json on remote host to use resolved remoteNode
Write-Head "4. Patching remote manifests"
$patchScript = @'
set -euo pipefail
PLUGIN_DIR="$HOME/.gemini/config/plugins/antigravity-account-pool"
REMOTE_NODE="__REMOTE_NODE__"
export PLUGIN_DIR REMOTE_NODE
"$REMOTE_NODE" -e '
const fs = require("node:fs");
const path = require("node:path");
const pDir = process.env.PLUGIN_DIR;
const nodeBin = process.env.REMOTE_NODE;

const sidecarPath = path.join(pDir, "sidecars", "pool", "sidecar.json");
const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
sidecar.command = nodeBin;
fs.writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2) + "\n", "utf8");

const hooksPath = path.join(pDir, "hooks.json");
const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
const guardPath = path.join(pDir, "hooks", "guard.mjs");
const quotedNode = JSON.stringify(nodeBin);
const quotedGuard = JSON.stringify(guardPath);
for (const name of Object.keys(hooks)) {
  const entry = hooks[name];
  for (const evt of Object.keys(entry || {})) {
    const arr = entry[evt];
    if (!Array.isArray(arr)) continue;
    for (const h of arr) {
      if (typeof h?.command === "string") {
        const tail = h.command.includes("Stop") ? "Stop" : "PreInvocation";
        h.command = quotedNode + " " + quotedGuard + " " + tail;
      }
    }
  }
}
fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2) + "\n", "utf8");
console.log("PATCHED_OK");
'
'@.Replace('__REMOTE_NODE__', $remoteNode)
$patchOut = Invoke-RemoteBash -Script $patchScript -TimeoutSec 30
if ($patchOut -notmatch 'PATCHED_OK') { throw "Manifest patch did not confirm PATCHED_OK: $patchOut" }
Write-Ok "Updated remote sidecar.json and hooks.json with $remoteNode"

# 5. Optionally sync local account pool safely into remote AES-256-GCM encrypted pool.json
if (-not $SkipAccountSync) {
    Write-Head "5. Syncing account pool (DPAPI -> stdin -> AES-256-GCM)"
    $localPoolFile = Join-Path $env:LOCALAPPDATA 'AntigravityAccountPool\pool.json'
    if (Test-Path $localPoolFile) {
        $localNode = (Get-Command node -ErrorAction SilentlyContinue).Source
        if (-not $localNode) {
            $fallback = 'C:\Program Files\nodejs\node.exe'
            if (Test-Path $fallback) { $localNode = $fallback }
        }
        if (-not $localNode) { throw "Local node executable not found for decrypting pool tokens" }

        $poolDirUrl = ([System.Uri](Join-Path $PluginRoot 'sidecars\pool\lib\dpapi.mjs')).AbsoluteUri
        $poolMjsUrl = ([System.Uri](Join-Path $PluginRoot 'sidecars\pool\lib\pool.mjs')).AbsoluteUri

        $extractJs = @"
import { loadPool } from '$poolMjsUrl';
import { dpapiUnprotectBatch } from '$poolDirUrl';
const pool = loadPool();
const ciphers = pool.accounts.map((a) => a.tokenCipher || '');
const plains = await dpapiUnprotectBatch(ciphers);
const outAccounts = [];
for (let i = 0; i < pool.accounts.length; i++) {
  const a = pool.accounts[i];
  const dec = plains[i];
  let tokenObj = null;
  if (dec?.ok && dec.value) {
    try { tokenObj = JSON.parse(dec.value); } catch {}
  }
  if (!tokenObj?.refresh_token) continue;
  outAccounts.push({
    id: a.id,
    email: a.email,
    name: a.name ?? null,
    note: a.note ?? null,
    tier: a.tier ?? null,
    pinned: Boolean(a.pinned),
    disabled: Boolean(a.disabled),
    disabledSource: a.disabledSource ?? null,
    disabledReason: a.disabledReason ?? null,
    disabledAt: a.disabledAt ?? null,
    recoveredAt: a.recoveredAt ?? null,
    recovery: a.recovery ?? null,
    addedAt: a.addedAt ?? null,
    lastUsedAt: a.lastUsedAt ?? null,
    source: a.source ?? null,
    tokenMeta: a.tokenMeta ?? null,
    quota: a.quota ?? {},
    token: tokenObj,
  });
}
process.stdout.write(JSON.stringify({
  activeId: pool.activeId ?? null,
  settings: pool.settings ?? {},
  conversationBindings: pool.conversationBindings ?? {},
  accounts: outAccounts,
}));
"@
        $payloadJson = & $localNode --input-type=module -e $extractJs
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($payloadJson)) {
            throw "Failed to extract local pool payload (exit $LASTEXITCODE)"
        }

        $remoteImportJs = @'
import { loadPool, savePool } from `${process.env.HOME}/.gemini/config/plugins/antigravity-account-pool/sidecars/pool/lib/pool.mjs`;
import { dpapiProtectBatch, extractTokenMeta } from `${process.env.HOME}/.gemini/config/plugins/antigravity-account-pool/sidecars/pool/lib/dpapi.mjs`;

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const incoming = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const pool = loadPool();
const accounts = incoming.accounts || [];
const encoded = await dpapiProtectBatch(accounts.map((a) => JSON.stringify(a.token)));

let added = 0, updated = 0;
for (let i = 0; i < accounts.length; i++) {
  const inc = accounts[i];
  const enc = encoded[i];
  if (!enc?.ok || !enc.value) throw new Error(`encrypt failed for ${inc.email}: ${enc?.error}`);
  const tokenMeta = inc.tokenMeta || extractTokenMeta(inc.token);
  const idx = pool.accounts.findIndex((x) => x.id === inc.id || x.email?.toLowerCase() === inc.email?.toLowerCase());
  const rec = {
    id: inc.id,
    email: inc.email,
    name: inc.name ?? null,
    note: inc.note ?? null,
    tier: inc.tier ?? null,
    pinned: Boolean(inc.pinned),
    disabled: Boolean(inc.disabled),
    disabledSource: inc.disabledSource ?? null,
    disabledReason: inc.disabledReason ?? null,
    disabledAt: inc.disabledAt ?? null,
    recoveredAt: inc.recoveredAt ?? null,
    recovery: inc.recovery ?? null,
    addedAt: inc.addedAt ?? new Date().toISOString(),
    lastUsedAt: inc.lastUsedAt ?? null,
    tokenCipher: enc.value,
    tokenMeta,
    source: inc.source ?? 'ssh-sync',
    quota: inc.quota ?? {},
  };
  if (idx >= 0) {
    pool.accounts[idx] = { ...pool.accounts[idx], ...rec };
    updated++;
  } else {
    pool.accounts.push(rec);
    added++;
  }
}

if (incoming.settings && typeof incoming.settings === 'object') {
  pool.settings = { ...pool.settings, ...incoming.settings };
}
if (!pool.activeId && incoming.activeId) pool.activeId = incoming.activeId;
if (incoming.conversationBindings && typeof incoming.conversationBindings === 'object') {
  pool.conversationBindings = { ...(pool.conversationBindings || {}), ...incoming.conversationBindings };
}
savePool(pool);
console.log(JSON.stringify({ ok: true, total: pool.accounts.length, added, updated, activeId: pool.activeId }));
'@
        $remoteImportB64 = [Convert]::ToBase64String([System.Text.UTF8Encoding]::new($false).GetBytes(($remoteImportJs -replace "`r`n", "`n")))
        $remoteCmd = ('bash -c ''set -e; tmp=$(mktemp /tmp/agpool-sync-XXXXXX.mjs); trap "rm -f $tmp" EXIT; echo "{0}" | base64 -d > "$tmp"; "{1}" "$tmp"''' -f $remoteImportB64, $remoteNode)

        $psi = [System.Diagnostics.ProcessStartInfo]::new('ssh', (($SshBaseArgs + @($HostSpec, $remoteCmd)) -join ' '))
        $psi.RedirectStandardInput = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)

        $proc = [System.Diagnostics.Process]::Start($psi)
        $inBytes = [System.Text.UTF8Encoding]::new($false).GetBytes($payloadJson)
        $proc.StandardInput.BaseStream.Write($inBytes, 0, $inBytes.Length)
        $proc.StandardInput.Close()

        $syncOut = $proc.StandardOutput.ReadToEnd()
        $syncErr = $proc.StandardError.ReadToEnd()
        if (-not $proc.WaitForExit(60000) -or $proc.ExitCode -ne 0) {
            throw "Remote pool sync failed (exit $($proc.ExitCode)):`n$syncErr`n$syncOut"
        }
        Write-Ok "Account pool synced over stdin: $($syncOut.Trim())"
    } else {
        Write-Step "Local pool.json not found at $localPoolFile; skipped account sync"
    }
} else {
    Write-Step "Skipped account sync (-SkipAccountSync)"
}

# 6. Configure CLOUD_CODE_URL and PATH in ~/.bashrc & ~/.profile, then start remote relay daemon
Write-Head "6. Configuring environment & starting remote relay (:$RelayPort)"
$relaySetupScript = @'
set -euo pipefail
PLUGIN_DIR="$HOME/.gemini/config/plugins/antigravity-account-pool"
REMOTE_NODE="__REMOTE_NODE__"
RELAY_PORT="__RELAY_PORT__"
RESTART_LS="__RESTART_LS__"

update_rc() {
  local rc="$1"
  [ -f "$rc" ] || touch "$rc"
  "$REMOTE_NODE" -e '
    const fs = require("node:fs");
    const rc = process.argv[1];
    const port = process.argv[2];
    const start = "# >>> antigravity-account-pool >>>";
    const end = "# <<< antigravity-account-pool <<<";
    const block = [
      start,
      "export PATH=\"$HOME/.local/bin:$PATH\"",
      "export CLOUD_CODE_URL=\"http://127.0.0.1:" + port + "\"",
      end,
    ].join("\n");
    let raw = fs.readFileSync(rc, "utf8");
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(esc(start) + "[\\s\\S]*?" + esc(end) + "\\n?", "g");
    raw = raw.replace(re, "").trimEnd();
    const next = (raw ? raw + "\n\n" : "") + block + "\n";
    fs.writeFileSync(rc, next, "utf8");
  ' "$rc" "$RELAY_PORT"
}

update_rc "$HOME/.bashrc"
update_rc "$HOME/.profile"

pkill -u "$USER" -f 'antigravity-account-pool/sidecars/pool/relay' >/dev/null 2>&1 || true
sleep 0.4

mkdir -p "$HOME/.local/share/AntigravityAccountPool/logs"
nohup "$REMOTE_NODE" "$PLUGIN_DIR/sidecars/pool/relay-daemon.mjs" --port "$RELAY_PORT" </dev/null >>"$HOME/.local/share/AntigravityAccountPool/logs/relay-nohup.log" 2>&1 &

ok=0
for i in $(seq 1 20); do
  if "$REMOTE_NODE" -e "fetch('http://127.0.0.1:__RELAY_PORT__/__pool/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
    ok=1
    break
  fi
  sleep 0.25
done
[ "$ok" -eq 1 ] || { echo "Remote relay did not become healthy on :$RELAY_PORT" >&2; exit 1; }

if [ "$RESTART_LS" = "True" ]; then
  pids=$(pgrep -u "$USER" -f 'antigravity-hub-server/.*/language_server' || true)
  if [ -n "$pids" ]; then
    echo "RESTART_LS_PIDS=$pids"
    kill $pids || true
  fi
fi

"$REMOTE_NODE" -e "fetch('http://127.0.0.1:__RELAY_PORT__/__pool/health').then(r=>r.text()).then(t=>console.log('RELAY_HEALTH=' + t))"
'@.Replace('__REMOTE_NODE__', $remoteNode).Replace('__RELAY_PORT__', [string]$RelayPort).Replace('__RESTART_LS__', [string]$RestartRemoteLs.IsPresent)
$relayOut = Invoke-RemoteBash -Script $relaySetupScript -TimeoutSec 60
Write-Ok "Remote relay & environment configured"
foreach ($line in ($relayOut -split "`r?`n")) {
    if ($line -match '^(RELAY_HEALTH|RESTART_LS_PIDS)=') {
        Write-Step $line
    }
}

if (-not $RestartRemoteLs) {
    Write-Step "Note: Existing remote language_server was left untouched. To bind CLOUD_CODE_URL into live sessions, reconnect Antigravity SSH or re-run with -RestartRemoteLs."
}

Write-Host "`nSSH deployment complete for $HostSpec." -ForegroundColor Green
