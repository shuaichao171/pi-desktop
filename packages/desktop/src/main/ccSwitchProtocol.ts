import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CC_SWITCH_CHANNELS, isCcSwitchProviderLink, type CcSwitchImportRequest, type CcSwitchProtocolState } from '@pidesktop/shared/ccSwitchProtocol';

export const CC_SWITCH_REGISTRY_KEY = 'Software\\Classes\\ccswitch';
const BACKUP_KEY = 'Software\\PiDesktop\\CcSwitchProtocolBackup';
const quotePs = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Fixed, encoded PowerShell scripts only. Never pass an import URL to a shell. */
export function runProtocolPowerShell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        if (error) reject(new Error('CC Switch protocol operation failed'));
        else resolve(stdout.trim());
      });
  });
}
interface RegistryState { registered: boolean; canRestore: boolean }
export interface ProtocolHost {
  supported: boolean;
  executable: string;
  run(script: string): Promise<string>;
  isDefault(): Promise<boolean>;
  openDefaults(): Promise<void>;
}
/** Windows per-user registration. Back up the ENTIRE prior HKCU class (including
 * subkeys) before the first write; HKLM and UserChoice are never changed. Backup
 * stays outside version/profile paths so it survives app upgrades/reinstalls. */
export class CcSwitchProtocolService {
  private operation: Promise<unknown> = Promise.resolve();
  private readonly command: string;
  private readonly host: ProtocolHost;
  constructor(host: ProtocolHost) {
    this.host = host;
    this.command = `"${host.executable}" --ccswitch-import -- "%1"`;
  }
  private script(body: string): string {
    return `$ErrorActionPreference='Stop'; $base=[Microsoft.Win32.Registry]::CurrentUser; $key=${quotePs(CC_SWITCH_REGISTRY_KEY)}; $backup=${quotePs(BACKUP_KEY)}; $command=${quotePs(this.command)};
function Read-Command { $k=$base.OpenSubKey($key+'\\shell\\open\\command'); try { if($k){[string]$k.GetValue('')}else{''} } finally {if($k){$k.Dispose()}} }
function Read-Backup { $k=$base.OpenSubKey($backup); try { if($k -and $k.GetValue('Version') -eq 1){ @{ Previous=[bool]$k.GetValue('Previous'); Owner=[string]$k.GetValue('Owner') } } } finally {if($k){$k.Dispose()}} }
function Copy-Key($source,$target) { & "$env:SystemRoot\\System32\\reg.exe" copy ('HKCU\\'+$source) ('HKCU\\'+$target) /s /f | Out-Null; if($LASTEXITCODE -ne 0){throw 'Registry copy failed'} }
${body}`;
  }
  private async registryState(): Promise<RegistryState> {
    const value = JSON.parse(await this.host.run(this.script(`$b=Read-Backup; $current=Read-Command; @{registered=($current -ieq $command);canRestore=([bool]$b -and $current -ieq $b.Owner)} | ConvertTo-Json -Compress`))) as RegistryState;
    return { registered: value.registered === true, canRestore: value.canRestore === true };
  }
  async state(): Promise<CcSwitchProtocolState> {
    if (!this.host.supported) return { supported: false, registered: false, isDefault: false, canRestore: false };
    await this.operation.catch(() => {});
    return { supported: true, ...await this.registryState(), isDefault: await this.host.isDefault() };
  }
  async setEnabled(enabled: boolean): Promise<CcSwitchProtocolState> {
    if (!this.host.supported) throw new Error('CC Switch protocol registration is available in the Windows installed app only');
    const operation = this.operation.catch(() => {}).then(async () => {
      if (enabled) await this.host.run(this.script(`$current=Read-Command; $b=Read-Backup;
if($b -and $current -ine $b.Owner){throw 'Association changed; restore or select the default application in Windows first'}
if(!$b){
  if($current -ieq $command){throw 'Previous association is unavailable; use Windows Default Apps'}
  $prior=$base.OpenSubKey($key); $previous=($null -ne $prior); if($prior){$prior.Dispose()}
  $base.DeleteSubKeyTree($backup,$false);
  if($previous){Copy-Key $key ($backup+'\\PreviousClass')}
  $k=$base.CreateSubKey($backup); try {$k.SetValue('Version',1,[Microsoft.Win32.RegistryValueKind]::DWord);$k.SetValue('Previous',[int]$previous,[Microsoft.Win32.RegistryValueKind]::DWord);$k.SetValue('Owner',$command)} finally {$k.Dispose()}
}
# Snapshot the current class again for this operation (including an older Pi path).
$base.DeleteSubKeyTree($backup+'\\Attempt',$false);
$attempt=$base.OpenSubKey($key);$hadAttempt=($null -ne $attempt);if($attempt){$attempt.Dispose()}
if($hadAttempt){Copy-Key $key ($backup+'\\Attempt')}
try {
# Remove foreign DelegateExecute/DDE handlers: only our exact executable may handle links.
$base.DeleteSubKeyTree($key,$false);
$k=$base.CreateSubKey($key);try{$k.SetValue('','URL:CC Switch (Pi Desktop)');$k.SetValue('URL Protocol','')}finally{$k.Dispose()}
$k=$base.CreateSubKey($key+'\\shell\\open\\command');try{$k.SetValue('',$command)}finally{$k.Dispose()}
# Register a distinct choice so Windows can select Pi even with protected UserChoice.
$prog='Software\\Classes\\PiDesktop.CcSwitch';
$k=$base.CreateSubKey($prog);try{$k.SetValue('','Pi Desktop CC Switch Import');$k.SetValue('URL Protocol','')}finally{$k.Dispose()}
$k=$base.CreateSubKey($prog+'\\shell\\open\\command');try{$k.SetValue('',$command)}finally{$k.Dispose()}
$k=$base.CreateSubKey('Software\\PiDesktop\\Capabilities');try{$k.SetValue('ApplicationName','Pi Desktop');$k.SetValue('ApplicationDescription','Import CC Switch provider links in Pi Desktop')}finally{$k.Dispose()}
$k=$base.CreateSubKey('Software\\PiDesktop\\Capabilities\\URLAssociations');try{$k.SetValue('ccswitch','PiDesktop.CcSwitch')}finally{$k.Dispose()}
$k=$base.CreateSubKey('Software\\RegisteredApplications');try{$k.SetValue('PiDesktop.CcSwitch','Software\\PiDesktop\\Capabilities')}finally{$k.Dispose()}
$k=$base.CreateSubKey($backup);try{$k.SetValue('Owner',$command)}finally{$k.Dispose()}
} catch {
  $base.DeleteSubKeyTree($key,$false);if($hadAttempt){Copy-Key ($backup+'\\Attempt') $key}
  if(!$b){$base.DeleteSubKeyTree($backup,$false)}
  throw 'Protocol registration failed; previous class restored'
} finally {$base.DeleteSubKeyTree($backup+'\\Attempt',$false)}
`));
      else await this.host.run(this.script(`$b=Read-Backup; if(!$b){throw 'No previous association backup'}
if((Read-Command) -ine $b.Owner){throw 'Association changed; refusing to overwrite another application'}
$choice=$base.OpenSubKey('Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\ccswitch\\UserChoice'); try {if($choice -and $choice.GetValue('ProgId') -eq 'PiDesktop.CcSwitch'){throw 'Select another default application in Windows before restoring'}}finally{if($choice){$choice.Dispose()}}
# Keep a rollback copy until all restoration writes have succeeded.
$base.DeleteSubKeyTree($backup+'\\Attempt',$false);Copy-Key $key ($backup+'\\Attempt');
try {
  $base.DeleteSubKeyTree($key,$false);
  if($b.Previous){Copy-Key ($backup+'\\PreviousClass') $key}
} catch {
  $base.DeleteSubKeyTree($key,$false);Copy-Key ($backup+'\\Attempt') $key
  throw 'Protocol restoration failed; current class restored'
} finally {$base.DeleteSubKeyTree($backup+'\\Attempt',$false)}
$base.DeleteSubKeyTree('Software\\Classes\\PiDesktop.CcSwitch',$false);
$k=$base.OpenSubKey('Software\\RegisteredApplications',$true);if($k){try{$k.DeleteValue('PiDesktop.CcSwitch',$false)}finally{$k.Dispose()}}
$base.DeleteSubKeyTree('Software\\PiDesktop\\Capabilities',$false);
$base.DeleteSubKeyTree($backup,$false);
`));
    });
    this.operation = operation;
    await operation;
    return this.state();
  }
  async openDefaults(): Promise<void> { if (this.host.supported) await this.host.openDefaults(); }
}

/** Protocol launches are data-only, even if a URL contains CLI-looking text. */
export function isCcSwitchLaunch(argv: readonly string[]): boolean {
  return argv.includes('--ccswitch-import') || argv.some(value => /^ccswitch:/i.test(value));
}
/** One in-memory handoff, no URLs in logs, disk, broadcasts, or event metadata.
 * Subsequent external clicks cannot overwrite an unconsumed secret draft. */
export class CcSwitchImportInbox {
  private pending: CcSwitchImportRequest | null = null;
  private readonly notify: () => void;
  constructor(notify: () => void) { this.notify = notify; }
  receive(value: unknown): boolean {
    if (!isCcSwitchProviderLink(value)) return false;
    if (this.pending) return true;
    this.pending = { id: randomUUID(), link: value };
    this.notify();
    return true;
  }
  receiveArguments(argv: readonly string[]): boolean {
    // Ignore unrelated CLI arguments; only exact standalone provider links count.
    const link = argv.find(value => /^ccswitch:/i.test(value));
    return link === undefined ? false : this.receive(link);
  }
  notifyPending(): void { if (this.pending) this.notify(); }
  take(): CcSwitchImportRequest | null { return this.pending; }
  acknowledge(id: unknown): void { if (typeof id === 'string' && this.pending?.id === id) this.pending = null; }
}
export { CC_SWITCH_CHANNELS };
