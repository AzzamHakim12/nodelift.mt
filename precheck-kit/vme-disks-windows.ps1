#Requires -RunAsAdministrator
<#
  vme-disks-windows.ps1
  Multi-disk check for a Windows VM moving from VMware to HPE VME (HVM).

  Before migration (on the source VM): records disks and drive letters and sets the SAN policy so data disks come up online.
  After migration (on the VM in VME): brings offline disks online and puts drive letters back where they were.

    .\vme-disks-windows.ps1 -Phase before              check, then ask per fix (y/N)
    .\vme-disks-windows.ps1 -Phase after -CheckOnly    check only, change nothing
    .\vme-disks-windows.ps1 -Phase before -Yes         check and apply every fix
    .\vme-disks-windows.ps1 -Phase after -Fix online,letters
    (before keys: sanpolicy, online, layout; after keys: online, spaces, letters, sanpolicy)
    Add -Lang id for Indonesian output (default: English).

  The record is kept on the VM at %ProgramData%\vme-precheck\disk-layout.json, so it travels with the system disk.
  Windows Server 2012 or later. The script never reboots the VM.
#>
param(
    [ValidateSet('before', 'after')][string]$Phase,
    [switch]$CheckOnly,
    [switch]$Yes,
    [string]$Fix,
    [ValidateSet('en', 'id')][string]$Lang = 'en'
)
$ErrorActionPreference = 'Stop'
function T($id, $en) { if ($Lang -eq 'id') { $id } else { $en } }
if (-not $Phase) { Write-Host (T 'Pilih -Phase before atau -Phase after.' 'Choose -Phase before or -Phase after.'); exit 2 }
$Mode = if ($CheckOnly) { 'check' } elseif ($Yes) { 'yes' } elseif ($Fix) { 'fix' } else { 'ask' }
$FixList = @($Fix -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })

$script:Count = @{ OK = 0; FIXED = 0; WARN = 0; FAIL = 0 }
function Ok($m)    { Write-Host "   [OK]    $m"; $script:Count.OK++ }
function Warn($m)  { Write-Host "   [WARN]  $m"; $script:Count.WARN++ }
function Fail($m)  { Write-Host "   [FAIL]  $m"; $script:Count.FAIL++ }
function Fixed($m) { Write-Host "   [FIXED] $m"; $script:Count.FIXED++ }
function Info($m)  { Write-Host "           $m" }
function Head($m)  { Write-Host ""; Write-Host "== $m" }

function Ask($key, $q) {
    switch ($Mode) {
        'yes'   { Write-Host "   -> ${key}: $q [$(T 'otomatis: ya' 'auto: yes')]"; return $true }
        'check' { Write-Host "   [FIX]   ${key}: $q"; return $false }
        'fix'   {
            if ($FixList -contains $key) { Write-Host "   -> ${key}: $q [$(T 'dipilih' 'selected')]"; return $true }
            Write-Host "   [FIX]   ${key}: $q ($(T 'tidak dipilih' 'not selected'))"; return $false
        }
    }
    $a = Read-Host "   -> $q [y/N]"
    return ($a -match '^(y|yes|ya|iya)$')
}

$StateDir = Join-Path $env:ProgramData 'vme-precheck'
$LayoutPath = Join-Path $StateDir 'disk-layout.json'

# GPT disks are matched by their GUID, MBR disks by their signature; both survive a controller change.
function DiskId($d) {
    if ($d.PartitionStyle -eq 'GPT' -and $d.Guid) { return "GPT:$($d.Guid)" }
    return ('MBR:{0:X8}' -f [uint32]$d.Signature)
}
function GetDisks { @(Get-Disk | Where-Object { $_.BusType -ne 'File Backed Virtual' -and $_.BusType -ne 'USB' } | Sort-Object Number) }
function Gb($bytes) { [math]::Round($bytes / 1GB, 1) }

# Volumes that have a drive letter, with the disk identity needed to find them again.
function GetLettered {
    $ids = @{}
    foreach ($d in GetDisks) { $ids[[int]$d.Number] = DiskId $d }
    $list = @()
    foreach ($p in @(Get-Partition | Where-Object { $_.DriveLetter -and $_.DriveLetter -ne [char]0 })) {
        if (-not $ids.ContainsKey([int]$p.DiskNumber)) { continue }
        $v = $p | Get-Volume -ErrorAction SilentlyContinue
        $list += [pscustomobject]@{
            Letter = [string]$p.DriveLetter; Label = [string]$v.FileSystemLabel; FileSystem = [string]$v.FileSystem
            SizeGB = Gb $p.Size; DiskNumber = [int]$p.DiskNumber; PartitionNumber = [int]$p.PartitionNumber
            Offset = [uint64]$p.Offset; DiskId = $ids[[int]$p.DiskNumber]
        }
    }
    return $list
}

function ShowVolumes($vols) {
    foreach ($v in $vols | Sort-Object Letter) {
        Info ("{0}:  {1,-14} {2,-6} {3,7} GB   disk {4}" -f $v.Letter, $(if ($v.Label) { $v.Label } else { '-' }), $v.FileSystem, $v.SizeGB, $v.DiskNumber)
    }
}

function SanPolicy { try { [string](Get-StorageSetting).NewDiskPolicy } catch { '' } }

function CheckSanPolicy($failText) {
    $pol = SanPolicy
    if (-not $pol) { Warn (T 'SAN policy tidak bisa dibaca (Get-StorageSetting).' 'Could not read the SAN policy (Get-StorageSetting).'); return }
    if ($pol -eq 'OnlineAll') { Ok (T 'SAN policy OnlineAll: disk data langsung online di controller baru' 'SAN policy OnlineAll: data disks come up online on a new controller'); return }
    Info "SAN policy: $pol"
    # On a cluster node OnlineAll lets this node grab shared disks that another node owns.
    if (Get-Service ClusSvc -ErrorAction SilentlyContinue) {
        Warn ((T 'SAN policy {0} dibiarkan: ini node Failover Cluster, OnlineAll bisa membuat disk shared dipakai dua node.' 'SAN policy {0} left as is: this is a Failover Cluster node, and OnlineAll could bring shared disks online on two nodes.') -f $pol)
        return
    }
    if (Ask 'sanpolicy' (T 'Ubah SAN policy ke OnlineAll?' 'Set the SAN policy to OnlineAll?')) {
        Set-StorageSetting -NewDiskPolicy OnlineAll
        if ((SanPolicy) -eq 'OnlineAll') { Fixed (T 'SAN policy sekarang OnlineAll' 'SAN policy is now OnlineAll') }
        else { Fail (T 'SAN policy belum berubah' 'The SAN policy did not change') }
    } else { & $failText $pol }
}

function CheckOffline($failVerb) {
    $all = @(GetDisks | Where-Object { $_.IsOffline -or $_.IsReadOnly })
    # Cluster disks are owned by Failover Clustering; bringing one online here can corrupt it.
    foreach ($d in @($all | Where-Object { $_.IsClustered })) {
        Warn ((T 'Disk {0} adalah disk cluster dan diatur oleh Failover Cluster; tidak diubah.' 'Disk {0} is a cluster disk managed by Failover Clustering; left unchanged.') -f $d.Number)
    }
    $bad = @($all | Where-Object { -not $_.IsClustered })
    if (-not $bad.Count) { if (-not $all.Count) { Ok (T 'Semua disk online dan bisa ditulis' 'Every disk is online and writable') }; return }
    foreach ($d in $bad) {
        $st = @(); if ($d.IsOffline) { $st += 'offline' }; if ($d.IsReadOnly) { $st += 'read-only' }
        Info ("Disk {0}: {1} GB, {2}" -f $d.Number, (Gb $d.Size), ($st -join ', '))
    }
    if (Ask 'online' (T 'Online-kan disk di atas dan hapus status read-only?' 'Bring the disks above online and clear read-only?')) {
        foreach ($d in $bad) {
            if ($d.IsOffline) { Set-Disk -Number $d.Number -IsOffline $false }
            if ($d.IsReadOnly) { Set-Disk -Number $d.Number -IsReadOnly $false }
        }
        $left = @(GetDisks | Where-Object { ($_.IsOffline -or $_.IsReadOnly) -and -not $_.IsClustered })
        if (-not $left.Count) { Fixed (T 'Semua disk online' 'Every disk is online') }
        else { Fail ((T 'Masih offline atau read-only: disk ' 'Still offline or read-only: disk ') + (($left | ForEach-Object Number) -join ', ')) }
    } else {
        & $failVerb
    }
}

# Storage Spaces pools and dynamic disks: volumes that live on several disks at once.
# Only a healthy, complete pool is changed (made writable, virtual disks attached); anything degraded is reported, not touched.
function CheckPooled {
    $found = $false
    $pools = @()
    try { $pools = @(Get-StoragePool -IsPrimordial $false -ErrorAction Stop) } catch { }
    foreach ($pl in $pools) {
        $found = $true
        $members = @(Get-PhysicalDisk -StoragePool $pl -ErrorAction SilentlyContinue)
        $bad = @($members | Where-Object { $_.OperationalStatus -ne 'OK' })
        Info ((T 'Pool {0}: {1} disk anggota, kesehatan {2}{3}' 'Pool {0}: {1} member disks, health {2}{3}') -f $pl.FriendlyName, $members.Count, $pl.HealthStatus, $(if ($pl.IsReadOnly) { ', read-only' } else { '' }))
        foreach ($vd in @(Get-VirtualDisk -StoragePool $pl -ErrorAction SilentlyContinue)) {
            Info ("  {0}: {1}, {2}, {3}" -f $vd.FriendlyName, $vd.ResiliencySettingName, $vd.OperationalStatus, $vd.HealthStatus)
        }
        if ($Phase -eq 'before') {
            Warn ((T 'Storage Spaces pool {0}: semua {1} disk anggotanya harus ikut dimigrasi dari restore point yang sama.' 'Storage Spaces pool {0}: all {1} member disks must be migrated from the same restore point.') -f $pl.FriendlyName, $members.Count)
            continue
        }
        if ($pl.HealthStatus -ne 'Healthy' -or $bad.Count) {
            Fail ((T 'Pool {0} tidak sehat atau ada disk anggota yang hilang. Tidak diubah otomatis: kembalikan disk yang hilang dulu, lalu cek lagi. Jangan Repair, Remove, atau Reset disk di pool ini sebelum semua anggotanya ada.' 'Pool {0} is not healthy or is missing a member disk. Not changed automatically: bring the missing disk back first, then check again. Do not Repair, Remove, or Reset disks in this pool until every member is present.') -f $pl.FriendlyName)
            continue
        }
        $detached = @(Get-VirtualDisk -StoragePool $pl -ErrorAction SilentlyContinue | Where-Object { $_.OperationalStatus -eq 'Detached' })
        if (-not $pl.IsReadOnly -and -not $detached.Count) { Ok ((T 'Pool {0} sehat, bisa ditulis, dan semua virtual disk terpasang' 'Pool {0} is healthy, writable, and every virtual disk is attached') -f $pl.FriendlyName); continue }
        if (Ask 'spaces' ((T 'Pool {0} sehat dan lengkap. Buat bisa ditulis dan pasang virtual disk-nya (sama seperti di Server Manager)?' 'Pool {0} is healthy and complete. Make it writable and attach its virtual disks (same as in Server Manager)?') -f $pl.FriendlyName)) {
            if ($pl.IsReadOnly) { Set-StoragePool -InputObject $pl -IsReadOnly $false }
            foreach ($vd in $detached) { Connect-VirtualDisk -InputObject $vd }
            $pl2 = Get-StoragePool -FriendlyName $pl.FriendlyName
            $still = @(Get-VirtualDisk -StoragePool $pl2 -ErrorAction SilentlyContinue | Where-Object { $_.OperationalStatus -eq 'Detached' })
            if (-not $pl2.IsReadOnly -and -not $still.Count) { Fixed ((T 'Pool {0} bisa ditulis dan virtual disk terpasang' 'Pool {0} is writable and its virtual disks are attached') -f $pl.FriendlyName) }
            else { Fail ((T 'Pool {0} belum bisa dipasang' 'Pool {0} could not be attached') -f $pl.FriendlyName) }
        } else {
            Fail ((T 'Pool {0} masih read-only atau virtual disk belum terpasang; volume di dalamnya belum bisa dipakai' 'Pool {0} is still read-only or has detached virtual disks; its volumes cannot be used yet') -f $pl.FriendlyName)
        }
    }

    $dyn = @(Get-CimInstance Win32_DiskPartition -ErrorAction SilentlyContinue | Where-Object { $_.Type -like '*Logical Disk Manager*' })
    $foreign = @()
    try { $foreign = @(('list disk' | diskpart) | Where-Object { $_ -match '^\s*Disk \d+.*\b(Foreign|Invalid)\b' }) } catch { }
    if ($dyn.Count -or $foreign.Count) {
        $found = $true
        foreach ($l in $foreign) { Info $l.Trim() }
        if ($foreign.Count -and $Phase -eq 'after') {
            Fail (T 'Ada dynamic disk berstatus Foreign. Import manual: Disk Management, klik kanan disk, Import Foreign Disks. Di dialognya semua volume harus Healthy sebelum OK; kalau ada yang Failed atau Missing, Cancel karena ada disk anggota yang belum ada.' 'A dynamic disk is Foreign. Import it by hand: Disk Management, right-click the disk, Import Foreign Disks. In the dialog every volume must show Healthy before you click OK; if one shows Failed or Missing, cancel, because a member disk is still missing.')
        } elseif ($Phase -eq 'before') {
            Warn (T 'Ada dynamic disk (LDM). Volume spanned/striped baru utuh kalau semua disk anggotanya ikut dan online.' 'Dynamic disks (LDM) found. Spanned or striped volumes are only intact when every member disk is migrated and online.')
        } else {
            Ok (T 'Dynamic disk terbaca dan tidak Foreign; cek volume-nya Healthy di Disk Management' 'Dynamic disks are readable and not Foreign; check their volumes show Healthy in Disk Management')
        }
    }
    if (-not $found) { Ok (T 'Tidak ada Storage Spaces atau dynamic disk' 'No Storage Spaces or dynamic disks') }
}

$hostLine = "{0} | {1}" -f $env:COMPUTERNAME, (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
Write-Host "VME multi-disk check | $hostLine | $(T 'fase' 'phase'): $Phase | mode: $Mode"

# ===========================================================================
if ($Phase -eq 'before') {

Head '1. Disk'
$disks = GetDisks
foreach ($d in $disks) { Info ("Disk {0}: {1} GB, {2}, {3}" -f $d.Number, (Gb $d.Size), $d.PartitionStyle, $d.BusType) }
if ($disks.Count -le 1) {
    Ok (T '1 disk. Tab ini untuk VM dengan lebih dari satu disk; tidak ada yang perlu disiapkan.' '1 disk. This tab is for VMs with more than one disk; nothing to prepare.')
} else {
    Ok ((T '{0} disk. Pastikan semua disk ikut di job Veeam/Zerto atau migration plan.' '{0} disks. Make sure every disk is in the Veeam/Zerto job or the migration plan.') -f $disks.Count)
}
Head '2. SAN policy'
CheckSanPolicy { param($p) Warn ((T 'SAN policy {0}: setelah migrasi disk data bisa muncul Offline, drive D:, E: dst. hilang.' 'SAN policy {0}: after migration data disks can come up Offline and drives D:, E: and so on disappear.') -f $p) }

Head "3. $(T 'Status disk' 'Disk status')"
CheckOffline { Warn (T 'Ada disk offline atau read-only di VM source' 'Some disks are offline or read-only on the source VM') }

Head "4. Storage Spaces $(T 'dan dynamic disk' 'and dynamic disks')"
CheckPooled

Head "5. $(T 'Drive letter' 'Drive letters')"
$vols = GetLettered
ShowVolumes $vols
Ok ((T '{0} volume dengan drive letter' '{0} volumes with a drive letter') -f $vols.Count)

Head "6. $(T 'Catatan layout disk' 'Disk layout record')"
if (Test-Path $LayoutPath) {
    $old = Get-Content $LayoutPath -Raw | ConvertFrom-Json
    Info ((T 'Catatan lama: {0}' 'Previous record: {0}') -f $old.Recorded)
}
if (Ask 'layout' ((T 'Simpan layout disk ke {0} untuk dicek setelah migrasi?' 'Save the disk layout to {0} for the after-migration check?') -f $LayoutPath)) {
    New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
    $rec = [pscustomobject]@{
        Recorded = $hostLine
        Disks    = @(GetDisks | ForEach-Object { [pscustomobject]@{ Number = [int]$_.Number; SizeGB = Gb $_.Size; Style = [string]$_.PartitionStyle; DiskId = DiskId $_ } })
        Volumes  = @(GetLettered)
    }
    $rec | ConvertTo-Json -Depth 4 | Set-Content -Path $LayoutPath -Encoding UTF8
    Fixed ((T 'Layout disimpan: {0}' 'Layout saved: {0}') -f $LayoutPath)
} elseif (Test-Path $LayoutPath) {
    Ok (T 'Catatan layout sudah ada' 'A layout record already exists')
} else {
    Warn (T 'Belum ada catatan layout. Pengecekan sesudah migrasi jadi kurang lengkap.' 'No layout record yet. The after-migration check will be less complete.')
}

# ===========================================================================
} else {

$rec = $null
if (Test-Path $LayoutPath) { $rec = Get-Content $LayoutPath -Raw | ConvertFrom-Json }

Head '1. Disk'
$disks = GetDisks
foreach ($d in $disks) { Info ("Disk {0}: {1} GB, {2}, {3}" -f $d.Number, (Gb $d.Size), $d.PartitionStyle, $d.BusType) }
if ($rec) {
    Info ((T 'Dibandingkan dengan: {0}' 'Compared with: {0}') -f $rec.Recorded)
    $was = @($rec.Disks).Count
    if ($disks.Count -lt $was) {
        Fail ((T 'Sebelum migrasi ada {0} disk, sekarang {1}. Ada disk yang tidak ikut dimigrasi.' 'There were {0} disks before migration and {1} now. A disk was not migrated.') -f $was, $disks.Count)
    } else {
        Ok ((T '{0} disk, sama dengan sebelum migrasi' '{0} disks, same as before migration') -f $disks.Count)
    }
} else {
    Warn ((T 'Tidak ada catatan layout ({0}). Jalankan fase "sebelum migrasi" di VM source lain kali; drive letter tidak bisa dicocokkan.' 'No layout record ({0}). Run the "before migration" phase on the source VM next time; drive letters cannot be matched.') -f $LayoutPath)
}

Head "2. $(T 'Status disk' 'Disk status')"
CheckOffline { Fail (T 'Ada disk offline atau read-only: drive di disk itu tidak bisa dipakai' 'Some disks are offline or read-only: their drives cannot be used') }

Head "3. Storage Spaces $(T 'dan dynamic disk' 'and dynamic disks')"
CheckPooled

Head "4. $(T 'Drive letter' 'Drive letters')"
if (-not $rec) {
    ShowVolumes (GetLettered)
    Ok (T 'Daftar di atas untuk dicek manual' 'Listed above for a manual check')
} else {
    # Partitions are found again by disk GUID/signature and offset, which do not change on a new controller.
    $parts = @{}
    $diskIds = @{}
    foreach ($d in GetDisks) { $diskIds[[int]$d.Number] = DiskId $d }
    foreach ($p in @(Get-Partition)) {
        if ($diskIds.ContainsKey([int]$p.DiskNumber)) { $parts["$($diskIds[[int]$p.DiskNumber])@$([uint64]$p.Offset)"] = $p }
    }
    $wrong = @(); $missing = 0
    foreach ($v in @($rec.Volumes)) {
        $p = $parts["$($v.DiskId)@$([uint64]$v.Offset)"]
        if (-not $p) {
            Fail ((T '{0}: ({1}, {2} GB) tidak ditemukan: disk-nya tidak ikut atau masih offline.' '{0}: ({1}, {2} GB) not found: its disk is missing or still offline.') -f $v.Letter, $v.Label, $v.SizeGB)
            $missing++
            continue
        }
        $now = if ($p.DriveLetter -and $p.DriveLetter -ne [char]0) { [string]$p.DriveLetter } else { '' }
        if ($now -eq $v.Letter) { Info ("{0}:  {1}  OK" -f $v.Letter, $v.Label) }
        else {
            Info ((T '{0}: ({1}) sekarang {2}' '{0}: ({1}) is now {2}') -f $v.Letter, $v.Label, $(if ($now) { "${now}:" } else { (T 'tanpa drive letter' 'without a drive letter') }))
            $wrong += [pscustomobject]@{ Want = $v.Letter; Label = $v.Label; Part = $p }
        }
    }
    if (-not $wrong.Count -and -not $missing) { Ok (T 'Semua drive letter sama dengan sebelum migrasi' 'Every drive letter matches the record') }
    elseif ($wrong.Count) {
        if (Ask 'letters' (T 'Kembalikan drive letter seperti sebelum migrasi? CD-ROM yang memakai letter itu dipindah ke letter kosong.' 'Restore the drive letters from the record? A CD-ROM holding one of them is moved to a free letter.')) {
            $done = 0
            foreach ($w in $wrong) {
                if ($w.Part.IsBoot -or $w.Part.IsSystem) {
                    Warn ((T '{0}: partisi boot/sistem; tidak diubah.' '{0}: boot/system partition; left unchanged.') -f $w.Want)
                    continue
                }
                $holder = Get-CimInstance Win32_Volume -Filter "DriveLetter='$($w.Want):'" -ErrorAction SilentlyContinue
                if ($holder) {
                    if ($holder.DriveType -eq 5) {
                        $used = @(Get-CimInstance Win32_Volume | Where-Object DriveLetter | ForEach-Object { $_.DriveLetter.Substring(0, 1) })
                        $free = @('Z','Y','X','W','V','U','T','S','R','Q','P') | Where-Object { $used -notcontains $_ } | Select-Object -First 1
                        Set-CimInstance -InputObject $holder -Property @{ DriveLetter = "${free}:" }
                        Info ((T 'CD-ROM dipindah dari {0}: ke {1}:' 'CD-ROM moved from {0}: to {1}:') -f $w.Want, $free)
                    } else {
                        Warn ((T '{0}: dipakai volume lain ({1}); tidak diubah.' '{0}: is used by another volume ({1}); left unchanged.') -f $w.Want, $holder.Label)
                        continue
                    }
                }
                Set-Partition -DiskNumber $w.Part.DiskNumber -PartitionNumber $w.Part.PartitionNumber -NewDriveLetter $w.Want
                Info ((T '{0} sekarang {1}:' '{0} is now {1}:') -f $(if ($w.Label) { $w.Label } else { "disk $($w.Part.DiskNumber)" }), $w.Want)
                $done++
            }
            if ($done -eq $wrong.Count) { Fixed (T 'Drive letter dikembalikan' 'Drive letters restored') }
            else { Fail (T 'Sebagian drive letter belum bisa dikembalikan' 'Some drive letters could not be restored') }
        } else {
            Fail (T 'Drive letter berbeda dari sebelum migrasi; aplikasi yang memakai path lama akan error' 'Drive letters differ from the record; applications using the old paths will fail')
        }
    }
}

Head '5. SAN policy'
CheckSanPolicy { param($p) Warn ((T 'SAN policy {0}: disk yang ditambah nanti bisa muncul Offline.' 'SAN policy {0}: disks added later can come up Offline.') -f $p) }

Head '6. Database'
$db = @(Get-Service -Name 'MSSQL*', 'SQLAgent*', 'OracleService*', 'MySQL*', 'postgresql*', 'MongoDB*' -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Running' })
if (-not $db.Count) {
    Ok (T 'Tidak ada service database yang berjalan' 'No database service is running')
} elseif ($script:Count.FAIL -gt 0) {
    Warn ((T 'Database berjalan ({0}) padahal disk belum beres. Bereskan disk dan drive letter dulu, lalu restart service-nya. Database SQL yang Recovery Pending pulih setelah restart, datanya tidak hilang.' 'A database is running ({0}) while the disks are not right. Fix the disks and drive letters first, then restart the service. SQL databases in Recovery Pending come back after the restart; no data is lost.') -f (($db | ForEach-Object Name) -join ', '))
} else {
    Ok ((T 'Database berjalan ({0}) dan disk sudah benar. Kalau service ini start sebelum disk diperbaiki, restart sekali.' 'Database running ({0}) and the disks are correct. If it started before the disks were fixed, restart it once.') -f (($db | ForEach-Object Name) -join ', '))
}

}

Head (T 'Ringkasan' 'Summary')
$c = $script:Count
Write-Host ("   OK: {0}   FIXED: {1}   WARN: {2}   FAIL: {3}" -f $c.OK, $c.FIXED, $c.WARN, $c.FAIL)
if ($c.FAIL -gt 0) { Write-Host "   $(T 'Ada item [FAIL]. Bereskan sebelum lanjut.' 'There are [FAIL] items. Resolve them before continuing.')"; exit 1 }
Write-Host "   $(T 'Disk siap.' 'Disks are ready.')"
