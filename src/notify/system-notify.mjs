// System notifications for app alerts (Settings > Alerts on this computer). Uses what each system ships with:
// macOS osascript, Linux notify-send, Windows PowerShell toasts. Title and text are passed as arguments or environment
// values, never pasted into a script, so alert text cannot change what runs.
import { execFile } from 'node:child_process';

const TIMEOUT = 10_000;
const MAC_SCRIPT = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run'];
// Windows: a toast through PowerShell's registered app ID (no extra module). Title and text come from the environment.
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$texts = $xml.GetElementsByTagName('text')",
  '$texts.Item(0).AppendChild($xml.CreateTextNode($env:AGENTHUB_NOTE_TITLE)) | Out-Null',
  '$texts.Item(1).AppendChild($xml.CreateTextNode($env:AGENTHUB_NOTE_TEXT)) | Out-Null',
  "$id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($xml))',
].join('; ');

const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max);

export function systemNotifyCommand(platform, { title, text }, env = process.env) {
  title = clean(title, 120) || 'AgentHub';
  text = clean(text, 300) || ' ';
  if (platform === 'darwin') return { file: '/usr/bin/osascript', args: [...MAC_SCRIPT, title, text] };
  if (platform === 'linux') return { file: 'notify-send', args: ['--app-name=AgentHub', '--', title, text] };
  if (platform === 'win32') {
    const root = env.SystemRoot || 'C:\\Windows';
    return { file: root + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT],
      env: { ...env, AGENTHUB_NOTE_TITLE: title, AGENTHUB_NOTE_TEXT: text } };
  }
  return null;
}

/** show({ title, text }) -> 'sent' | 'unavailable' | 'failed' */
export function createSystemNotifier({ platform = process.platform, run = execFile, log = () => {} } = {}) {
  return function show(note) {
    const command = systemNotifyCommand(platform, note);
    if (!command) return Promise.resolve('unavailable');
    return new Promise(resolve => {
      run(command.file, command.args, { timeout: TIMEOUT, windowsHide: true, ...(command.env ? { env: command.env } : {}) }, error => {
        if (!error) return resolve('sent');
        if (error.code === 'ENOENT') return resolve('unavailable');
        log('System notification failed: ' + (error.message ?? error).toString().slice(0, 200));
        resolve('failed');
      });
    });
  };
}
