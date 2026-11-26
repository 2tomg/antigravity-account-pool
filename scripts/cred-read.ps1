# Read a Windows Credential Manager entry and emit its blob as JSON.
# Read-only: uses CredRead / CredFree only.
param(
    [Parameter(Mandatory = $true)][string]$Target,
    [string]$OutFile
)

$ErrorActionPreference = 'Stop'

$sig = @'
using System;
using System.Runtime.InteropServices;

public class CredIo {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public UInt32 Flags;
    public UInt32 Type;
    public IntPtr TargetName;
    public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize;
    public IntPtr CredentialBlob;
    public UInt32 Persist;
    public UInt32 AttributeCount;
    public IntPtr Attributes;
    public IntPtr TargetAlias;
    public IntPtr UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr cred);

  public static byte[] ReadBlob(string target) {
    IntPtr p = IntPtr.Zero;
    if (!CredRead(target, 1, 0, out p)) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] buf = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) {
        Marshal.Copy(c.CredentialBlob, buf, 0, (int)c.CredentialBlobSize);
      }
      return buf;
    } finally {
      CredFree(p);
    }
  }

  public static string ReadUserName(string target, out uint type, out uint persist, out uint blobSize) {
    IntPtr p = IntPtr.Zero;
    type = 0; persist = 0; blobSize = 0;
    if (!CredRead(target, 1, 0, out p)) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      type = c.Type; persist = c.Persist; blobSize = c.CredentialBlobSize;
      return c.UserName == IntPtr.Zero ? "" : Marshal.PtrToStringUni(c.UserName);
    } finally {
      CredFree(p);
    }
  }
}
'@
Add-Type -TypeDefinition $sig -ErrorAction Stop

$type = 0; $persist = 0; $blobSize = 0
$user = [CredIo]::ReadUserName($Target, [ref]$type, [ref]$persist, [ref]$blobSize)
$blob = [CredIo]::ReadBlob($Target)

$obj = [pscustomobject]@{
    target        = $Target
    type          = $type
    persist       = $persist
    userName      = $user
    blobSize      = $blobSize
    blobB64       = [Convert]::ToBase64String($blob)
    blobUtf8      = [System.Text.Encoding]::UTF8.GetString($blob)
    blobPrintable = -join ($blob | ForEach-Object { if ($_ -ge 32 -and $_ -lt 127) { [char]$_ } else { '.' } })
}

$json = ConvertTo-Json -InputObject $obj -Depth 3 -Compress

if ($OutFile) {
    [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output "WROTE $OutFile"
} else {
    Write-Output $json
}
