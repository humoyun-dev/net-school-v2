#Requires -Version 7.2
# Mahalliy sinov uchun bir martalik, domenga ulanmagan x64 VM nusxasini tayyorlang.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Packages, [switch]$DisposableVM)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') { throw 'Windows x64 va pwsh x64 kerak.' }
$hosted = $env:GITHUB_ACTIONS -eq 'true' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted' -and $env:RUNNER_OS -eq 'Windows'
if (!$hosted -and (!$DisposableVM -or $env:GITHUB_ACTIONS -eq 'true')) {
    throw 'GitHub-hosted Windows yoki bir martalik mahalliy VM uchun -DisposableVM kerak.'
}
$machine = Get-CimInstance Win32_ComputerSystem
if ($machine.PartOfDomain -or $machine.Model -notmatch '^(Virtual Machine|VMware Virtual Platform|VirtualBox|KVM|QEMU|Standard PC \(.*\)|Parallels Virtual Platform)$') {
    throw 'Sinov faqat domenga ulanmagan, tanilgan virtual mashinada bajariladi.'
}
$operator = [Security.Principal.WindowsIdentity]::GetCurrent()
if (!([Security.Principal.WindowsPrincipal]::new($operator)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Bir martalik VM ichida administrator huquqi kerak.'
}

$family = '{A0AF4B52-604D-4CE8-BAEE-00CE3F927D38}'
$Packages = (Resolve-Path -LiteralPath $Packages).ProviderPath
$app = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'NetSchool Student'
$data = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'NetSchool'
$profileDir = Join-Path $data 'companion'
$serviceExe = Join-Path $app 'Service\NetSchool.Service.exe'
$serviceName = 'NetSchoolStudent'
$msiexec = Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'
$arp = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'
$wi = New-Object -ComObject WindowsInstaller.Installer
$fixtureID = [guid]::NewGuid().ToString()
$neighbor = Join-Path $app "b04-$fixtureID.txt"
$profileFiles = @{}
$ownedFiles = @{}
$ownedDirs = [Collections.Generic.List[string]]::new()

function Assert-OrdinaryPath([string]$path) {
    # Mavjud ota katalog ham boshqa manzilga yoʻnaltirmasligi kerak.
    $entry = Get-Item -Force -LiteralPath $path
    while ($null -ne $entry) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Havola rad etildi: $path" }
        $entry = [IO.Directory]::GetParent($entry.FullName)
    }
}

function Read-Package([string]$label) {
    $dir = Join-Path $Packages $label
    $msi = Join-Path $dir 'NetSchool-Student.msi'
    $manifestPath = Join-Path $dir 'manifest.json'
    Assert-OrdinaryPath $msi
    Assert-OrdinaryPath $manifestPath
    $m = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
    if ($m.artifacts['NetSchool-Student.msi'] -ne (Get-FileHash -LiteralPath $msi).Hash) { throw "$label MSI xeshi xato." }
    foreach ($id in $m.productCode, $m.packageCode) {
        if (!$id -or ([guid]::ParseExact($id, 'B')).ToString('B') -ne $id) { throw "$label GUID xato." }
    }
    foreach ($rel in $m.files.Keys) {
        if ($rel -notmatch '^[a-zA-Z0-9_ .-]+(/[a-zA-Z0-9_ .-]+)*$' -or
            $rel -match '(^|/)(\.{1,2}|(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.[^/]*)?)(/|$)|[. ](/|$)' -or
            $m.files[$rel] -notmatch '^[0-9a-f]{64}$') { throw "$label manifestida yoʻl yoki xesh xato." }
    }
    foreach ($rel in 'NetSchool.Student.exe','NetSchool.Media.exe','Service/NetSchool.Service.exe') {
        if (!$m.files.Contains($rel)) { throw "$label tarkibida $rel yoʻq." }
    }
    # Manifestdagi GUID bilan faqat shu oilaning mashina paketini ishga tushirish mumkin.
    $db = $wi.OpenDatabase($msi, 0)
    try {
        $view = $db.OpenView('SELECT `Property`, `Value` FROM `Property`')
        $view.Execute()
        $props = @{}
        while ($null -ne ($row = $view.Fetch())) { $props[$row.StringData(1)] = $row.StringData(2) }
        $view.Close()
        if ($props.UpgradeCode -ne $family -or $props.Manufacturer -ne 'NetSchool' -or $props.ProductName -ne 'NetSchool Student' -or
            $props.ProductCode -ne $m.productCode -or $props.ProductVersion -ne $m.version -or $props.ALLUSERS -ne '1') {
            throw "$label MSI oilasi, doirasi yoki versiyasi mos emas."
        }
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($db) }
    return $m
}

function Get-Related {
    foreach ($code in $wi.RelatedProducts($family)) { $code }
}

function Assert-Registration($package) {
    $related = @(Get-Related)
    if ($null -eq $package) {
        if ($related.Count) { throw 'Talaba mahsuloti hali qayd etilgan.' }
        return
    }
    if ($related.Count -ne 1 -or $related[0] -ne $package.productCode) { throw 'Mashina MSI oilasi qaydi xato.' }
    $code = $package.productCode
    $entry = Get-ItemProperty -LiteralPath "HKLM:\$arp\$code"
    if ($entry.DisplayName -ne 'NetSchool Student' -or $entry.DisplayVersion -ne $package.version -or
        (Test-Path -LiteralPath "HKCU:\$arp\$code") -or (Test-Path -LiteralPath "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\$code")) {
        throw 'MSI x64 mashina qaydi mos emas.'
    }
}

function Write-FixtureFile([string]$path, [string]$value) {
    Assert-OrdinaryPath (Split-Path -Parent $path)
    $bytes = [Text.Encoding]::UTF8.GetBytes($value)
    $stream = [IO.File]::Open($path, 'CreateNew', 'Write', 'None')
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    $ownedFiles[$path] = (Get-FileHash -LiteralPath $path).Hash
}

function New-FixtureDirectory([string]$path) {
    Assert-OrdinaryPath (Split-Path -Parent $path)
    $null = New-Item -ItemType Directory -Path $path
    $ownedDirs.Add($path)
}

function Remove-FixtureFile([string]$path) {
    Assert-OrdinaryPath $path
    if ((Get-FileHash -LiteralPath $path).Hash -ne $ownedFiles[$path]) { throw 'Oʻzgargan fayl sinov nomidan oʻchirilmaydi.' }
    [IO.File]::Delete($path)
    $ownedFiles.Remove($path)
}

function Assert-Profile {
    if (!$profileFiles.Count) {
        # Xizmat oʻrnatishda ishga tushib `NetSchool\service` ni o‘zi yaratadi; profil esa paydo bo‘lmasligi kerak.
        if (Test-Path -LiteralPath $profileDir) { throw 'Toza oʻrnatishda Companion maʼlumotlari paydo boʻldi.' }
        return
    }
    Assert-OrdinaryPath $profileDir
    if (@(Get-ChildItem -LiteralPath $profileDir -Force).Count -ne $profileFiles.Count) { throw 'Companion profili tarkibi oʻzgardi.' }
    foreach ($path in $profileFiles.Keys) {
        Assert-OrdinaryPath $path
        if ((Get-FileHash -LiteralPath $path).Hash -ne $profileFiles[$path]) { throw 'Companion identifikatori yoki kalit belgisi oʻzgardi.' }
    }
    if ($ownedFiles.Contains($neighbor)) {
        Assert-OrdinaryPath $neighbor
        if ((Get-FileHash -LiteralPath $neighbor).Hash -ne $ownedFiles[$neighbor]) { throw 'Qoʻshni fayl oʻzgardi.' }
    }
}

function Run-Msi([string]$operation, [string]$target, [string]$stage, [int]$expected) {
    $start = [Diagnostics.ProcessStartInfo]::new($msiexec)
    $start.UseShellExecute = $false
    $log = Join-Path $scratch "$stage.log"
    foreach ($arg in $operation, $target, '/qn', '/norestart', '/L*v', $log) { $start.ArgumentList.Add($arg) }
    $p = [Diagnostics.Process]::Start($start)
    try {
        $p.WaitForExit()
        if ($p.ExitCode -ne $expected) { throw "$stage MSI kodi $($p.ExitCode), kutilgan kod $expected. Jurnal: $log" }
    } finally { $p.Dispose() }
}

function Assert-Owner([IO.FileSystemInfo]$item) {
    $owner = (Get-Acl -LiteralPath $item.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value
    # SYSTEM, Administrators, TrustedInstaller yoki sinovni yuritayotgan administrator.
    if ($owner -notin 'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',$operator.User.Value) {
        throw "Paket obyektining egasi kutilmagan: $($item.Name)"
    }
}

function Assert-Files($package) {
    Assert-OrdinaryPath $app
    Assert-Owner (Get-Item -LiteralPath $app)
    $fileCount = 0
    foreach ($item in Get-ChildItem -LiteralPath $app -Recurse -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Ilova katalogida havola topildi.' }
        if ($item.FullName -eq $neighbor) { continue }
        Assert-Owner $item
        $rel = [IO.Path]::GetRelativePath($app, $item.FullName).Replace('\','/')
        if ($item.PSIsContainer) {
            if (!($package.files.Keys -like "$rel/*")) { throw "Manifestdan tashqari katalog: $rel" }
            continue
        }
        if (!$package.files.Contains($rel) -or (Get-FileHash -LiteralPath $item.FullName).Hash -ne $package.files[$rel]) {
            throw "Oʻrnatilgan fayl manifestga mos emas: $rel"
        }
        $fileCount++
    }
    if ($fileCount -ne $package.files.Count) { throw 'MSI fayllari toʻliq oʻrnatilmadi.' }
    Assert-Profile
}

function Get-StudentService {
    Get-CimInstance Win32_Service -Filter "Name='$serviceName'"
}

function Test-ServiceCycle {
    $s = Get-StudentService
    $command = '"' + $serviceExe + '" --student-service'
    if ($null -eq $s -or $s.StartMode -ne 'Auto' -or $s.PathName -cne $command -or $s.StartName -ne 'LocalSystem') {
        throw 'SCM hisobi, manzili yoki ishga tushish rejimi xato.'
    }
    # MSI o‘rnatishda ishga tushiradi va DACLʻni yozadi; 1/1/5 s recovery’ni xizmat Running bo‘lgach fonda o‘zi qo‘yadi, shuning uchun qisqa kutiladi.
    $sc = Join-Path ([Environment]::SystemDirectory) 'sc.exe'
    foreach ($attempt in 1..20) {
        $recovered = ((& $sc qfailure $serviceName) -join "`n") -match '1000[\s\S]*1000[\s\S]*5000'
        if ($recovered) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $recovered) { throw 'Xizmat recovery 1/1/5 s emas.' }
    if (((& $sc sdshow $serviceName) -join '') -cne 'D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)') { throw 'Xizmat DACLʻi kutilganidan boshqa.' }
    $controller = Get-Service -Name $serviceName
    try {
        if ($s.State -ne 'Running') { $controller.Start() }
        $controller.WaitForStatus('Running', [timespan]::FromSeconds(30))
        $running = Get-StudentService
        if ($running.State -ne 'Running' -or $running.ProcessId -le 0) { throw 'SCM xizmat jarayonini koʻrsatmadi.' }
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($running.ProcessId)"
        $owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne 'S-1-5-18' -or $proc.ExecutablePath -ne $serviceExe -or
            $proc.CommandLine -cne $command -or $proc.SessionId -ne 0) { throw 'Xizmat jarayoni, argumentlari yoki amaldagi tokeni xato.' }
        $controller.Stop()
        $controller.WaitForStatus('Stopped', [timespan]::FromSeconds(30))
        if ((Get-StudentService).ProcessId -ne 0) { throw 'Xizmat toʻxtamadi.' }
    } finally { $controller.Dispose() }
}

$old = Read-Package 'previous'
$new = Read-Package 'current'
if ($old.productCode -eq $new.productCode -or $old.packageCode -eq $new.packageCode -or
    [version]$old.version -ge [version]$new.version) { throw 'N−1 va joriy versiya yoki GUID xato.' }
$oldMsi = Join-Path $Packages 'previous/NetSchool-Student.msi'
$newMsi = Join-Path $Packages 'current/NetSchool-Student.msi'
$link = Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'NetSchool Student.lnk'
$ownerKey = 'HKLM:\SOFTWARE\NetSchool\StudentInstaller'
$serviceKey = "HKLM:\SYSTEM\CurrentControlSet\Services\$serviceName"
$uiKey = 'HKCU:\Software\NetSchool\StudentInstaller'
$localLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'NetSchool Student.lnk'
$existing = @($app, $data, $link, $localLink, $ownerKey, $uiKey, $serviceKey,
    (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'NetSchool'))
$arpEntries = foreach ($code in $old.productCode, $new.productCode) {
    "HKLM:\$arp\$code", "HKCU:\$arp\$code", "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\$code"
}
foreach ($path in ($existing + $arpEntries)) {
    if (Test-Path -LiteralPath $path) { throw "Boʻsh sinov muhiti kerak: $path" }
}
if (Get-CimInstance Win32_Service -Filter "Name='NetSchoolStudent' OR Name='NetSchoolHelper' OR Name='Mesh Agent'") {
    throw 'Mavjud xizmatli mashinada sinov oʻtkazilmaydi.'
}
Assert-Registration $null
Assert-OrdinaryPath (Split-Path -Parent $app)
Assert-OrdinaryPath (Split-Path -Parent $data)
Assert-OrdinaryPath (Split-Path -Parent $link)
Add-Type -Path (Join-Path $PSScriptRoot 'MsiRollback.cs')

function Assert-Installed($package) {
    Assert-Registration $package
    Assert-Files $package
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    if (!(Test-Path -LiteralPath $link -PathType Leaf) -or $shortcut.TargetPath -ne (Join-Path $app 'NetSchool.Student.exe') -or
        $shortcut.WorkingDirectory.TrimEnd('\') -ne $app -or $shortcut.Arguments -or (Test-Path -LiteralPath $localLink)) {
        throw 'Umumiy Start menyusidagi talaba oynasi yorligʻi xato.'
    }
    $markers = Get-Item -LiteralPath "$ownerKey\Components"
    if ($markers.ValueCount -ne $package.files.Count -or (Get-ItemPropertyValue -LiteralPath $ownerKey -Name ServiceCommand) -ne
        ('"' + $serviceExe + '" --student-service')) { throw 'MSI komponent yoki xizmat egasi belgisi xato.' }
    Test-ServiceCycle
    Assert-Profile
    Write-Output "$($package.version) — $($package.files.Count) fayl, MSI qaydi, yorliq va SYSTEM xizmati tekshirildi."
}

function Assert-Uninstalled {
    Assert-Registration $null
    foreach ($path in (@($serviceKey, $link, $localLink, $uiKey) + $arpEntries)) {
        if (Test-Path -LiteralPath $path) { throw "Olib tashlashdan soʻng qoldiq topildi: $path" }
    }
    if (Get-StudentService) { throw 'Talaba xizmati SCM qaydida qoldi.' }
    foreach ($key in $ownerKey, "$ownerKey\Components") {
        if ((Test-Path -LiteralPath $key) -and (Get-Item -LiteralPath $key).ValueCount) {
            throw "MSI egalik yoki komponent belgisi qoldi: $key"
        }
    }
    if ($ownedFiles.Contains($neighbor)) {
        Assert-OrdinaryPath $app
        $left = @(Get-ChildItem -LiteralPath $app -Force)
        if ($left.Count -ne 1 -or $left[0].FullName -ne $neighbor) { throw 'Ilova katalogida faqat qoʻshni sinov fayli qolishi kerak.' }
    } elseif (Test-Path -LiteralPath $app) { throw 'Toza oʻrnatishdan ilova katalogi qoldi.' }
    Assert-Profile
}

$scratch = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "b04-student-$fixtureID")).FullName
$installAttempted = $false
$passed = $false
try {
    $installAttempted = $true
    Run-Msi '/i' $newMsi 'clean-install' 0
    Assert-Installed $new
    Run-Msi '/x' $new.productCode 'clean-uninstall' 0
    Assert-Uninstalled

    if (!(Test-Path -LiteralPath $data)) { New-FixtureDirectory $data }
    New-FixtureDirectory $profileDir
    $identity = @{
        deviceId = $fixtureID; siteId = [guid]::NewGuid().ToString(); hubOrigin = 'https://b04.invalid'
        enrolledAt = '2026-01-01T00:00:00.000Z'
        publicKey = 'MCowBQYDK2VwAyEAB-6IXQtc1VRsO6gLGRICUpcnFXx8MtuxtI4raReXBBg'
    }
    Write-FixtureFile (Join-Path $profileDir 'device.json') ($identity | ConvertTo-Json -Compress)
    # Kalit oʻrnida ishga yaramaydigan, faqat shu sinovga xos baytlar ishlatiladi.
    Write-FixtureFile (Join-Path $profileDir 'device.key') "B04-sinov-$fixtureID"
    $profileFiles = $ownedFiles.Clone()
    Assert-Profile

    Run-Msi '/i' $oldMsi 'old-install' 0
    Write-FixtureFile $neighbor "B04-qoshni-$fixtureID"
    Assert-Installed $old

    $foundNewer = 'NEWERSTUDENT.*' + [regex]::Escape($new.productCode)
    $rejectLog = Join-Path $scratch 'transaction-downgrade.log'
    [NetSchool.InstallerChecks.MsiRollback]::Check($newMsi, $oldMsi, $rejectLog, { Assert-Files $new })
    if (!(Select-String -LiteralPath $rejectLog -Pattern $foundNewer -Quiet)) {
        throw 'Tranzaksiyadagi eski MSI yangi mahsulotni topmadi.'
    }
    Assert-Installed $old
    Write-Output 'MSI tranzaksiyasidan qaytgach N−1 fayllari, xizmat va profil tekshirildi.'

    Run-Msi '/i' $newMsi 'upgrade' 0
    Assert-Installed $new
    Run-Msi '/i' $oldMsi 'downgrade' 1603
    if (!(Select-String -LiteralPath (Join-Path $scratch 'downgrade.log') -Pattern $foundNewer -Quiet)) {
        throw 'Eski MSI joriy mahsulotni topgani jurnalda tasdiqlanmadi.'
    }
    Assert-Installed $new

    # Yangilanish yakunlangan. Operator N ni olib tashlab, aynan tekshirilgan N−1 paketini tiklaydi.
    Run-Msi '/x' $new.productCode 'recovery-remove-current' 0
    Assert-Uninstalled
    Assert-OrdinaryPath $oldMsi
    if ((Get-FileHash -LiteralPath $oldMsi).Hash -ne $old.artifacts['NetSchool-Student.msi']) {
        throw 'Tiklash uchun N−1 paketi dastlabki nusxadan farq qiladi.'
    }
    Run-Msi '/i' $oldMsi 'recovery-install-previous' 0
    Assert-Installed $old
    Write-Output "Operator $($new.version) dan $($old.version) ni tikladi; SYSTEM xizmati, profil va qoʻshni fayl tekshirildi."
    Run-Msi '/x' $old.productCode 'final-remove-previous' 0
    Assert-Uninstalled
    $passed = $true
}
finally {
    # Qaytishni tasdiqlashdan oldin hech qanday tuzatish yoki N−1 ni qayta oʻrnatish bajarilmaydi.
    if (!$passed -and $installAttempted) {
        Write-Warning "Sinov muvaffaqiyatsiz. MSI jurnallari: $scratch"
        try {
            foreach ($code in @(Get-Related)) {
                if ($code -in $old.productCode, $new.productCode) { Run-Msi '/x' $code "cleanup-$code" 0 }
            }
        } catch { Write-Warning "Sinov paketini MSI orqali tozalash tugamadi. VM nusxasini tashlang. $($_.Exception.Message)" }
    }
    foreach ($path in @($ownedFiles.Keys)) {
        if (Test-Path -LiteralPath $path) { Remove-FixtureFile $path }
    }
    for ($i = $ownedDirs.Count - 1; $i -ge 0; $i--) {
        if (Test-Path -LiteralPath $ownedDirs[$i]) {
            Assert-OrdinaryPath $ownedDirs[$i]
            [IO.Directory]::Delete($ownedDirs[$i], $false)
        }
    }
    if ($installAttempted -and (Test-Path -LiteralPath $app) -and !(Get-ChildItem -LiteralPath $app -Force)) {
        Assert-OrdinaryPath $app
        [IO.Directory]::Delete($app, $false)
    }
    if ($passed) {
        foreach ($stage in 'clean-install','clean-uninstall','old-install','transaction-downgrade','upgrade','downgrade',
            'recovery-remove-current','recovery-install-previous','final-remove-previous') {
            [IO.File]::Delete((Join-Path $scratch "$stage.log"))
        }
        [IO.Directory]::Delete($scratch, $false)
    }
}
Write-Output 'Windows x64: tranzaksiya N−1 ga qaytdi. Yakunlangan yangilanishdan keyin operator N−1 ni tikladi va mahsulotni olib tashladi.'
