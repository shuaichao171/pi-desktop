# Executed only by a real uninstall (not an update), before removing the EXE.
# Never changes Windows-protected UserChoice or a registration another app owns.
# Exit code 10 (only without -Force): the user still has Pi Desktop selected as the default
# ccswitch handler, so nothing was changed and the installer prompts before continuing.
param([Parameter(Mandatory=$true)][string]$InstallDirectory, [switch]$Force)
$ErrorActionPreference = 'Stop'
$base = [Microsoft.Win32.Registry]::CurrentUser
$key = 'Software\Classes\ccswitch'
$backup = 'Software\PiDesktop\CcSwitchProtocolBackup'
$command = '"' + [IO.Path]::Combine($InstallDirectory, 'Pi Desktop.exe') + '" --ccswitch-import -- "%1"'
function Copy-Key($source, $target) {
  & "$env:SystemRoot\System32\reg.exe" copy ('HKCU\' + $source) ('HKCU\' + $target) /s /f | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Registry copy failed' }
}
function Owns-ProgId {
  $prog = $base.OpenSubKey($progId + '\shell\open\command')
  try { return [bool]($prog -and $prog.GetValue('') -ieq $command) } finally { if ($prog) {$prog.Dispose()} }
}
$progId = 'Software\Classes\PiDesktop.CcSwitch'
$ownsProg = Owns-ProgId
# Deleting our ProgId while Windows UserChoice still points at it would strand the user's default
# on a missing handler. UserChoice is protected (and never rewritten here): the installer asks
# the user to pick another default app first and re-runs this script with -Force only if they insist.
if (!$Force -and $ownsProg) {
  $choice = $base.OpenSubKey('Software\Microsoft\Windows\Shell\Associations\UrlAssociations\ccswitch\UserChoice')
  try { $isDefault = [bool]($choice -and $choice.GetValue('ProgId') -ieq 'PiDesktop.CcSwitch') } finally { if ($choice) {$choice.Dispose()} }
  if ($isDefault) { exit 10 }
}
$owner = $base.OpenSubKey($backup)
$current = $base.OpenSubKey($key + '\shell\open\command')
try {
  $ownsClass = [bool]($owner -and $owner.GetValue('Version') -eq 1 -and $owner.GetValue('Owner') -ieq $command -and $current -and $current.GetValue('') -ieq $command)
  $previous = $ownsClass -and [bool]$owner.GetValue('Previous')
} finally { if ($owner) {$owner.Dispose()}; if ($current) {$current.Dispose()} }
if (!$ownsClass -and !$ownsProg) { exit 0 }
if ($ownsClass) {
$base.DeleteSubKeyTree($backup + '\Attempt', $false)
Copy-Key $key ($backup + '\Attempt')
try {
  $base.DeleteSubKeyTree($key, $false)
  if ($previous) { Copy-Key ($backup + '\PreviousClass') $key }
} catch {
  $base.DeleteSubKeyTree($key, $false)
  Copy-Key ($backup + '\Attempt') $key
  throw
} finally { $base.DeleteSubKeyTree($backup + '\Attempt', $false) }
}
if ($ownsProg) {
  $base.DeleteSubKeyTree('Software\Classes\PiDesktop.CcSwitch', $false)
  $k = $base.OpenSubKey('Software\RegisteredApplications', $true)
  if ($k) { try {$k.DeleteValue('PiDesktop.CcSwitch', $false)} finally {$k.Dispose()} }
  $base.DeleteSubKeyTree('Software\PiDesktop\Capabilities', $false)
}
$base.DeleteSubKeyTree($backup, $false)
