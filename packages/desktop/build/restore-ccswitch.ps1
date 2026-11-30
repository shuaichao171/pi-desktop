# Executed only by a real uninstall (not an update), before removing the EXE.
# Never changes Windows-protected UserChoice or a registration another app owns.
param([Parameter(Mandatory=$true)][string]$InstallDirectory)
$ErrorActionPreference = 'Stop'
$base = [Microsoft.Win32.Registry]::CurrentUser
$key = 'Software\Classes\ccswitch'
$backup = 'Software\PiDesktop\CcSwitchProtocolBackup'
$command = '"' + [IO.Path]::Combine($InstallDirectory, 'Pi Desktop.exe') + '" --ccswitch-import -- "%1"'
function Copy-Key($source, $target) {
  & "$env:SystemRoot\System32\reg.exe" copy ('HKCU\' + $source) ('HKCU\' + $target) /s /f | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Registry copy failed' }
}
$owner = $base.OpenSubKey($backup)
$current = $base.OpenSubKey($key + '\shell\open\command')
try {
  if (!$owner -or $owner.GetValue('Version') -ne 1 -or $owner.GetValue('Owner') -ine $command -or !$current -or $current.GetValue('') -ine $command) { exit 0 }
  $previous = [bool]$owner.GetValue('Previous')
} finally { if ($owner) {$owner.Dispose()}; if ($current) {$current.Dispose()} }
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
$prog = $base.OpenSubKey('Software\Classes\PiDesktop.CcSwitch\shell\open\command')
try { $ownsProg = $prog -and $prog.GetValue('') -ieq $command } finally { if ($prog) {$prog.Dispose()} }
if ($ownsProg) {
  $base.DeleteSubKeyTree('Software\Classes\PiDesktop.CcSwitch', $false)
  $k = $base.OpenSubKey('Software\RegisteredApplications', $true)
  if ($k) { try {$k.DeleteValue('PiDesktop.CcSwitch', $false)} finally {$k.Dispose()} }
  $base.DeleteSubKeyTree('Software\PiDesktop\Capabilities', $false)
}
$base.DeleteSubKeyTree($backup, $false)
