import {execFile} from 'node:child_process';
import {join} from 'node:path';

const dialog=`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'Software Factory | 单次确认'
if ($env:FACTORY_PAGE -eq '1') { $form.Text = 'Software Factory | 页面授权' }
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object Drawing.Size(700,520)
$form.MinimumSize = New-Object Drawing.Size(440,300)
$panel = New-Object Windows.Forms.FlowLayoutPanel
$panel.Dock = 'Bottom'
$panel.Height = 56
$panel.Padding = New-Object Windows.Forms.Padding(8)
$panel.FlowDirection = 'RightToLeft'
$deny = New-Object Windows.Forms.Button
$deny.Text = '不批准'
$deny.DialogResult = 'Cancel'
$deny.Size = New-Object Drawing.Size(98,32)
$allow = New-Object Windows.Forms.Button
$allow.Text = '仅批准本次'
if ($env:FACTORY_PAGE -eq '1') { $allow.Text = '授权此页面' }
$allow.DialogResult = 'Yes'
$allow.Size = New-Object Drawing.Size(130,32)
$panel.Controls.Add($deny)
$panel.Controls.Add($allow)
$details = New-Object Windows.Forms.TextBox
$details.Multiline = $true
$details.ReadOnly = $true
$details.ScrollBars = 'Vertical'
$details.Dock = 'Fill'
$details.Font = New-Object Drawing.Font('Microsoft YaHei UI',10)
$details.Text = $body.Replace([string][char]10, [Environment]::NewLine)
$details.SelectionStart = 0
$form.Controls.Add($details)
$form.Controls.Add($panel)
$form.CancelButton = $deny
$form.ActiveControl = $deny
try {
  # The OS may apply the hidden console startup flag to the first GUI window.
  Add-Type -Namespace Factory -Name ApprovalWindow -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern bool ShowWindow(System.IntPtr window, int command);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern bool IsWindowVisible(System.IntPtr window);'
  $form.Add_Shown({
    [void][Factory.ApprovalWindow]::ShowWindow($form.Handle,5)
    if (-not [Factory.ApprovalWindow]::IsWindowVisible($form.Handle)) {
      $form.DialogResult = 'Cancel'
      $form.Close()
      return
    }
    $form.Activate()
  })
  if ($env:FACTORY_DIALOG_SELFTEST -eq '1') {
    if ($details.Text -cne $body.Replace([string][char]10, [Environment]::NewLine) -or $form.AcceptButton) { throw 'render' }
    [Console]::Write('Verified')
  } else {
    [Console]::Write($form.ShowDialog().ToString())
  }
} finally { $form.Dispose() }
`;

// The child reads plain data from stdin. Never put request text or credentials in the command line.
function ask(message,selftest,signal,page) {
  if(process.platform!=='win32') throw Error('当前系统未配置主创确认方式');
  const executable=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  return new Promise((resolve,reject)=>{
    const child=execFile(executable,['-NoProfile','-NonInteractive','-STA','-EncodedCommand',
      Buffer.from(dialog,'utf16le').toString('base64')],{
      windowsHide:true,signal,env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
        FACTORY_PAGE:page?'1':'0',FACTORY_DIALOG_SELFTEST:selftest?'1':'0'},
    },(error,stdout)=>error ? reject(Error('无法打开本机确认窗口，未授权')) : resolve(stdout.trim()));
    child.stdin.on('error',()=>reject(Error('未能送达确认内容')));
    child.stdin.end(Buffer.from(message).toString('base64'));
  });
}

export async function confirmOnDesktop(message,{signal,page}={}) {
  return await ask(message,false,signal,page)==='Yes';
}

export async function checkDesktopPrompt(message) {
  return await ask(message,true)==='Verified';
}
