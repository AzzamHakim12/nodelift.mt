# Nodelift: checks before installing the VME agent. Prints KEY=VALUE lines. PowerShell 2.0 safe.
# The worker fills in the Manager's Appliance URL host and port on the next two lines.
$m = '__HOST__'
$p = __PORT__
"PS=" + $PSVersionTable.PSVersion.Major
$net = 0
try { $net = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction Stop).Release } catch {}
"NET4=" + $net
$tls = 'no'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]3072; $tls = 'yes' } catch {}
"TLS12=" + $tls
$dns = 'no'
try { [Net.Dns]::GetHostAddresses($m) | Out-Null; $dns = 'yes' } catch {}
"DNS=" + $dns
$tcp = 'no'
try {
  $c = New-Object Net.Sockets.TcpClient
  $a = $c.BeginConnect($m, $p, $null, $null)
  # EndConnect throws when the connection was refused, so only a real connection sets yes.
  if ($a.AsyncWaitHandle.WaitOne(5000, $false)) { $c.EndConnect($a); $tcp = 'yes' }
  $c.Close()
} catch {}
"TCP=" + $tcp
$s = Get-Service 'Morpheus Windows Agent' -ErrorAction SilentlyContinue
if ($s) { "AGENT=" + $s.Status } else { "AGENT=none" }
$q = Get-Service 'QEMU-GA' -ErrorAction SilentlyContinue
if ($q) { "QGA=" + $q.Status } else { "QGA=none" }
