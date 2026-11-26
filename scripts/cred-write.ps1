# Write a Windows Credential Manager generic credential.
# Overwrites the target if it already exists.
param(
    [Parameter(Mandatory = $true)][string]$Target,
    [string]$UserName = 'antigravity',
    [ValidateSet('1', '2')][string]$Persist = '2',
    [Parameter(Mandatory = $true)][string]$BlobJson,
    [int]$Type = 1
)

$ErrorActionPreference = 'Stop'

$sig = @'
using System;
using System.Runtime.InteropServices;

public class CredWriter {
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

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredFree", SetLastError = true)]
  public static extern void CredFree(IntPtr cred);

  /// Writes a UTF-8 blob. CRED_PERSIST_LOCAL_MACHINE = 2.
  public static void Write(string target, string userName, string secret, uint type, uint persist) {
    byte[] blob = System.Text.Encoding.UTF8.GetBytes(secret);

    IntPtr blobPtr = Marshal.AllocHGlobal(blob.Length);
    IntPtr targetPtr = Marshal.StringToHGlobalUni(target);
    IntPtr userPtr = Marshal.StringToHGlobalUni(userName);

    try {
      Marshal.Copy(blob, 0, blobPtr, blob.Length);

      CREDENTIAL c = new CREDENTIAL();
      c.Flags = 0;
      c.Type = type;
      c.TargetName = targetPtr;
      c.Comment = IntPtr.Zero;
      c.CredentialBlobSize = (uint)blob.Length;
      c.CredentialBlob = blobPtr;
      c.Persist = persist;
      c.AttributeCount = 0;
      c.Attributes = IntPtr.Zero;
      c.TargetAlias = IntPtr.Zero;
      c.UserName = userPtr;

      if (!CredWrite(ref c, 0)) {
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      }
    } finally {
      if (blobPtr != IntPtr.Zero) Marshal.FreeHGlobal(blobPtr);
      if (targetPtr != IntPtr.Zero) Marshal.FreeHGlobal(targetPtr);
      if (userPtr != IntPtr.Zero) Marshal.FreeHGlobal(userPtr);
    }
  }
}
'@
Add-Type -TypeDefinition $sig -ErrorAction Stop

# Reject anything that is not valid JSON so a typo cannot shred the entry.
try {
    $null = $BlobJson | ConvertFrom-Json
} catch {
    Write-Error "BlobJson is not valid JSON: $($_.Exception.Message)"
    exit 2
}

$bytes = [System.Text.Encoding]::UTF8.GetByteCount($BlobJson)
if ($bytes -gt 2560) {
    # CRED_MAX_CREDENTIAL_BLOB_SIZE is 5 * 512 on modern Windows, but the app
    # only ever writes ~650 bytes; guard against accidental overflow anyway.
    Write-Error "Blob too large ($bytes bytes)"
    exit 3
}

[CredWriter]::Write($Target, $UserName, $BlobJson, [uint32]$Type, [uint32]$Persist)
Write-Output "OK $Target bytes=$bytes"
