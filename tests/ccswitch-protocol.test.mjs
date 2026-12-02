import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CcSwitchImportInbox, CcSwitchProtocolService, isCcSwitchLaunch, runProtocolPowerShell } from '../packages/desktop/src/main/ccSwitchProtocol.ts';
import { isCcSwitchProviderLink } from '../packages/shared/src/ccSwitchProtocol.ts';
const link = name => 'ccswitch://v1/import?' + new URLSearchParams({ resource: 'provider', app: 'codex', name, endpoint: 'https://fixture.invalid', apiKey: 'DUMMY-ONLY', model: 'fixture' });

test('only bounded standalone v1 provider links enter the main-process inbox', () => {
  for (const value of [null, '', 'https://fixture.invalid', link('x').replace('v1/', 'v2/'), link('x').replace('resource=provider', 'resource=mcp'), link('x')+'#x', 'ccswitch://v1/import?resource=provider\n']) assert.equal(isCcSwitchProviderLink(value), false);
  assert.equal(isCcSwitchProviderLink(link('valid')), true);
  let wakes = 0;
  const inbox = new CcSwitchImportInbox(() => wakes++);
  assert.equal(inbox.receiveArguments(['app.exe', '--anything', link('first')]), true);
  assert.equal(wakes, 1);
  inbox.receive(link('second'));
  assert.equal(inbox.take().link, link('first'), 'a second external request cannot overwrite pending credentials');
  assert.equal(inbox.take().link, link('first'), 'unacknowledged cold-start delivery survives renderer reload');
  inbox.acknowledge('wrong-id');
  assert.ok(inbox.take());
  inbox.acknowledge(inbox.take().id);
  assert.equal(inbox.take(), null);
  inbox.receiveArguments(['app.exe', link('next')]);
  inbox.notifyPending();
  assert.equal(wakes, 3);
  assert.match(inbox.take().id, /^[0-9a-f-]{36}$/);
  assert.equal(inbox.receiveArguments(['app.exe', '--url='+link('bad')]), false);
});

test('unsupported dev/portable/non-Windows hosts never change the registry', async () => {
  const service = new CcSwitchProtocolService({ supported: false, executable: 'dev.exe', run: async () => { throw new Error('MUST NOT RUN'); }, isDefault: async () => false, openDefaults: async () => { throw new Error('MUST NOT OPEN'); } });
  assert.deepEqual(await service.state(), { supported: false, registered: false, canRestore: false, isDefault: false });
  await assert.rejects(service.setEnabled(true), /Windows installed/);
  await service.openDefaults();
});

test('default state uses effective Windows handler instead of Electron HKCU-only detection', async () => {
  let effective = false;
  const service = new CcSwitchProtocolService({ supported: true, executable: 'C:\\Pi Desktop\\app.exe', run: async () => JSON.stringify({ registered: true, canRestore: true }), isDefault: async () => effective, openDefaults: async () => {} });
  assert.equal((await service.state()).isDefault, false);
  effective = true;
  assert.equal((await service.state()).isDefault, true);
  const main = readFileSync(new URL('../packages/desktop/src/main/index.ts', import.meta.url), 'utf8');
  assert.match(main, /getApplicationInfoForProtocol\('ccswitch:/);
  assert.match(main, /ccSwitchInbox\.receiveArguments\(process\.argv\)/);
  assert.match(main, /app\.on\('second-instance'/);
  assert.match(main, /app\.on\('open-url'/);
  assert.match(main, /requireImportWindow\(event\); return ccSwitchInbox\.take\(\)/);
  assert.equal(isCcSwitchLaunch(['app.exe', '--ccswitch-import', '--', link('test'), '--pai', '--print']), true);
  assert.match(main, /isCcSwitchLaunch\(process\.argv\) \? \{ windowMode: 'full'/);
});

test('cancelling uninstall for default-app settings preserves the pai App Paths registration', () => {
  const installer = readFileSync(new URL('../packages/desktop/build/installer.nsh', import.meta.url), 'utf8');
  const uninstall = installer.match(/!macro customUnInstall\r?\n([\s\S]*?)!macroend/)[1];
  const prompt = uninstall.indexOf('MessageBox MB_YESNO');
  const openSettings = uninstall.indexOf('ExecShell "open" "ms-settings:defaultapps"');
  const cancel = uninstall.indexOf('Abort "$3"');
  const proceed = uninstall.indexOf('pai_ccswitch_proceed:');
  const forceRestore = uninstall.indexOf('-InstallDirectory "$INSTDIR" -Force');
  const deleteAppPaths = uninstall.indexOf('DeleteRegKey SHCTX "${PAI_APP_PATH_KEY}"');
  assert.ok(prompt >= 0 && prompt < openSettings && openSettings < cancel && cancel < proceed,
    'Yes opens Settings and aborts; only No reaches the continue label');
  assert.ok(proceed < forceRestore && forceRestore < deleteAppPaths,
    'both forced protocol removal and App Paths cleanup must follow the cancellation point');
  assert.doesNotMatch(uninstall.slice(0, cancel), /\b(?:DeleteRegKey|DeleteRegValue|Delete|RMDir)\b/,
    'cancellation must not follow any installer cleanup');
});

test('Windows sandbox exercises complete backup/restore, re-enable, moved executable and foreign-owner guard', { skip: process.platform !== 'win32' }, async t => {
  // Every registry path, including reg.exe copy, is redirected into this random
  // non-Classes sandbox. Never read/write real associations or launch handlers.
  const sandbox = 'Software\\PiDesktopTests\\'+randomUUID();
  const ps = value => `'${value.replace(/'/g, "''")}'`;
  const run = script => runProtocolPowerShell(script
    .replace('$base=[Microsoft.Win32.Registry]::CurrentUser;', `$base=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey(${ps(sandbox)});`)
    .replaceAll("('HKCU\\'+", `('HKCU\\${sandbox}\\'+`));
  const raw = body => run(`$ErrorActionPreference='Stop';$base=[Microsoft.Win32.Registry]::CurrentUser;${body}`);
  t.after(() => runProtocolPowerShell(`$k=[Microsoft.Win32.Registry]::CurrentUser;$k.DeleteSubKeyTree(${ps(sandbox)},$false);`));
  await raw(`$k=$base.CreateSubKey('Software\\Classes\\ccswitch');$k.SetValue('','Foreign description');$k.SetValue('URL Protocol','');$k.SetValue('Binary',[byte[]](1,2,3),[Microsoft.Win32.RegistryValueKind]::Binary);$k.Dispose();$k=$base.CreateSubKey('Software\\Classes\\ccswitch\\shell\\open\\command');$k.SetValue('','"C:\\CC Switch\\app.exe" "%1"');$k.SetValue('DelegateExecute','{fixture}');$k.Dispose();`);
  const make = executable => new CcSwitchProtocolService({ supported: true, executable, run, isDefault: async () => false, openDefaults: async () => {} });
  let service = make("C:\\Pi User's Folder\\Pi Desktop.exe");
  assert.deepEqual(await service.state(), { supported: true, registered: false, canRestore: false, isDefault: false });
  const failingEnable = new CcSwitchProtocolService({ supported: true, executable: "C:\\Pi User's Folder\\Pi Desktop.exe", isDefault: async () => false, openDefaults: async () => {}, run: script => run(script.replace("$k=$base.CreateSubKey($key);try{", "throw 'Injected registration failure';$k=$base.CreateSubKey($key);try{")) });
  await assert.rejects(failingEnable.setEnabled(true));
  assert.equal(await raw(`$k=$base.OpenSubKey('Software\\Classes\\ccswitch\\shell\\open\\command');$k.GetValue('')`), '"C:\\CC Switch\\app.exe" "%1"');
  assert.equal(await raw(`$k=$base.OpenSubKey('Software\\PiDesktop\\CcSwitchProtocolBackup');[bool]$k`), 'False');
  assert.equal((await service.setEnabled(true)).registered, true);
  await service.setEnabled(true);
  const active = JSON.parse(await raw(`$k=$base.OpenSubKey('Software\\Classes\\ccswitch\\shell\\open\\command');@{command=$k.GetValue('');delegate=$k.GetValue('DelegateExecute')}|ConvertTo-Json -Compress`));
  assert.equal(active.command, '"C:\\Pi User\'s Folder\\Pi Desktop.exe" --ccswitch-import -- "%1"');
  assert.equal(active.delegate, null);
  service = make('D:\\Pi Desktop\\Pi Desktop.exe');
  assert.equal((await service.state()).registered, false);
  assert.equal((await service.state()).canRestore, true, 'the backup is independent of install path/userData');
  await service.setEnabled(true);
  await raw(`$k=$base.CreateSubKey('Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\ccswitch\\UserChoice');$k.SetValue('ProgId','PiDesktop.CcSwitch');$k.Dispose();`);
  await assert.rejects(service.setEnabled(false), 'Windows UserChoice cannot be silently rewritten');
  assert.equal((await service.state()).registered, true);
  await raw(`$base.DeleteSubKeyTree('Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\ccswitch\\UserChoice',$false);`);
  await service.setEnabled(false);
  const restored = JSON.parse(await raw(`$k=$base.OpenSubKey('Software\\Classes\\ccswitch');$c=$base.OpenSubKey('Software\\Classes\\ccswitch\\shell\\open\\command');@{description=$k.GetValue('');binary=@($k.GetValue('Binary'));command=$c.GetValue('');delegate=$c.GetValue('DelegateExecute')}|ConvertTo-Json -Compress`));
  assert.deepEqual(restored, { description: 'Foreign description', binary: [1,2,3], command: '"C:\\CC Switch\\app.exe" "%1"', delegate: '{fixture}' });
  // Force a failure after the active class was deleted: rollback must preserve it.
  const failRestore = new CcSwitchProtocolService({ supported: true, executable: 'D:\\Pi Desktop\\Pi Desktop.exe', isDefault: async () => false, openDefaults: async () => {}, run: script => run(script.replace("if($b.Previous){Copy-Key ($backup+'\\PreviousClass') $key}", "throw 'Injected restore failure'")) });
  await service.setEnabled(true);
  await assert.rejects(failRestore.setEnabled(false));
  assert.equal((await service.state()).registered, true);
  await service.setEnabled(false);
  // The uninstall script has the same ownership gate and must restore before deleting the exe.
  await service.setEnabled(true);
  const uninstall = readFileSync(new URL('../packages/desktop/build/restore-ccswitch.ps1', import.meta.url), 'utf8');
  // Resolves the real process exit code so the installer's "still the default handler" signal (10) is observable.
  const runExit = script => new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true }, (error, stdout) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: stdout.trim() })));
  const uninstallRun = (directory, force = false) => runExit(uninstall
    .replace('param([Parameter(Mandatory=$true)][string]$InstallDirectory, [switch]$Force)', `$InstallDirectory=${ps(directory)};${force ? '$Force=$true' : ''}`)
    .replace('$base = [Microsoft.Win32.Registry]::CurrentUser', `$base = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey(${ps(sandbox)})`)
    .replaceAll("('HKCU\\' +", `('HKCU\\${sandbox}\\' +`));
  const userChoice = 'Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\ccswitch\\UserChoice';
  // While the user's Windows default still points at Pi Desktop, the uninstall script changes
  // nothing and reports it (exit 10) so the installer can prompt; only -Force removes the registration,
  // and the protected UserChoice itself is never touched either way.
  await raw(`$k=$base.CreateSubKey(${ps(userChoice)});$k.SetValue('ProgId','PiDesktop.CcSwitch');$k.Dispose();`);
  const guarded = await uninstallRun('D:\\Pi Desktop');
  assert.equal(guarded.code, 10, 'still being the default handler is reported to the installer');
  assert.equal((await service.state()).registered, true, 'nothing was changed before prompting');
  assert.equal(await raw(`$k=$base.OpenSubKey(${ps(userChoice)});$k.GetValue('ProgId')`), 'PiDesktop.CcSwitch');
  const forced = await uninstallRun('D:\\Pi Desktop', true);
  assert.equal(forced.code, 0, '-Force (the user insisted) completes the uninstall');
  assert.equal((await service.state()).registered, false);
  assert.equal(await raw(`$k=$base.OpenSubKey(${ps(userChoice)});$k.GetValue('ProgId')`), 'PiDesktop.CcSwitch', 'UserChoice is never rewritten, even with -Force');
  assert.equal(await raw(`$k=$base.OpenSubKey('Software\\Classes\\PiDesktop.CcSwitch');[bool]$k`), 'False', 'our ProgId is gone so Windows falls back to its own picker');
  await raw(`$base.DeleteSubKeyTree(${ps(userChoice)},$false);`);
  await service.setEnabled(true);
  await uninstallRun('C:\\Unrelated Pi');
  assert.equal((await service.state()).registered, true);
  await uninstallRun('D:\\Pi Desktop');
  assert.equal((await service.state()).registered, false);
  assert.equal(await raw(`$k=$base.OpenSubKey('Software\\Classes\\ccswitch\\shell\\open\\command');$k.GetValue('')`), '"C:\\CC Switch\\app.exe" "%1"');
  await service.setEnabled(true);
  await raw(`$k=$base.CreateSubKey('Software\\Classes\\ccswitch\\shell\\open\\command');$k.SetValue('','"C:\\New Owner\\app.exe" "%1"');$k.Dispose();`);
  assert.equal((await service.state()).canRestore, false);
  await assert.rejects(service.setEnabled(false));
  await assert.rejects(service.setEnabled(true));
  const current = await raw(`$k=$base.OpenSubKey('Software\\Classes\\ccswitch\\shell\\open\\command');$k.GetValue('')`);
  assert.equal(current, '"C:\\New Owner\\app.exe" "%1"');
  // No prior HKCU class: restoring removes our override (HKLM can take over).
  await raw(`$base.DeleteSubKeyTree('Software\\Classes\\ccswitch',$false);$base.DeleteSubKeyTree('Software\\PiDesktop\\CcSwitchProtocolBackup',$false);`);
  await service.setEnabled(true);
  await service.setEnabled(false);
  assert.equal(await raw(`$k=$base.OpenSubKey('Software\\Classes\\ccswitch');[bool]$k`), 'False');
});
