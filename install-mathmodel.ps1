# Migrate / install the Antigravity Account Pool plugin into MathModel Desktop.
#
# Idempotent and reversible. Preserves resources\app.asar.orig.bak and backs up
# mathmodel.db before updating provider settings.
#
#   .\install-mathmodel.ps1               install or upgrade
#   .\install-mathmodel.ps1 -Uninstall    remove MathModel integration cleanly
#   .\install-mathmodel.ps1 -DryRun       preview changes without modifying files
#   .\install-mathmodel.ps1 -NoLaunch     install without launching MathModel
#
# NOTE: Deliberately ASCII-only for Windows PowerShell 5.1 compatibility.

param(
    [switch]$Uninstall,
    [switch]$DryRun,
    [switch]$NoLaunch,
    [switch]$NoActivate,
    [string]$MathModelDir = "",
    [string]$NodePath = "",
    [int]$RelayPort = 18090,
    [int]$UiPort = 18091,
    [int]$GeminiContextTokens = 512000
)

$ErrorActionPreference = 'Stop'

if ($GeminiContextTokens -lt 100000 -or $GeminiContextTokens -gt 1048576) {
    throw "GeminiContextTokens must be between 100000 and 1048576 (got $GeminiContextTokens)"
}

$PluginId   = 'antigravity-account-pool'
$Source     = $PSScriptRoot
$ConfigDir  = Join-Path $env:USERPROFILE '.gemini\config'
$PluginDir  = Join-Path $ConfigDir "plugins\$PluginId"
$DataDir    = Join-Path $env:LOCALAPPDATA 'AntigravityAccountPool'
$RelayUrl   = "http://127.0.0.1:$RelayPort"
$UiUrl      = "http://127.0.0.1:$UiPort"

function Write-Step($msg) { Write-Host "  $msg" }
function Write-Head($msg) { Write-Host ""; Write-Host $msg -ForegroundColor Cyan }

if (-not $MathModelDir) {
    $MathModelDir = Join-Path $env:LOCALAPPDATA 'Programs\@mathmodeldesktop'
}
$MathModelExe = Join-Path $MathModelDir 'mathmodel.exe'
$ResourcesDir = Join-Path $MathModelDir 'resources'
$AsarPath     = Join-Path $ResourcesDir 'app.asar'

$mode = if ($Uninstall) { 'uninstall' } else { 'install' }
Write-Head "Antigravity Account Pool -> MathModel Desktop ($mode)"
Write-Step "source    : $Source"
Write-Step "mathmodel : $MathModelDir"
Write-Step "data dir  : $DataDir"

# ----------------------------------------------------------------- node check

$nodeExe = if ($NodePath) { $NodePath } else { 'C:\Program Files\nodejs\node.exe' }
if (-not (Test-Path $nodeExe)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not $nodeExe -or -not (Test-Path $nodeExe)) {
    throw "node.exe not found. Install Node.js 18+ or pass -NodePath."
}
$nodeVer = & $nodeExe -v
Write-Step "node      : $nodeExe ($nodeVer)"

# ------------------------------------------------------------- mathmodel check

if (-not (Test-Path $MathModelExe) -or -not (Test-Path $AsarPath)) {
    throw "MathModel Desktop not found at $MathModelDir. Pass -MathModelDir."
}

$PatchScript = Join-Path $Source 'mathmodel\patch-mathmodel.mjs'
$SyncScript  = Join-Path $Source 'mathmodel\sync-provider.mjs'
if (-not (Test-Path $PatchScript) -or -not (Test-Path $SyncScript)) {
    throw "Missing mathmodel helper scripts under $Source\mathmodel"
}

function Ensure-DesktopHelper {
    if (([System.Management.Automation.PSTypeName]'AgPoolDesktopHelper').Type) {
        return
    }
    Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.ComponentModel;
using System.Reflection;
using System.Runtime.InteropServices;

public static class AgPoolDesktopHelper {
    [ComImport, Guid("85CB6900-4D95-11CF-960C-0080C7F4EE85"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    private interface IShellWindows {
        int Count { get; }
        [return: MarshalAs(UnmanagedType.IDispatch)] object Item([In, MarshalAs(UnmanagedType.Struct)] object index);
        [return: MarshalAs(UnmanagedType.IUnknown)] object _NewEnum();
        void Register([In, MarshalAs(UnmanagedType.IDispatch)] object pid, [In] int hwnd, [In] int swClass, out int plCookie);
        void RegisterPending([In] int lThreadId, [In, MarshalAs(UnmanagedType.Struct)] ref object pvarloc, [In, MarshalAs(UnmanagedType.Struct)] ref object pvarlocRoot, [In] int swClass, out int plCookie);
        void Revoke([In] int lCookie);
        void OnNavigate([In] int lCookie, [In, MarshalAs(UnmanagedType.Struct)] ref object pvarloc);
        void OnActivated([In] int lCookie, [In, MarshalAs(UnmanagedType.Bool)] bool fActive);
        [return: MarshalAs(UnmanagedType.IDispatch)] object FindWindowSW([In, MarshalAs(UnmanagedType.Struct)] ref object pvarloc, [In, MarshalAs(UnmanagedType.Struct)] ref object pvarlocRoot, [In] int swClass, out int pHWND, [In] int swfwOptions);
    }

    [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IServiceProvider {
        [PreserveSig] int QueryService(ref Guid guidService, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppvObject);
    }

    [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellBrowser {
        void GetWindow(out IntPtr phwnd);
        void ContextSensitiveHelp(bool fEnterMode);
        void InsertMenusSB();
        void SetMenuSB();
        void RemoveMenusSB();
        void SetStatusTextSB();
        void EnableModelessSB();
        void TranslateAcceleratorSB();
        void BrowseObject();
        void GetViewStateStream();
        void GetControlWindow();
        void SendControlMsg();
        void QueryActiveShellView([MarshalAs(UnmanagedType.Interface)] out IShellView ppshv);
    }

    [ComImport, Guid("000214E3-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellView {
        void GetWindow(out IntPtr phwnd);
        void ContextSensitiveHelp(bool fEnterMode);
        void TranslateAccelerator();
        void EnableModeless();
        void UIActivate();
        void Refresh();
        void CreateViewWindow();
        void DestroyViewWindow();
        void GetCurrentInfo();
        void AddPropertySheetPages();
        void SaveViewState();
        void SelectItem();
        [PreserveSig] int GetItemObject(uint uItem, ref Guid riid, [MarshalAs(UnmanagedType.IDispatch)] out object ppv);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        string lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("user32.dll", EntryPoint = "OpenDesktopW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenDesktopW(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    public static void LaunchViaDesktopExplorer(string exePath, string arguments, string workDir) {
        Type swType = Type.GetTypeFromCLSID(new Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39"));
        IShellWindows sw = (IShellWindows)Activator.CreateInstance(swType);
        object empty = Type.Missing;
        int hwnd = 0;
        object disp = sw.FindWindowSW(ref empty, ref empty, 8, out hwnd, 1);
        if (disp == null) {
            throw new InvalidOperationException("ShellWindows.FindWindowSW(SWC_DESKTOP) returned null");
        }
        IServiceProvider provider = (IServiceProvider)disp;
        Guid sidTopLevel = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
        Guid iidShellBrowser = new Guid("000214E2-0000-0000-C000-000000000046");
        object sbObj;
        int hr = provider.QueryService(ref sidTopLevel, ref iidShellBrowser, out sbObj);
        if (hr != 0 || sbObj == null) {
            Marshal.ThrowExceptionForHR(hr != 0 ? hr : -2147467259);
        }
        IShellBrowser sb = (IShellBrowser)sbObj;
        IShellView sv;
        sb.QueryActiveShellView(out sv);
        Guid iidDispatch = new Guid("00020400-0000-0000-C000-000000000046");
        object viewDisp;
        hr = sv.GetItemObject(0, ref iidDispatch, out viewDisp);
        if (hr != 0 || viewDisp == null) {
            Marshal.ThrowExceptionForHR(hr != 0 ? hr : -2147467259);
        }
        object appDisp = viewDisp.GetType().InvokeMember(
            "Application",
            BindingFlags.GetProperty,
            null,
            viewDisp,
            null);
        appDisp.GetType().InvokeMember(
            "ShellExecute",
            BindingFlags.InvokeMethod,
            null,
            appDisp,
            new object[] {
                exePath,
                arguments ?? "",
                workDir ?? "",
                "open",
                1
            });
    }

    public static uint LaunchOnDefaultDesktopFallback(string exePath, string workDir) {
        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.lpDesktop = @"WinSta0\Default";
        si.dwFlags = 1;
        si.wShowWindow = 1;
        PROCESS_INFORMATION pi;
        string cmdLine = "\"" + exePath + "\"";
        uint flagsBreakaway = 0x01000200;
        bool ok = CreateProcessW(
            exePath,
            cmdLine,
            IntPtr.Zero,
            IntPtr.Zero,
            false,
            flagsBreakaway,
            IntPtr.Zero,
            string.IsNullOrEmpty(workDir) ? null : workDir,
            ref si,
            out pi);
        if (!ok) {
            int err = Marshal.GetLastWin32Error();
            if (err == 5) {
                uint flagsGroup = 0x00000200;
                ok = CreateProcessW(
                    exePath,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    false,
                    flagsGroup,
                    IntPtr.Zero,
                    string.IsNullOrEmpty(workDir) ? null : workDir,
                    ref si,
                    out pi);
                if (!ok) {
                    err = Marshal.GetLastWin32Error();
                }
            }
            if (!ok) {
                throw new Win32Exception(err);
            }
        }
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return pi.dwProcessId;
    }

    public static string[] FindVisibleWindowsOnDefaultDesktop(uint[] pids) {
        var hits = new List<string>();
        if (pids == null || pids.Length == 0) {
            return hits.ToArray();
        }
        var pidSet = new HashSet<uint>(pids);
        IntPtr hDesk = OpenDesktopW("Default", 0, false, 0x0001 | 0x0040);
        if (hDesk == IntPtr.Zero) {
            return hits.ToArray();
        }
        try {
            EnumDesktopWindows(hDesk, delegate(IntPtr hWnd, IntPtr lParam) {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pidSet.Contains(pid) && IsWindowVisible(hWnd)) {
                    RECT r;
                    GetWindowRect(hWnd, out r);
                    int width = r.Right - r.Left;
                    int height = r.Bottom - r.Top;
                    var title = new StringBuilder(256);
                    GetWindowText(hWnd, title, 256);
                    var cls = new StringBuilder(256);
                    GetClassName(hWnd, cls, 256);
                    if (width >= 100 && height >= 100 && title.Length > 0) {
                        hits.Add(string.Format(
                            "hwnd=0x{0:X} pid={1} cls='{2}' title='{3}' rect=({4},{5},{6},{7})",
                            hWnd.ToInt64(), pid, cls.ToString(), title.ToString(),
                            r.Left, r.Top, r.Right, r.Bottom));
                    }
                }
                return true;
            }, IntPtr.Zero);
        } finally {
            CloseDesktop(hDesk);
        }
        return hits.ToArray();
    }
}
"@
}

function Start-OnDefaultDesktop($ExePath, $WorkDir) {
    Ensure-DesktopHelper
    try {
        [AgPoolDesktopHelper]::LaunchViaDesktopExplorer($ExePath, "", $WorkDir)
        return "desktop-explorer-com"
    } catch {
        Write-Step "desktop explorer COM launch failed ($($_.Exception.Message)); trying WinSta0\Default fallback..."
    }
    try {
        $pidOut = [AgPoolDesktopHelper]::LaunchOnDefaultDesktopFallback($ExePath, $WorkDir)
        return "createprocess-default-desktop (pid=$pidOut)"
    } catch {
        Write-Step "CreateProcessW fallback failed ($($_.Exception.Message)); falling back to Start-Process..."
    }
    Start-Process -FilePath $ExePath -WorkingDirectory $WorkDir | Out-Null
    return "start-process"
}

function Start-DetachedHiddenProcess($ExePath, $ArgString, $WorkDir) {
    $cmdLine = "`"$ExePath`" $ArgString"
    $wdir = if ($WorkDir -and (Test-Path $WorkDir)) { $WorkDir } else { Split-Path -Parent $ExePath }
    try {
        $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
        $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $cmdLine
            CurrentDirectory = $wdir
            ProcessStartupInformation = $startup
        }
        if ($res -and [int]$res.ReturnValue -eq 0) {
            return [uint32]$res.ProcessId
        }
    } catch { }
    try {
        $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $cmdLine
            CurrentDirectory = $wdir
        }
        if ($res -and [int]$res.ReturnValue -eq 0) {
            return [uint32]$res.ProcessId
        }
    } catch { }
    $p = Start-Process -FilePath $ExePath -ArgumentList $ArgString -WorkingDirectory $wdir -WindowStyle Hidden -PassThru
    return [uint32]$p.Id
}

function Stop-MathModelIfRunning {
    $procs = @(Get-Process mathmodel -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) { return $false }
    Write-Step "closing running MathModel ($($procs.Count) processes)..."
    foreach ($p in $procs) {
        try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { }
    }
    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 200
        if (@(Get-Process mathmodel -ErrorAction SilentlyContinue).Count -eq 0) {
            return $true
        }
    }
    return $true
}

# ------------------------------------------------------------------ uninstall

if ($Uninstall) {
    Write-Head "Removing MathModel integration"
    if ($DryRun) {
        Write-Step "DRY RUN: would close MathModel, restore app.asar, remove DB provider, stop :$UiPort"
        exit 0
    }
    Stop-MathModelIfRunning | Out-Null

    try {
        Invoke-WebRequest -Uri "$UiUrl/__standalone/shutdown" -Method POST -TimeoutSec 2 -UseBasicParsing | Out-Null
        Write-Step "stopped standalone UI on :$UiPort"
    } catch { }

    $restoreOut = & $nodeExe $PatchScript --restore --resources $ResourcesDir
    Write-Step "app.asar restore: OK"

    $rmOut = & $nodeExe $SyncScript --remove
    Write-Step "mathmodel.db provider removed"

    $markerFile = Join-Path $DataDir 'mathmodel-plugin.json'
    if (Test-Path $markerFile) {
        Remove-Item -Force $markerFile -ErrorAction SilentlyContinue
    }

    if (-not $NoLaunch) {
        $launchMethod = Start-OnDefaultDesktop $MathModelExe $MathModelDir
        Write-Step "relaunched MathModel Desktop ($launchMethod)"
    }
    Write-Host ""
    Write-Host "Uninstall complete (shared Antigravity pool data kept at $DataDir)." -ForegroundColor Yellow
    exit 0
}

# ------------------------------------------------------------- sync plugin files

Write-Head "Syncing plugin runtime files"
if ($DryRun) {
    Write-Step "DRY RUN: would sync plugin to $PluginDir and write mathmodel-plugin.json"
} else {
    if (Test-Path $ConfigDir) {
        & (Join-Path $Source 'install.ps1') -NodePath $nodeExe | Out-Null
        Write-Step "synced Antigravity plugin dir: $PluginDir"
    }
    if (-not (Test-Path $DataDir)) {
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
    }
    $activePoolDir = if (Test-Path (Join-Path $PluginDir 'sidecars\pool\main.mjs')) { $PluginDir } else { $Source }
    $markerObj = [ordered]@{
        pluginDir           = $activePoolDir
        sourceDir           = $Source
        nodeExe             = $nodeExe
        relayPort           = $RelayPort
        uiPort              = $UiPort
        geminiContextTokens = $GeminiContextTokens
        installedAt         = (Get-Date).ToString('o')
    }
    $markerPath = Join-Path $DataDir 'mathmodel-plugin.json'
    [System.IO.File]::WriteAllText(
        $markerPath,
        ($markerObj | ConvertTo-Json -Depth 4),
        (New-Object System.Text.UTF8Encoding($false))
    )
    Write-Step "wrote $markerPath"
}

# ------------------------------------------------------- relay & standalone UI

Write-Head "Starting / upgrading Account Pool services"
if ($DryRun) {
    Write-Step "DRY RUN: would ensure relay :$RelayPort and standalone UI :$UiPort"
} else {
    $runtimeBase = if (Test-Path (Join-Path $PluginDir 'sidecars\pool\main.mjs')) { $PluginDir } else { $Source }
    $RelayDaemonJs = Join-Path $runtimeBase 'sidecars\pool\relay-daemon.mjs'
    $MainJs        = Join-Path $runtimeBase 'sidecars\pool\main.mjs'

    foreach ($v in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy')) {
        Remove-Item "Env:$v" -ErrorAction SilentlyContinue
    }

    # Upgrade stale relay daemon if buildId changed, then ensure alive.
    try { & $nodeExe $RelayDaemonJs --check-stale --port $RelayPort | Out-Null } catch { }
    $relayReady = $false
    for ($i = 0; $i -lt 3; $i++) {
        try {
            $r = Invoke-WebRequest -Uri "$RelayUrl/__pool/health" -TimeoutSec 2 -UseBasicParsing
            if ($r.StatusCode -eq 200) { $relayReady = $true; break }
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
    if (-not $relayReady) {
        $relayArgs = "`"$RelayDaemonJs`" --port $RelayPort"
        Start-DetachedHiddenProcess $nodeExe $relayArgs (Split-Path -Parent $RelayDaemonJs) | Out-Null
        for ($i = 0; $i -lt 30; $i++) {
            try {
                $r = Invoke-WebRequest -Uri "$RelayUrl/__pool/health" -TimeoutSec 2 -UseBasicParsing
                if ($r.StatusCode -eq 200) { $relayReady = $true; break }
            } catch {
                Start-Sleep -Milliseconds 400
            }
        }
    }
    if (-not $relayReady) {
        throw "Account pool relay failed to answer at $RelayUrl/__pool/health"
    }
    Write-Step "relay + Gemini gateway online at $RelayUrl"

    try {
        Invoke-WebRequest -Uri "$UiUrl/__standalone/shutdown" -Method POST -TimeoutSec 2 -UseBasicParsing | Out-Null
        Start-Sleep -Milliseconds 300
    } catch { }
    if ($NoLaunch) {
        $uiArgs = "`"$MainJs`" --standalone --port $UiPort --host-app mathmodel"
        Start-DetachedHiddenProcess $nodeExe $uiArgs (Split-Path -Parent $MainJs) | Out-Null
        $uiReady = $false
        for ($i = 0; $i -lt 30; $i++) {
            try {
                $r = Invoke-WebRequest -Uri "$UiUrl/__standalone/health" -TimeoutSec 2 -UseBasicParsing
                if ($r.StatusCode -eq 200) { $uiReady = $true; break }
            } catch {
                Start-Sleep -Milliseconds 400
            }
        }
        if (-not $uiReady) {
            throw "Standalone UI server failed to answer at $UiUrl/__standalone/health"
        }
        Write-Step "standalone UI panel online at $UiUrl"
    } else {
        Write-Step "old standalone UI shut down; MathModel bootstrap will start fresh :$UiPort"
    }
}

# ------------------------------------------------------- patch app.asar & db

Write-Head "Patching MathModel Desktop & syncing Gemini provider"
if ($DryRun) {
    Write-Step "DRY RUN: would close MathModel, patch $AsarPath, update mathmodel.db"
    exit 0
}

Stop-MathModelIfRunning | Out-Null

$patchJson = & $nodeExe $PatchScript --install --resources $ResourcesDir --gemini-context "$GeminiContextTokens"
$patchObj = $patchJson | ConvertFrom-Json
if (-not $patchObj.ok) {
    throw "Failed to patch $AsarPath"
}
Write-Step "patched $AsarPath (origBak=$($patchObj.status.origBakExists), exeHashMatch=$($patchObj.status.exeHashMatchesAsar))"

$syncArgs = @($SyncScript, '--relay-url', $RelayUrl)
if (-not $NoActivate) { $syncArgs += '--activate' }
$syncJson = & $nodeExe @syncArgs
$syncObj = $syncJson | ConvertFrom-Json
if (-not $syncObj.ok) {
    throw "Failed to update mathmodel.db: $($syncObj.error)"
}
Write-Step "registered provider '$($syncObj.providerName)' with $($syncObj.modelCount) models (active=$($syncObj.activeModel))"
if ($syncObj.backupPath) {
    Write-Step "database backup: $($syncObj.backupPath)"
}

if (-not $NoLaunch) {
    $launchMethod = Start-OnDefaultDesktop $MathModelExe $MathModelDir
    Write-Step "launched MathModel Desktop via $launchMethod"
    $mmStarted = $false
    $visibleOnDefaultDesktop = $false
    $visibleWinInfo = @()
    $uiReady = $false
    for ($i = 0; $i -lt 40; $i++) {
        $mmProcs = @(Get-Process mathmodel -ErrorAction SilentlyContinue)
        if ($mmProcs.Count -gt 0) {
            $mmStarted = $true
            if (-not $visibleOnDefaultDesktop) {
                $mmPids = [uint32[]]@($mmProcs | Select-Object -ExpandProperty Id)
                $visibleWinInfo = @([AgPoolDesktopHelper]::FindVisibleWindowsOnDefaultDesktop($mmPids))
                if ($visibleWinInfo.Count -gt 0) {
                    $visibleOnDefaultDesktop = $true
                }
            }
        }
        if (-not $uiReady) {
            try {
                $r = Invoke-WebRequest -Uri "$UiUrl/__standalone/health" -TimeoutSec 2 -UseBasicParsing
                if ($r.StatusCode -eq 200) { $uiReady = $true }
            } catch { }
        }
        if ($mmStarted -and $visibleOnDefaultDesktop -and $uiReady) { break }
        Start-Sleep -Milliseconds 400
    }
    Write-Step "MathModel running=$mmStarted, visibleOnDefaultDesktop=$visibleOnDefaultDesktop, standalone UI :$UiPort=$uiReady"
    if ($visibleWinInfo.Count -gt 0) {
        foreach ($w in $visibleWinInfo) {
            Write-Step "window    : $w"
        }
    }
    if (-not $visibleOnDefaultDesktop) {
        throw "MathModel started ($mmStarted) via $launchMethod, but no visible window appeared on WinSta0\Default within 16s."
    }
}

Write-Head "Done"
if ($syncObj.transportMode -eq 'acp') {
    Write-Step "Chat     : Official Antigravity CLI ($($syncObj.agyCli.version)) via agy acp --stdio ($($syncObj.modelCount) models)"
} else {
    Write-Step "Chat     : Official Gemini API Bridge ($RelayUrl) + antigravity-cli MCP"
}
Write-Step "Telemetry: $RelayUrl (shared token usage + live tok/s via :24088 proxy)"
Write-Step "MCP      : antigravity-cli (wraps unmodified agy -p / agy models)"
Write-Step "Pool UI  : $UiUrl (accessible in MathModel sidebar Account Pool button or Ctrl+Shift+A)"
