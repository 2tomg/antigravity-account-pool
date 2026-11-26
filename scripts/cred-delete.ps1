# Delete a Windows Credential Manager entry.
param(
    [Parameter(Mandatory = $true)][string]$Target,
    [int]$Type = 1
)

$ErrorActionPreference = 'Stop'

$sig = @'
using System;
using System.Runtime.InteropServices;

public class CredDeleter {
  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDelete(string target, uint type, uint flags);
}
'@
Add-Type -TypeDefinition $sig -ErrorAction Stop

if ([CredDeleter]::CredDelete($Target, [uint32]$Type, 0)) {
    Write-Output "OK deleted $Target"
    exit 0
}

$err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
if ($err -eq 1168) {
    # ERROR_NOT_FOUND
    Write-Output "OK already-absent $Target"
    exit 0
}
Write-Error "CredDelete failed with Win32 error $err"
exit 4
