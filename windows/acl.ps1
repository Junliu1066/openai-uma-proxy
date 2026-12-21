param([Parameter(Mandatory=$true)][string]$Path, [switch]$Initialize)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Path -PathType Container)) { throw 'Storage root missing' }
$item = Get-Item -LiteralPath $Path -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Storage root must not be a reparse point' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($Initialize) {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true,$false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
}
function Assert-Private($Entry) {
    if ($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
    $acl = Get-Acl -LiteralPath $Entry.FullName
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Unexpected owner' }
    $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if (!$rules.Count) { throw 'Missing ACL' }
    foreach ($rule in $rules) {
        if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.AccessControlType -ne 'Allow') { throw 'Unexpected ACL' }
    }
    if ($Entry.PSIsContainer) {
        if ($Entry.FullName -eq $Path -and !$acl.AreAccessRulesProtected) { throw 'Inherited root ACL' }
        if (!($rules | Where-Object { ($_.InheritanceFlags -band 3) -eq 3 -and $_.PropagationFlags -eq 0 })) { throw 'Missing inheritance' }
        foreach ($child in Get-ChildItem -LiteralPath $Entry.FullName -Force) { Assert-Private $child }
    } elseif ($Entry.LinkType -eq 'HardLink') { throw 'Unexpected hard link' }
}
Assert-Private $item
