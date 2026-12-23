#Requires -RunAsAdministrator
<#
  vme-precheck-windows.ps1
  Pre-migration check for a Windows VM moving from VMware to HPE VME (HVM).
  Works for any migration method: VME Migration Plan, Veeam, Zerto.

    .\vme-precheck-windows.ps1              check, then ask per fix (y/N)
    .\vme-precheck-windows.ps1 -CheckOnly   check only, change nothing
    .\vme-precheck-windows.ps1 -Yes         check and apply every fix
    .\vme-precheck-windows.ps1 -Fix storage,guesttools   apply selected fixes only
    (keys are shown as [FIX] <key> in -CheckOnly mode)
    Add -Lang id for Indonesian output (default: English).

  Driver source for fixes (searched in order):
    1. -GuestTools <path>  virtio-win-guest-tools.exe (used automatically by vme-precheck.exe)
    2. virtio-win-guest-tools.exe in the same folder as this script
    3. A mounted virtio-win ISO, or -IsoDrive D

  The log is saved to -LogDir (default: script folder). The script never reboots the VM.
#>
param(
    [switch]$CheckOnly,
    [switch]$Yes,
    [string]$Fix,
    [string]$GuestTools,
    [switch]$GuestToolsBundled,
    [string]$IsoDrive,
    [string]$LogDir = $PSScriptRoot,
    [ValidateSet('en', 'id')][string]$Lang = 'en'
)
$ErrorActionPreference = 'Stop'
$Mode = if ($CheckOnly) { 'check' } elseif ($Yes) { 'yes' } elseif ($Fix) { 'fix' } else { 'ask' }
$FixList = @($Fix -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })

# T <indonesian> <english>
function T($id, $en) { if ($Lang -eq 'id') { $id } else { $en } }

$log = Join-Path $LogDir ("vme-precheck-{0}-{1}.log" -f $env:COMPUTERNAME, (Get-Date -Format 'yyyyMMdd-HHmm'))
# Transcripts are not supported in remote (WinRM) sessions; the app keeps its own log.
try { Start-Transcript -Path $log -Append | Out-Null; $script:Transcript = $true } catch { $script:Transcript = $false }

$script:Count = @{ OK = 0; FIXED = 0; WARN = 0; FAIL = 0 }
function Ok($m)    { Write-Host "   [OK]    $m" -ForegroundColor Green;  $script:Count.OK++ }
function Warn($m)  { Write-Host "   [WARN]  $m" -ForegroundColor Yellow; $script:Count.WARN++ }
function Fail($m)  { Write-Host "   [FAIL]  $m" -ForegroundColor Red;    $script:Count.FAIL++ }
function Fixed($m) { Write-Host "   [FIXED] $m" -ForegroundColor Cyan;   $script:Count.FIXED++ }
function Info($m)  { Write-Host "           $m" }
function Head($m)  { Write-Host ""; Write-Host "== $m" }

# Ask <key> <question>. The key is used by -Fix and shown as [FIX].
function Ask($key, $q) {
    switch ($Mode) {
        'yes'   { Write-Host "   -> ${key}: $q [$(T 'otomatis: ya' 'auto: yes')]"; return $true }
        'check' { Write-Host "   [FIX]   ${key}: $q" -ForegroundColor Magenta; return $false }
        'fix'   {
            if ($FixList -contains $key) { Write-Host "   -> ${key}: $q [$(T 'dipilih' 'selected')]"; return $true }
            Write-Host "   [FIX]   ${key}: $q ($(T 'tidak dipilih' 'not selected'))" -ForegroundColor Magenta; return $false
        }
    }
    $a = Read-Host "   -> $q [y/N]"
    return ($a -match '^(y|yes|ya|iya)$')
}

$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
$isServer = $os.ProductType -ne 1
Write-Host "VME pre-migration check | $env:COMPUTERNAME | $(Get-Date -Format 'yyyy-MM-dd HH:mm') | mode: $Mode"

# ---------------------------------------------------------------------------
Head "1. $(T 'Sistem operasi' 'Operating system')"
Info "OS    : $($os.Caption) (build $build)"
if (-not $isServer) {
    $folder = if ($build -ge 22000) { 'w11' } else { 'w10' }
} elseif ($build -ge 26100) { $folder = '2k25' }
elseif ($build -ge 20348) { $folder = '2k22' }
elseif ($build -ge 17763) { $folder = '2k19' }
elseif ($build -ge 14393) { $folder = '2k16' }
elseif ($build -ge 9600)  { $folder = '2k12R2' }
elseif ($build -ge 9200)  { $folder = '2k12' }
else { $folder = $null }
# Current guest tools only ship drivers for Windows 10/11 and Server 2016 and later.
$gtSupportsOs = ($build -gt 10240) -and (-not $isServer -or $build -ge 14393)

if (-not $folder) { Fail (T "Windows build $build tidak didukung driver VirtIO modern." "Windows build $build is not supported by current VirtIO drivers.") }
elseif ($isServer -and $build -lt 20348) {
    Warn (T 'Di luar versi yang diuji guide HPE (minimal Server 2022). Tetap bisa, tapi uji dulu.' 'Outside the versions tested in the HPE guide (Server 2022 and later). It can work, but test first.')
} else { Ok (T 'Versi Windows didukung' 'Windows version supported') }

# ---------------------------------------------------------------------------
Head '2. Pending reboot'
$pending = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') -or
           (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')
if ($pending) { Warn (T 'Ada reboot tertunda. Reboot dulu di VMware sebelum migrasi.' 'A reboot is pending. Reboot on VMware before migrating.') }
else { Ok (T 'Tidak ada reboot tertunda' 'No pending reboot') }

# ---------------------------------------------------------------------------
Head "3. $(T 'Sumber driver VirtIO' 'VirtIO driver source')"
if (-not $GuestTools) {
    $local = Join-Path $PSScriptRoot 'virtio-win-guest-tools.exe'
    if (Test-Path $local) { $GuestTools = $local }
}
if ($GuestTools -and -not (Test-Path $GuestTools)) { $GuestTools = $null }
if ($GuestTools) {
    $gtVer = (Get-Item $GuestTools).VersionInfo.ProductVersion
    Info "Guest tools : $GuestTools ($(T 'versi' 'version') $gtVer)"
    if (-not $gtSupportsOs) {
        Info (T 'Paket ini tidak membawa driver untuk OS ini, jadi tidak dipakai.' 'This package has no drivers for this OS, so it is not used.')
        $GuestTools = $null
    }
}
if (-not $IsoDrive) {
    $IsoDrive = Get-Volume | Where-Object { $_.DriveLetter -and ((Test-Path "$($_.DriveLetter):\vioscsi") -or (Test-Path "$($_.DriveLetter):\amd64")) } |
        Select-Object -First 1 -ExpandProperty DriveLetter
}
$root = if ($IsoDrive) { "$("$IsoDrive".TrimEnd(':', '\')):" } else { $null }
# virtio-win ISOs ship two layouts: per driver (vioscsi\2k19\amd64) and per OS (amd64\2k19, every driver in one folder).
if ($root -and $folder -and -not ((Test-Path "$root\vioscsi\$folder") -or (Test-Path "$root\amd64\$folder"))) {
    Info (T "ISO di $root tidak punya folder driver $folder, jadi tidak dipakai." "The ISO in $root has no $folder driver folder, so it is not used.")
    $root = $null
}
if ($root) { Info "ISO         : $root" }
# From the app: guest tools are bundled and only uploaded when a fix runs.
$gtPlanned = (-not $GuestTools) -and $GuestToolsBundled -and $gtSupportsOs
if ($gtPlanned) { Info (T 'Guest tools : dibawa aplikasi, diupload saat perbaikan dijalankan' 'Guest tools : bundled with the app, uploaded when a fix runs') }
$haveSource = [bool]($GuestTools -or $root -or $gtPlanned)
if (-not $haveSource) {
    Info (T 'Tidak ada sumber driver. Pengecekan tetap jalan, tapi perbaikan driver tidak bisa dilakukan.' 'No driver source. Checks still run, but driver fixes cannot be applied.')
    if (-not $gtSupportsOs -and $folder) {
        Info (T "Untuk OS ini pakai ISO virtio-win versi lama yang masih punya folder $folder (parameter -IsoDrive)." "For this OS use an older virtio-win ISO that still has the $folder folder (-IsoDrive parameter).")
    }
}

$script:GtInstalled = $false
$OnKvm = [bool](Get-CimInstance Win32_PnPEntity -Filter "DeviceID LIKE 'PCI\\VEN_1AF4%'" -ErrorAction SilentlyContinue)

# Runs an installer as a SYSTEM scheduled task, so it keeps going if the WinRM session drops.
# On a VM already on VME the network driver is replaced mid-install, which cuts the remote session.
function Invoke-Detached($exe, $arguments) {
    $work = Join-Path $env:SystemRoot 'Temp\vme-precheck'
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $done = Join-Path $work 'install-exit.txt'
    $cmdFile = Join-Path $work 'install-run.cmd'
    Remove-Item $done -ErrorAction SilentlyContinue
    Set-Content -Path $cmdFile -Encoding ASCII -Value @(
        '@echo off',
        "`"$exe`" $arguments",
        # Redirect first: "echo 0> file" would be read as a handle-0 redirect.
        "> `"$done`" echo %errorlevel%"
    )
    $task = 'vme-precheck-install'
    $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$cmdFile`""
    Register-ScheduledTask -TaskName $task -Action $action -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
    Start-ScheduledTask -TaskName $task
    $deadline = (Get-Date).AddMinutes(20)
    while (-not (Test-Path $done)) {
        if ((Get-Date) -gt $deadline) { throw (T 'Instalasi belum selesai setelah 20 menit' 'The install did not finish within 20 minutes') }
        Start-Sleep -Seconds 3
    }
    Start-Sleep -Seconds 1
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    return [int](([string](Get-Content $done | Select-Object -First 1)).Trim())
}

function Install-GuestTools {
    if ($script:GtInstalled) { return }
    if ($OnKvm) {
        Info (T 'VM ini sudah jalan di VME: driver network ikut diganti, koneksi remote bisa putus sebentar. Instalasi tetap lanjut di VM; cek ulang setelah 2-3 menit.' 'This VM already runs on VME: the network driver is replaced, so the remote connection can drop briefly. The install continues on the VM; check again after 2-3 minutes.')
    }
    $glog = Join-Path $env:SystemRoot 'Temp\vme-precheck\guest-tools-install.log'
    if ($GuestTools) {
        Info (T 'Menjalankan virtio-win-guest-tools.exe (beberapa menit)...' 'Running virtio-win-guest-tools.exe (a few minutes)...')
        $code = Invoke-Detached $GuestTools "/install /quiet /norestart /log `"$glog`""
        if ($code -notin 0, 1641, 3010) { throw "guest tools exit code $code (log: $glog)" }
    } else {
        $code = Invoke-Detached 'msiexec.exe' "/i `"$root\virtio-win-gt-x64.msi`" /qn /norestart"
        if ($code -notin 0, 1641, 3010) { throw "MSI exit code $code" }
        if (Test-Path "$root\virtio-win-guest-tools.exe") {
            $code = Invoke-Detached "$root\virtio-win-guest-tools.exe" "/install /quiet /norestart /log `"$glog`""
            if ($code -notin 0, 1641, 3010) { throw "guest tools exit code $code (log: $glog)" }
        }
    }
    $script:GtInstalled = $true
}

# ---------------------------------------------------------------------------
Head "4. $(T 'Driver storage VirtIO' 'VirtIO storage drivers') (vioscsi, viostor)"
# VirtIO PCI IDs: vioscsi = 1004 (legacy) / 1048 (modern), viostor = 1001 / 1042.
$VirtioIds = @{ vioscsi = 'VEN_1AF4&DEV_(1004|1048)'; viostor = 'VEN_1AF4&DEV_(1001|1042)' }

function Test-InStore($svc) { [bool](Get-ChildItem "$env:SystemRoot\System32\DriverStore\FileRepository" -Directory -Filter "$svc.inf_*" -ErrorAction SilentlyContinue) }

# Whether Windows maps the VirtIO hardware IDs to this driver package; that mapping is what boot uses
# to bind the new disk controller. Returns $null when this Windows has no DriverDatabase (2008 R2 and older).
function Test-DeviceMapped($svc) {
    $db = 'HKLM:\SYSTEM\DriverDatabase'
    if (-not (Test-Path "$db\DeviceIds\PCI")) { return $null }
    foreach ($k in @(Get-ChildItem "$db\DeviceIds\PCI" -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match "^$($VirtioIds[$svc])" })) {
        foreach ($inf in $k.Property) {
            $pkg = (Get-ItemProperty "$db\DriverInfFiles\$inf" -ErrorAction SilentlyContinue).'(default)'
            if (@($pkg) -match "^$svc\.inf_") { return $true }
        }
    }
    return $false
}

function Test-BootStart($svc) {
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$svc"
    if (-not (Test-Path $key)) { return (T 'tidak ada' 'missing') }
    if (-not (Test-Path "$env:SystemRoot\System32\drivers\$svc.sys")) { return (T 'file .sys tidak ada' '.sys file missing') }
    if (-not (Test-InStore $svc)) { return (T 'paket driver tidak ada di driver store' 'driver package not in the driver store') }
    $p = Get-ItemProperty $key
    if ($p.Type -ne 1 -or "$($p.ImagePath)" -notmatch "\\$svc\.sys$") { return (T 'key service tidak lengkap (Type/ImagePath)' 'service key incomplete (Type/ImagePath)') }
    if ($p.Start -ne 0) { return "Start=$($p.Start) ($(T 'harus 0' 'must be 0'))" }
    if (Test-Path "$key\StartOverride") { return (T 'ada StartOverride' 'StartOverride present') }
    if ((Test-DeviceMapped $svc) -eq $false) { return (T 'hardware VirtIO belum dipetakan ke driver ini (DriverDatabase)' 'VirtIO hardware IDs not mapped to this driver (DriverDatabase)') }
    return 'ok'
}

function Get-DriverDir($svc) {
    if ($GuestTools) {
        # The guest tools MSI installs the drivers matching the OS to Program Files\Virtio-Win\<Driver>.
        $dir = Join-Path $env:ProgramFiles ("Virtio-Win\{0}" -f (Get-Culture).TextInfo.ToTitleCase($svc))
        if (-not (Test-Path "$dir\$svc.sys")) { Install-GuestTools }
        if (-not (Test-Path "$dir\$svc.sys")) { throw (T "$svc.sys tidak ada di $dir setelah instalasi guest tools" "$svc.sys not found in $dir after installing guest tools") }
        return $dir
    }
    if (Test-Path "$root\$svc\$folder\amd64\$svc.inf") { return "$root\$svc\$folder\amd64" }
    return "$root\amd64\$folder"
}

function Register-StorageDriver($svc) {
    $dir = Get-DriverDir $svc
    if ($build -ge 14393) { $pn = pnputil /add-driver "$dir\$svc.inf" /install 2>&1 }
    else { $pn = pnputil -i -a "$dir\$svc.inf" 2>&1 }
    $pnCode = $LASTEXITCODE
    # pnputil is not a cmdlet, so a failure does not throw; the driver store is the proof that it worked.
    if (-not (Test-InStore $svc)) {
        throw ((T 'pnputil gagal memasukkan {0} ke driver store (kode {1}): {2}' 'pnputil did not add {0} to the driver store (code {1}): {2}') -f $svc, $pnCode, (($pn | Out-String).Trim()))
    }

    # While no VirtIO device exists, the driver only lands in the driver store and is not loaded at boot.
    # Register the boot-start service manually so it loads on the first boot on VME.
    $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$svc"
    $sys = "$env:SystemRoot\System32\drivers\$svc.sys"
    if (-not (Test-Path $sys)) { Copy-Item "$dir\$svc.sys" $sys }
    else {
        # An older .sys left by a previous install is replaced; a loaded driver is locked and left as is.
        $have = (Get-Item $sys).VersionInfo.FileVersionRaw; $new = (Get-Item "$dir\$svc.sys").VersionInfo.FileVersionRaw
        if ($have -and $new -and $have -lt $new) {
            try { Copy-Item "$dir\$svc.sys" $sys -Force; Info ("$svc.sys {0} -> {1}" -f $have, $new) }
            catch { Info ((T '{0}.sys sedang dipakai, versi lama tetap ({1})' '{0}.sys is in use, kept version {1}') -f $svc, $have) }
        }
    }
    if (-not (Test-Path $key)) {
        New-Item $key | Out-Null
        New-Item "$key\Parameters\PnpInterface" -Force | Out-Null
        New-ItemProperty "$key\Parameters\PnpInterface" -Name '5' -Value 1 -PropertyType DWord | Out-Null
    }
    # A key left by a half-finished install may lack these, so they are checked even when the key exists.
    $p = Get-ItemProperty $key
    # ErrorControl 3 would send a failed load to Last Known Good instead of a readable stop code.
    if ($p.ErrorControl -ne 1) { Set-ItemProperty $key -Name ErrorControl -Value 1 -Type DWord }
    if ($p.Type -ne 1) { Set-ItemProperty $key -Name Type -Value 1 -Type DWord }
    if ("$($p.ImagePath)" -notmatch "\\$svc\.sys$") { Set-ItemProperty $key -Name ImagePath -Value "System32\drivers\$svc.sys" -Type ExpandString }
    if (-not $p.Group) { Set-ItemProperty $key -Name Group -Value 'SCSI miniport' -Type String }
    Set-ItemProperty $key -Name Start -Value 0 -Type DWord
    if (Test-Path "$key\StartOverride") { Remove-Item "$key\StartOverride" -Recurse -Force }
}

$storBad = @()
foreach ($svc in 'vioscsi', 'viostor') {
    $st = Test-BootStart $svc
    Info "$svc : $st"
    if ($st -ne 'ok') { $storBad += $svc }
}
if (-not $storBad) {
    Ok (T 'Driver storage VirtIO terdaftar sebagai boot-start' 'VirtIO storage drivers are registered as boot-start')
} elseif (-not $haveSource) {
    Fail (T 'Driver storage VirtIO belum siap dan tidak ada sumber driver. VM akan BSOD INACCESSIBLE_BOOT_DEVICE di VME.' 'VirtIO storage drivers are not ready and there is no driver source. The VM will BSOD with INACCESSIBLE_BOOT_DEVICE on VME.')
} elseif (Ask 'storage' (T "Driver storage VirtIO belum siap ($($storBad -join ', ')). Install dan daftarkan sebagai boot-start?" "VirtIO storage drivers are not ready ($($storBad -join ', ')). Install and register them as boot-start?")) {
    try {
        foreach ($svc in $storBad) { Register-StorageDriver $svc }
        $still = $storBad | Where-Object { (Test-BootStart $_) -ne 'ok' }
        if ($still) { Fail "$(T 'Masih belum siap' 'Still not ready'): $($still -join ', ')" }
        else { Fixed (T 'vioscsi dan viostor terdaftar sebagai boot-start' 'vioscsi and viostor registered as boot-start') }
    } catch { Fail "$(T 'Gagal memasang driver storage' 'Failed to install storage drivers'): $($_.Exception.Message)" }
} else {
    Fail (T 'Driver storage VirtIO belum siap. VM akan BSOD INACCESSIBLE_BOOT_DEVICE di VME.' 'VirtIO storage drivers are not ready. The VM will BSOD with INACCESSIBLE_BOOT_DEVICE on VME.')
}

# Read-only. On VME, shows which controller boots the VM and where its driver came from,
# so a bootloop after an injected restore can be traced to a mismatch or a duplicate package.
if ($OnKvm) {
    Info ''
    Info (T 'Diagnosa di VME (hanya membaca):' 'Diagnosis on VME (read only):')
    $ctl = @(Get-CimInstance Win32_PnPEntity -Filter "DeviceID LIKE 'PCI\\VEN_1AF4%'" -ErrorAction SilentlyContinue |
        Where-Object { $_.DeviceID -match 'DEV_(1004|1048|1001|1042)' })
    if (-not $ctl) { Info (T 'Controller disk VirtIO tidak terlihat; disk mungkin masih SATA/IDE.' 'No VirtIO disk controller seen; the disks may still be on SATA/IDE.') }
    foreach ($c in $ctl) {
        $want = if ($c.DeviceID -match 'DEV_(1004|1048)') { 'vioscsi' } else { 'viostor' }
        Info ((T 'Controller: {0} (butuh {1}), driver aktif: {2}' 'Controller: {0} (needs {1}), driver in use: {2}') -f $c.Name, $want, $(if ($c.Service) { $c.Service } else { '-' }))
        if ($c.ConfigManagerErrorCode -ne 0) { Warn ((T 'Controller {0} melaporkan error Device Manager {1}' 'Controller {0} reports Device Manager error {1}') -f $c.Name, $c.ConfigManagerErrorCode) }
    }
    foreach ($svc in 'vioscsi', 'viostor') {
        $pkgs = @(Get-ChildItem "$env:SystemRoot\System32\DriverStore\FileRepository" -Directory -Filter "$svc.inf_*" -ErrorAction SilentlyContinue)
        $vers = $pkgs | ForEach-Object { $f = Join-Path $_.FullName "$svc.sys"; if (Test-Path $f) { (Get-Item $f).VersionInfo.FileVersion } else { '?' } }
        Info ("{0}: {1} {2} {3}" -f $svc, $pkgs.Count, (T 'paket di driver store' 'package(s) in the driver store'), $(if ($vers) { "($($vers -join ', '))" }))
        if ($pkgs.Count -gt 1) { Info ((T '{0} punya lebih dari satu versi; Windows memakai yang paling cocok, versi lain hanya tersimpan.' '{0} has more than one version; Windows uses the best match and keeps the others.') -f $svc) }
    }
    # Drivers added to an offline image (for example a backup restore that injects VirtIO) are logged here.
    $off = "$env:SystemRoot\INF\setupapi.offline.log"
    $hits = @(if (Test-Path $off) { Select-String -Path $off -Pattern 'vioscsi|viostor' -ErrorAction SilentlyContinue })
    if ($hits) { Info ((T 'setupapi.offline.log: {0} baris menyebut vioscsi/viostor, driver pernah ditambahkan secara offline' 'setupapi.offline.log: {0} lines mention vioscsi/viostor, so a driver was added offline') -f $hits.Count) }
    else { Info (T 'setupapi.offline.log: tidak ada driver VirtIO yang ditambahkan secara offline' 'setupapi.offline.log: no VirtIO driver was added offline') }
}

# ---------------------------------------------------------------------------
Head "5. $(T 'Driver network dan guest agent' 'Network driver and guest agent') (netkvm, qemu-ga)"
# The driver store folder is enough; DISM (Get-WindowsDriver) can throw over WinRM, e.g. while another install holds it.
function Test-NetKvm {
    if (Test-Path "$env:SystemRoot\System32\DriverStore\FileRepository\netkvm.inf_*") { return $true }
    try { [bool](Get-WindowsDriver -Online -ErrorAction Stop | Where-Object { $_.OriginalFileName -match '\\netkvm\.inf$' }) } catch { $false }
}
function Test-QemuGa { [bool](Get-Service -Name 'QEMU-GA' -ErrorAction SilentlyContinue) }
$haveNet = Test-NetKvm; $haveGa = Test-QemuGa
$txtYes = T 'ada' 'present'; $txtNo = T 'tidak ada' 'missing'
Info "netkvm (network) : $(if ($haveNet) { $txtYes } else { $txtNo })"
Info "QEMU guest agent : $(if ($haveGa) { $txtYes } else { $txtNo })"
if ($haveNet -and $haveGa) {
    Ok (T 'Driver network dan guest agent sudah terpasang' 'Network driver and guest agent are installed')
} elseif (-not $haveSource) {
    Warn (T 'Belum lengkap dan tidak ada sumber driver. Tanpa netkvm VM tidak punya network di VME.' 'Incomplete and no driver source. Without netkvm the VM has no network on VME.')
} elseif ($script:GtInstalled -or (Ask 'guesttools' (T 'Pasang paket virtio-win guest tools (driver network, balloon, guest agent)?' 'Install the virtio-win guest tools package (network, balloon, guest agent)?'))) {
    try {
        Install-GuestTools
        if ((Test-NetKvm) -and (Test-QemuGa)) { Fixed (T 'Driver network dan guest agent terpasang' 'Network driver and guest agent installed') }
        else { Warn (T 'Instalasi selesai, tapi netkvm atau QEMU-GA belum terdeteksi. Cek di Programs and Features.' 'Install finished, but netkvm or QEMU-GA was not detected. Check Programs and Features.') }
    } catch { Warn "$(T 'Instalasi gagal' 'Install failed'): $($_.Exception.Message)" }
} else {
    Warn (T 'Driver network/guest agent belum lengkap. Tanpa netkvm VM tidak punya network di VME.' 'Network driver/guest agent incomplete. Without netkvm the VM has no network on VME.')
}

# The VME (Morpheus) agent MSI failed with 1603 on Server 2012 R2 with .NET 4.5.1 in the lab (2026-12-01).
function Get-NetFxName($r) {
    foreach ($v in @(@(528040, '4.8'), @(461808, '4.7.2'), @(461308, '4.7.1'), @(460798, '4.7'), @(394802, '4.6.2'), @(394254, '4.6.1'),
                     @(393295, '4.6'), @(379893, '4.5.2'), @(378675, '4.5.1'), @(378389, '4.5'))) { if ($r -ge $v[0]) { return $v[1] } }
    '4.0'
}
$netFx = 0
try { $netFx = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction Stop).Release } catch { }
if ($netFx -ge 393295) {
    Ok ".NET Framework $(Get-NetFxName $netFx) ($(T 'untuk agent VME' 'for the VME agent'))"
} else {
    $netTxt = T 'Tidak ada .NET Framework 4' 'No .NET Framework 4'
    if ($netFx) { $netTxt = ".NET Framework $(Get-NetFxName $netFx)" }
    Warn "$netTxt. $(T 'Instalasi agent VME gagal dengan error 1603 di .NET 4.5 saat dites. Pasang .NET Framework 4.8 sebelum memasang agent (di 2012 R2, KB2919355 dulu).' 'The VME agent install failed with error 1603 on .NET 4.5 in testing. Install .NET Framework 4.8 before installing the agent (on 2012 R2, KB2919355 first).')"
}

# ---------------------------------------------------------------------------
Head '6. BitLocker'
$bl = Get-CimInstance -Namespace 'root\cimv2\Security\MicrosoftVolumeEncryption' -ClassName Win32_EncryptableVolume -ErrorAction SilentlyContinue |
    Where-Object { $_.ProtectionStatus -eq 1 }
if ($bl) {
    $drv = ($bl.DriveLetter) -join ', '
    Warn (T "BitLocker aktif di: $drv. Hardware berubah di VME, Windows akan minta recovery key." "BitLocker is on for: $drv. Hardware changes on VME, so Windows will ask for the recovery key.")
    Info "$(T 'Simpan recovery key, atau suspend dulu' 'Save the recovery key, or suspend first'): Suspend-BitLocker -MountPoint C: -RebootCount 2"
} else { Ok (T 'BitLocker tidak aktif' 'BitLocker is off') }

# ---------------------------------------------------------------------------
Head "7. Network ($(T 'catat untuk setelah migrasi' 'note for after migration'))"
Get-NetIPConfiguration | Where-Object { $_.IPv4Address } | ForEach-Object {
    $dns = ($_.DNSServer | Where-Object AddressFamily -eq 2 | ForEach-Object { $_.ServerAddresses }) -join ','
    Info ("{0} | IP {1}/{2} | GW {3} | DNS {4}" -f $_.InterfaceAlias, $_.IPv4Address.IPAddress,
        $_.IPv4Address.PrefixLength, ($_.IPv4DefaultGateway.NextHop -join ','), $dns)
}
$static = Get-NetIPInterface -AddressFamily IPv4 -Dhcp Disabled -ErrorAction SilentlyContinue |
    Where-Object { $_.InterfaceAlias -notmatch 'Loopback' }
if ($static) { Info (T 'IP statis terdeteksi. Di VME NIC-nya adapter baru, jadi IP harus diisi ulang lewat console.' 'Static IP detected. On VME the NIC is a new adapter, so the IP must be set again from the console.') }

# ---------------------------------------------------------------------------
Head "8. $(T 'CD-ROM dan disk' 'CD-ROM and disks')"
$media = Get-CimInstance Win32_CDROMDrive | Where-Object MediaLoaded
if ($media) {
    $md = ($media.Drive) -join ', '
    Warn (T "Ada media di CD-ROM ($md). Lepas ISO di vCenter sebelum migrasi." "Media in CD-ROM ($md). Detach the ISO in vCenter before migrating.")
} else { Ok (T 'Tidak ada ISO ter-attach' 'No ISO attached') }
$disks = Get-Disk | Where-Object BusType -ne 'File Backed Virtual'
$total = [math]::Round((($disks | Measure-Object Size -Sum).Sum) / 1GB)
foreach ($d in $disks) { Info ("Disk {0}: {1} GB ({2})" -f $d.Number, [math]::Round($d.Size / 1GB), $d.PartitionStyle) }
Info (T "Total ${total} GB (siapkan ruang ini di datastore tujuan, disk dibuat thick)" "Total ${total} GB (reserve this on the target datastore; disks are created thick)")

# ---------------------------------------------------------------------------
Head (T 'Ringkasan' 'Summary')
$c = $script:Count
Write-Host ("   OK: {0}   FIXED: {1}   WARN: {2}   FAIL: {3}" -f $c.OK, $c.FIXED, $c.WARN, $c.FAIL)
if ($c.FAIL -gt 0) {
    Write-Host "   $(T 'BELUM SIAP migrasi. Bereskan item [FAIL] di atas.' 'NOT READY for migration. Resolve the [FAIL] items above.')" -ForegroundColor Red
} else {
    Write-Host "   $(T 'SIAP migrasi. Item [WARN] tidak menghalangi, tapi tetap ditinjau.' 'READY for migration. [WARN] items do not block, but review them.')" -ForegroundColor Green
    if ($c.FIXED -gt 0) { Write-Host "   $(T 'Ada perubahan: reboot sekali di VMware, lalu jalankan ulang untuk memastikan driver tetap boot-start.' 'Changes were made: reboot once on VMware, then run again to confirm the drivers stay boot-start.')" }
}
if ($script:Transcript) { Write-Host "   Log: $log"; Stop-Transcript | Out-Null }
if ($c.FAIL -gt 0) { exit 1 }
