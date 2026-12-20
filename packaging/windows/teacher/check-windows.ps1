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

function Assert-Installed($package) {
    $code = $package.productCode
    $registered = Get-ItemProperty -LiteralPath "HKCU:\$arp\$code"
    if ($registered.DisplayName -ne 'NetSchool Teacher' -or $registered.DisplayVersion -ne $package.version -or
        (Test-Path -LiteralPath "HKLM:\$arp\$code")) { throw "MSI per-user qaydi xato." }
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

$old = Read-Package 'previous'
$new = Read-Package 'current'
if ($old.productCode -eq $new.productCode -or $old.packageCode -eq $new.packageCode) { throw 'Versiya kodlari bir xil.' }
foreach ($path in @($app, $link, $registry, $companion, "HKCU:\$arp\$($old.productCode)", "HKCU:\$arp\$($new.productCode)")) {
    if (Test-Path -LiteralPath $path) { throw "Bo‘sh sinov muhiti kerak: $path" }
}

$oldMsi = Join-Path $Packages 'previous/NetSchool-Teacher.msi'
Run-Installer $msiexec "/i `"$oldMsi`" /qn /norestart"
Assert-Installed $old
Set-Content -LiteralPath $foreign -Value 'foydalanuvchi' -NoNewline
New-ItemProperty -LiteralPath $registry -Name B04Foreign -Value 'saqlansin' -PropertyType String | Out-Null

$newMsi = Join-Path $Packages 'current/NetSchool-Teacher.msi'
Run-Installer $msiexec "/i `"$newMsi`" /qn /norestart"
Assert-Installed $new
if ((Test-Path -LiteralPath "HKCU:\$arp\$($old.productCode)") -or
    (Test-Path -LiteralPath "$app/b04-old-only.txt")) { throw "Eski paket to‘liq olib tashlanmadi." }

Run-Installer $msiexec "/i `"$oldMsi`" /qn /norestart" 1603
Assert-Installed $new
Run-Installer $msiexec "/x $($new.productCode) /qn /norestart"
if ((Test-Path -LiteralPath $link) -or (Test-Path -LiteralPath "HKCU:\$arp\$($new.productCode)") -or
    (Test-Path -LiteralPath $companion)) { throw 'Yorliq, MSI qaydi yoki begona profil qoldi.' }
$remaining = @(Get-ChildItem -LiteralPath $app -Recurse -Force)
if ($remaining.Count -ne 1 -or $remaining[0].FullName -ne $foreign -or
    (Get-Content -LiteralPath $foreign -Raw) -ne 'foydalanuvchi') { throw 'Begona fayl saqlanmadi yoki paket qoldi.' }
$key = Get-Item -LiteralPath $registry
if ($key.ValueCount -ne 1 -or $key.GetValue('B04Foreign') -ne 'saqlansin') { throw 'HKCU qiymatlari xato.' }

Remove-Item -LiteralPath $foreign
Remove-ItemProperty -LiteralPath $registry -Name B04Foreign
Write-Output "Windows x64: MSI o‘rnatish, MSI orqali yangilash, eski versiyani rad etish va olib tashlash o‘tdi."
