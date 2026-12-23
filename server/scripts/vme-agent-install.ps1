# Nodelift: installs the HPE VME (Morpheus) Windows agent, the same way the script from VME Manager does.
# The worker fills in the Manager URL, the server's apiKey and the MSI name below, and removes this file after the run.
# Ends with RESULT=ok or RESULT=fail:<reason>. PowerShell 2.0 safe.
$Manager = '__MANAGER__'
$ApiKey = '__APIKEY__'
$Msi = '__MSI__'
# SHA-1 thumbprint of the Manager certificate as the worker saw it; empty when the worker could not read it.
$Sha1 = '__SHA1__'
$Svc = 'Morpheus Windows Agent'
function Finish($ok, $msg) {
  Remove-Item (Join-Path $env:ProgramData 'nodelift-agent\MorpheusAgentSetup.msi') -Force -ErrorAction SilentlyContinue
  if ($ok) { 'RESULT=ok' } else { "RESULT=fail:$msg" }
  exit 0
}

# The Manager's certificate is usually self-signed: accept exactly the one the worker saw, or any when it saw none.
if ($Sha1) {
  [Net.ServicePointManager]::ServerCertificateValidationCallback = { param($s, $c, $ch, $e) $c.GetCertHashString() -eq $Sha1 }
  'The download checks the Manager certificate (SHA-1 ' + $Sha1 + ')'
} else {
  [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }
  'The worker could not read the Manager certificate: the download does not check it'
}
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]3072 }
catch { Finish $false 'TLS 1.2 is not available in .NET on this VM. Install .NET 4.5 or later (on 2008 R2 with .NET 3.5.1: KB3154518).' }

$dir = Join-Path $env:ProgramData 'nodelift-agent'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$file = Join-Path $dir 'MorpheusAgentSetup.msi'
$got = $false
for ($i = 1; $i -le 3 -and -not $got; $i++) {
  try { (New-Object Net.WebClient).DownloadFile("$Manager/msi/morpheus-agent/$Msi", $file); $got = $true; "Downloaded $Msi from the Manager" }
  catch { "Download attempt $i failed: $($_.Exception.Message)"; Start-Sleep -Seconds 10 }
}
if (-not $got) { Finish $false "Could not download $Msi from $Manager. Check that this VM reaches the Manager on port 443, and that it is not shown another certificate than the worker sees." }

if (Get-Service $Svc -ErrorAction SilentlyContinue) {
  'An agent is already installed: removing it first'
  Stop-Service $Svc -Force -ErrorAction SilentlyContinue
  $keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  # Only the uninstall entries in the registry: Win32_Product would make Windows re-check every MSI product on the VM.
  $old = Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Morpheus*Agent*' -and $_.PSChildName -like '{*}' } | Select-Object -First 1
  if (-not $old) { Finish $false "An old agent is installed but its uninstall entry was not found. Uninstall '$Svc' in Programs and Features, then run the install again." }
  "Removing $($old.DisplayName) $($old.DisplayVersion)"
  $un = Start-Process msiexec.exe -Wait -PassThru -ArgumentList @('/x', $old.PSChildName, '/qn', '/norestart')
  "msiexec uninstall exit code: $($un.ExitCode)"
  for ($i = 0; $i -lt 10 -and (Get-Service $Svc -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 3 }
  if (Get-Service $Svc -ErrorAction SilentlyContinue) { Finish $false "The old agent could not be removed. Uninstall '$Svc' in Programs and Features, then run the install again." }
}

$log = Join-Path $dir 'install.log'
$msiArgs = @('/i', "`"$file`"", '/qn', '/norestart', '/l*v', "`"$log`"", "apiKey=`"$ApiKey`"", "host=`"$Manager/`"",
  'username=".\LocalSystem"', 'vmMode="true"', 'verifySsl="false"', 'logLevel="3"')
$proc = Start-Process msiexec.exe -Wait -PassThru -ArgumentList $msiArgs
"msiexec exit code: $($proc.ExitCode)"
Remove-Item $file -Force -ErrorAction SilentlyContinue
if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) { Finish $false "msiexec failed with exit code $($proc.ExitCode). Log on the VM: $log" }

for ($i = 0; $i -lt 12; $i++) {
  $s = Get-Service $Svc -ErrorAction SilentlyContinue
  if ($s -and $s.Status -ne 'Running') { Start-Service $Svc -ErrorAction SilentlyContinue; $s = Get-Service $Svc }
  if ($s -and $s.Status -eq 'Running') { Finish $true '' }
  Start-Sleep -Seconds 5
}
Finish $false "The agent was installed but its service does not run. Log on the VM: $log"
