param(
  [ValidateSet('Start','Status','Stop')][string]$Action = 'Status',
  [Parameter(Mandatory)][ValidateRange(1024,65535)][int]$Port,
  [Parameter(Mandatory)][string]$Database,
  [string]$CandidateWorkspace,
  [string]$CandidateProfile,
  [string]$Codex,
  [string]$Node = (Get-Command node -ErrorAction Stop).Source
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$databasePath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Database)
$logs = Join-Path $root '.local/services'
$log = Join-Path $logs "$Port.log"
$record = Join-Path $logs "$Port.json"
$uri = "http://127.0.0.1:$Port"
$listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($Action -eq 'Status') {
  try { Invoke-RestMethod "$uri/api/health" -TimeoutSec 3 }
  catch {
    [pscustomobject]@{ status = if ($listener) { 'listener-unverified' } else { 'offline' }; port = $Port; log = $log }
  }
  return
}
if ($Action -eq 'Stop') {
  if (!$listener) { return }
  $saved = Get-Content -LiteralPath $record -Raw | ConvertFrom-Json
  $health = Invoke-RestMethod "$uri/api/health" -TimeoutSec 3
  if ($health.pid -ne $listener.OwningProcess -or $health.instance -ne $saved.instance) { throw 'Refusing to stop a different service' }
  Stop-Process -Id $health.pid
  return
}
if ($listener) { throw "Port $Port already has a listener" }
$nodePath = (Resolve-Path -LiteralPath $Node).Path
if (!$Codex) { $Codex = (Get-Command codex -ErrorAction SilentlyContinue).Source }
$codexPath = if ($Codex) { (Resolve-Path -LiteralPath $Codex).Path } else { '' }
$instance = [guid]::NewGuid().ToString()
$workspace = if ($CandidateWorkspace) { (Resolve-Path -LiteralPath $CandidateWorkspace).Path } else { '' }
$profilePath = if ($CandidateProfile) { (Resolve-Path -LiteralPath $CandidateProfile).Path } else { '' }
$entry = Join-Path $root 'src/server.mjs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null
function Quote([string]$value) { "'" + $value.Replace("'","''") + "'" }
$command = @"
Set-Location -LiteralPath $(Quote $root)
`$env:FACTORY_PORT = '$Port'
`$env:FACTORY_DB = $(Quote $databasePath)
`$env:FACTORY_INSTANCE = '$instance'
`$env:FACTORY_CODEX_EXECUTABLE = $(Quote $codexPath)
`$env:FACTORY_CANDIDATE_WORKSPACE = $(Quote $workspace)
`$env:FACTORY_CANDIDATE_PROFILE = $(Quote $profilePath)
& $(Quote $nodePath) $(Quote $entry) *>> $(Quote $log)
"@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
$windowsPowerShell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "`"$windowsPowerShell`" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encoded"
  CurrentDirectory = $root
}
if ($created.ReturnValue -ne 0) { throw "Could not start detached process: $($created.ReturnValue)" }
@{ instance = $instance; launcherPid = $created.ProcessId } | ConvertTo-Json | Set-Content -LiteralPath $record -Encoding utf8
foreach ($attempt in 1..30) {
  try {
    $health = Invoke-RestMethod "$uri/api/health" -TimeoutSec 1
    if ($health.instance -eq $instance) { $health; return }
  } catch {}
  Start-Sleep -Milliseconds 200
}
throw "Service did not become healthy. Inspect $log"
