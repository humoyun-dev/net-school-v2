# Faqat bo‘sh sinov profilida: haqiqiy MSI o‘rnatiladi va yakunda olib tashlanadi.
param([Parameter(Mandatory)][string]$Packages)
$ErrorActionPreference = 'Stop'
$Packages = (Resolve-Path -LiteralPath $Packages).Path
$app = Join-Path $env:LOCALAPPDATA 'Programs\NetSchool Teacher'
$link = Join-Path ([Environment]::GetFolderPath('Programs')) 'NetSchool Teacher.lnk'
$foreign = Join-Path $app 'b04-user-file.txt'
$registry = 'HKCU:\Software\NetSchool\TeacherInstaller\Components'
$arp = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'
$companion = Join-Path $env:ProgramData 'NetSchool\companion'
$msiexec = Join-Path $env:SystemRoot 'System32\msiexec.exe'

function Read-Package([string]$label) {
    $dir = Join-Path $Packages $label
    $m = Get-Content -LiteralPath "$dir/manifest.json" -Raw | ConvertFrom-Json -AsHashtable
    if (!$m.artifacts['NetSchool-Teacher.msi']) { throw "$label manifestida o‘qituvchi MSI xeshi yo‘q." }
    foreach ($name in $m.artifacts.Keys) {
        if ((Get-FileHash -LiteralPath "$dir/$name").Hash -ne $m.artifacts[$name]) {
            throw "Artefakt xeshi xato: $name"
        }
    }
    return $m
}

function Run-Installer([string]$exe, [string]$arguments, [int]$expected = 0) {
    $p = Start-Process -FilePath $exe -ArgumentList $arguments -Wait -PassThru
    if ($p.ExitCode -ne $expected) { throw "$exe kodi $($p.ExitCode), kutilgan kod $expected." }
}

function Test-MachineRegistration([string]$code) {
    (Test-Path -LiteralPath "HKLM:\$arp\$code") -or
        (Test-Path -LiteralPath "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\$code")
}

function Assert-Unregistered($package) {
    $code = $package.productCode
    if ((Test-Path -LiteralPath "HKCU:\$arp\$code") -or (Test-MachineRegistration $code)) {
        throw "MSI qaydi qolgan: $code"
    }
}

function Assert-Installed($package, $other) {
    Assert-Unregistered $other
    $code = $package.productCode
    $registered = Get-ItemProperty -LiteralPath "HKCU:\$arp\$code"
    if ($registered.DisplayName -ne 'NetSchool Teacher' -or $registered.DisplayVersion -ne $package.version -or
        (Test-MachineRegistration $code)) { throw "MSI per-user qaydi xato." }
    $localFiles = @(Get-ChildItem -LiteralPath $app -Recurse -File -Force | Where-Object FullName -ne $foreign)
    if ($localFiles.Count -ne $package.files.Count) { throw "O‘rnatilgan fayllar soni xato." }
    foreach ($rel in $package.files.Keys) {
        if ((Get-FileHash -LiteralPath (Join-Path $app $rel)).Hash -ne $package.files[$rel]) {
            throw "O‘rnatilgan fayl xeshi xato: $rel"
        }
    }
    if (!(Test-Path -LiteralPath $link)) { throw "Start menyusida yorliq yo‘q." }
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    if ($shortcut.TargetPath -ne (Join-Path $app 'NetSchool.Teacher.exe') -or
        $shortcut.WorkingDirectory.TrimEnd('\') -ne $app) { throw 'Yorliq manzili xato.' }
}

function Assert-Neighbors {
    if ((Get-FileHash -LiteralPath $foreign).Hash -ne $foreignHash) { throw "Begona fayl o‘zgardi." }
    $key = Get-Item -LiteralPath $registry
    if ($key.GetValue('B04Foreign') -cne 'saqlansin' -or $key.GetValueKind('B04Foreign') -ne 'String') {
        throw "Begona HKCU qiymati o‘zgardi."
    }
}

function Assert-Uninstalled {
    Assert-Unregistered $old
    Assert-Unregistered $new
    if ((Test-Path -LiteralPath $link) -or (Test-Path -LiteralPath $companion)) {
        throw 'Yorliq yoki Companion profili qoldi.'
    }
    $remaining = @(Get-ChildItem -LiteralPath $app -Recurse -Force)
    if ($remaining.Count -ne 1 -or $remaining[0].FullName -ne $foreign) { throw 'Paket fayli yoki papkasi qoldi.' }
    Assert-Neighbors
    if ((Get-Item -LiteralPath $registry).ValueCount -ne 1) { throw 'MSI komponentining HKCU qiymati qoldi.' }
}

$old = Read-Package 'previous'
$new = Read-Package 'current'
if ($old.productCode -eq $new.productCode -or $old.packageCode -eq $new.packageCode) { throw 'Versiya kodlari bir xil.' }
Assert-Unregistered $old
Assert-Unregistered $new
foreach ($path in @($app, $link, $registry, $companion)) {
    if (Test-Path -LiteralPath $path) { throw "Bo‘sh sinov muhiti kerak: $path" }
}

$oldMsi = Join-Path $Packages 'previous/NetSchool-Teacher.msi'
Run-Installer $msiexec "/i `"$oldMsi`" /qn /norestart"
Assert-Installed $old $new
Set-Content -LiteralPath $foreign -Value 'foydalanuvchi' -NoNewline
$foreignHash = (Get-FileHash -LiteralPath $foreign).Hash
New-ItemProperty -LiteralPath $registry -Name B04Foreign -Value 'saqlansin' -PropertyType String | Out-Null

$newMsi = Join-Path $Packages 'current/NetSchool-Teacher.msi'
Run-Installer $msiexec "/i `"$newMsi`" /qn /norestart"
Assert-Installed $new $old
Assert-Neighbors

Run-Installer $msiexec "/i `"$oldMsi`" /qn /norestart" 1603
Assert-Installed $new $old
Assert-Neighbors
Run-Installer $msiexec "/x $($new.productCode) /qn /norestart"
Assert-Uninstalled

# Yangilash tugaganidan keyin aynan avval tekshirilgan N−1 paketini qayta o‘rnatamiz.
if ((Get-FileHash -LiteralPath $oldMsi).Hash -ne $old.artifacts['NetSchool-Teacher.msi']) {
    throw 'Tiklash uchun avvalgi MSI xeshi mos kelmadi.'
}
Run-Installer $msiexec "/i `"$oldMsi`" /qn /norestart"
Assert-Installed $old $new
Assert-Neighbors
Run-Installer $msiexec "/x $($old.productCode) /qn /norestart"
Assert-Uninstalled

Remove-Item -LiteralPath $foreign
Remove-ItemProperty -LiteralPath $registry -Name B04Foreign
Write-Output "Windows x64: yangilash, quyi versiyani rad etish, N ni olib tashlab N−1 ni tiklash va yakuniy tozalash o‘tdi."
