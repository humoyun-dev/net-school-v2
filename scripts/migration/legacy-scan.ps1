#Requires -Version 5.1
# H01: PC'dagi eski NetSchool o'rnatishlari (Electron Companion, yangilovchi, eski xizmat) izini FAQAT O'QIYDI.
# Hech narsani o'chirmaydi, to'xtatmaydi va o'zgartirmaydi; tarmoqqa chiqmaydi. Natija faqat -Out faylga yoziladi.
#
#   legacy-scan.ps1 -Role Student|Teacher -Out <json>
#
# IT uni o'z vositasi (GPO yoki qo'lda) bilan ishga tushiradi; NetSchool API bu skriptni bajarmaydi. Skript tarqatish
# oqimida to'siq emas: faqat hisobot beradi, o'quvchining ishiga aralashmaydi (past ustuvorlik, chuqurligi cheklangan qidiruv).
# Foydalanuvchi kirgan paytda, administrator yoki SYSTEM sifatida yurgiziladi: aks holda natija to'liq emas. GPO startup
# (hali hech kim kirmagan) va GPO logon (administrator emas) skripti mos kelmaydi.
# Chiqish kodi: 0 toza, 1 eski iz topildi, 2 tekshiruv to'liq emas yoki skript yiqildi (toza deb o'qilmaydi).
# Parametr xatosida skript boshlanmaydi: -Out fayl yozilmagan bo'lsa, chiqish kodidan qat'i nazar natija yo'q.
# shortcut: kirmagan foydalanuvchining HKCU Run/Uninstall kalitlari (yuklanmagan hive) o'qilmaydi; eski autostart HKLM'da
# (P0c) va o'rnatmalar fayl bo'yicha baribir topiladi.
# Natijada faqat sonlar, mashina nomi va yoqilgan/o'chiq belgilar bor: foydalanuvchi nomi, hujjat yo'llari va fayl nomlari yo'q.
# -FactsFile: faqat sinov (yig'ilgan faktlarni JSON dan oladi, PC'ni o'qimaydi); natijada source = fixture bo'ladi va
# yig'uvchi (legacy_collect.py) uni lab'dan boshqa muhitda rad etadi.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet('Student', 'Teacher')][string]$Role,
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$FactsFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Kutilmagan xato 1 ("iz topildi") bo'lib chiqmasin.
trap { [Console]::Error.WriteLine("legacy-scan: $($_.Exception.Message)"); exit 2 }

$ScriptVersion = '1'
# Faqat NetSchool'ga tegishli katalog ildizlari ichida qidiriladi (o'quvchi hujjatlari tekshirilmaydi).
$InterestingName = '^(electron.*|msedgewebview2.*|NetSchool Companion.*|NetSchool Desktop.*|netschool-desktop.*|Update\.exe|app-update\.yml|.*\.asar)$'
$ElectronName = '^(electron(\.exe)?|NetSchool Companion(\.exe)?|NetSchool Desktop(\.exe)?|netschool-desktop(\.exe)?)$'
$WebView2Name = '^msedgewebview2(\.exe)?$'
$LegacyAppName = '^NetSchool (Companion|Desktop|Helper)'
$LegacyCommand = 'NetSchool Companion|NetSchool Desktop|netschool-desktop|electron|netschool-helper|Update\.exe|-updater'
$LegacyServiceName = 'NetSchoolHelper'
$RootName = '^(?i)(NetSchool.*|netschool-.*|@netschool)$'
# Companion userData va D: dagi yozuv papkalari (apps/companion recording-dir.ts). Faqat shu nomlar va hajm chiqadi.
$RecordingNames = @('recordings-spool', 'recordings-archive', 'recordings-tmp', 'recordings-upload-tmp')
$RecordingRoot = 'D:\NetSchool\yozuvlar'
$NetSchoolDir = '(?i)[\\/]NetSchool[^\\/]*[\\/]|[\\/]netschool-[^\\/]+[\\/]|[\\/]@netschool[\\/]'

function New-Facts {
    return @{
        hostname = ''; probeErrors = @(); processes = @(); files = @(); runValues = @(); uninstall = @(); services = @()
        tasks = @(); shortcuts = @(); updaterDirs = @(); recordingDirs = @(); shellDirs = @()
    }
}

function Get-Count($Items) { return @($Items).Count }

function Add-ProbeError([hashtable]$Facts, [string]$Name) { $Facts.probeErrors = @($Facts.probeErrors) + $Name }

function Test-Elevated {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# WOW64 da ProgramFiles va HKLM\SOFTWARE 32 bitli nusxaga yo'naltiriladi va 64 bitli o'rnatmalar "toza" o'qiladi.
function Test-Wow64 { return [Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess }

# Katalog ro'yxati. O'qib bo'lmagan joy "bo'sh" emas: xato nomi probeErrors'ga tushadi.
function Get-Entries([hashtable]$Facts, [string]$Probe, [string]$Path, [switch]$File, [int]$Depth = 0) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $listErrors = @()
    if ($File) {
        Get-ChildItem -LiteralPath $Path -File -Recurse -Depth $Depth -Force -ErrorAction SilentlyContinue -ErrorVariable listErrors
    } else {
        Get-ChildItem -LiteralPath $Path -Directory -Force -ErrorAction SilentlyContinue -ErrorVariable listErrors
    }
    if (@($listErrors).Count -gt 0 -and $Facts.probeErrors -notcontains $Probe) { Add-ProbeError $Facts $Probe }
}

# Profil kataloglari. Ulanmalar (All Users, Default User) tashlab ketiladi: ular o'zi o'qilmaydi va boshqa joyni ko'rsatadi.
function Get-ProfileDirs([hashtable]$Facts) {
    Get-Entries $Facts 'profiles' (Join-Path $env:SystemDrive 'Users') |
        Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }
}

function Get-NetSchoolRoots([hashtable]$Facts) {
    $roots = @()
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, $env:LOCALAPPDATA,
            (Join-Path $env:LOCALAPPDATA 'Programs'), $env:APPDATA)) {
        if (-not $base) { continue }
        foreach ($dir in @(Get-Entries $Facts 'roots' $base)) {
            if ($dir.Name -match $RootName) { $roots += $dir.FullName }
        }
    }
    foreach ($userDir in @(Get-ProfileDirs $Facts)) {
        foreach ($sub in @('AppData\Local', 'AppData\Local\Programs', 'AppData\Roaming')) {
            foreach ($dir in @(Get-Entries $Facts 'roots' (Join-Path $userDir.FullName $sub))) {
                if ($dir.Name -match $RootName) { $roots += $dir.FullName }
            }
        }
    }
    return @($roots | Sort-Object -Unique)
}

# Kalit qiymatlari (-Children bo'lsa: ichki kalitlarning qiymatlari, masalan Uninstall).
function Get-RegistryEntries([string[]]$Paths, [switch]$Children) {
    foreach ($path in $Paths) {
        if (-not (Test-Path -LiteralPath $path)) { continue }
        if ($Children) {
            foreach ($key in @(Get-ChildItem -LiteralPath $path -ErrorAction SilentlyContinue)) {
                Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
            }
        } else { Get-ItemProperty -LiteralPath $path -ErrorAction SilentlyContinue }
    }
}

# Soxta faktlar PSCustomObject bo'lishi mumkin: yo'q xossa StrictMode'da xato bermasin.
function Get-Prop($Item, [string]$Name) {
    if ($null -eq $Item) { return $null }
    if ($Item -is [hashtable]) { if ($Item.ContainsKey($Name)) { return $Item[$Name] } else { return $null } }
    if ($Item.PSObject.Properties[$Name]) { return $Item.PSObject.Properties[$Name].Value }
    return $null
}

# Haqiqiy PC'dan faktlarni o'qiydi. Har bo'lim alohida: bittasi yiqilsa shu nom probeErrors'ga tushadi va skan to'liq emas deb belgilanadi.
function Get-LiveFacts {
    $facts = New-Facts
    # Ro'yxatdan o'tishda yozilgan nom bilan bir xil API (Node os.hostname()), 15 belgiga qisqarmaydi.
    $facts.hostname = [Net.Dns]::GetHostName()
    try { if (-not (Test-Elevated)) { Add-ProbeError $facts 'not-elevated' } } catch { Add-ProbeError $facts 'not-elevated' }
    if (Test-Wow64) { Add-ProbeError $facts '32-bit-process' }
    try { [Diagnostics.Process]::GetCurrentProcess().PriorityClass = [Diagnostics.ProcessPriorityClass]::BelowNormal } catch { }

    try {
        $all = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
        # Hech kim kirmagan PC'da Companion yurmaydi: "0 jarayon" o'lchov emas.
        if (@($all | Where-Object { $_.Name -eq 'explorer.exe' }).Count -eq 0) { Add-ProbeError $facts 'no-user-session' }
        $facts.processes = @($all |
            Where-Object { $_.Name -match $ElectronName -or $_.Name -match $WebView2Name } |
            ForEach-Object { @{ name = [string]$_.Name; path = [string]$_.ExecutablePath } })
    } catch { Add-ProbeError $facts 'processes' }

    $roots = @()
    try { $roots = @(Get-NetSchoolRoots $facts) } catch { Add-ProbeError $facts 'roots' }
    # apps/desktop qobig'ining userData papkasi (%APPDATA%\@netschool\desktop). Paketlovchisi yo'q, shuning uchun papkaning
    # o'zi iz sanaladi.
    try {
        $facts.shellDirs = @($roots | Where-Object { $_ -match '(?i)[\\/]@netschool$' -and (Test-Path -LiteralPath (Join-Path $_ 'desktop')) } |
            ForEach-Object { @{ name = 'desktop' } })
    } catch { Add-ProbeError $facts 'shell' }
    try {
        $found = @()
        foreach ($root in $roots) {
            foreach ($file in @(Get-Entries $facts 'files' $root -File -Depth 6)) {
                if ($file.Name -match $InterestingName) { $found += @{ name = $file.Name; path = $file.FullName } }
            }
        }
        $facts.files = $found
    } catch { Add-ProbeError $facts 'files' }

    try {
        $names = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run',
            'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run')
        foreach ($hive in @(Get-ChildItem -Path 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue)) {
            if ($hive.PSChildName -match '^S-1-5-21-[0-9-]+$') {
                $names += "Registry::HKEY_USERS\$($hive.PSChildName)\SOFTWARE\Microsoft\Windows\CurrentVersion\Run"
            }
        }
        $values = @()
        foreach ($entry in @(Get-RegistryEntries $names)) {
            foreach ($property in $entry.PSObject.Properties) {
                if ($property.Name -notmatch '^PS(Path|ParentPath|ChildName|Drive|Provider)$') {
                    $values += @{ name = [string]$property.Name; data = [string]$property.Value }
                }
            }
        }
        $facts.runValues = $values
    } catch { Add-ProbeError $facts 'run' }

    try {
        $names = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
            'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
            'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')
        foreach ($hive in @(Get-ChildItem -Path 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue)) {
            if ($hive.PSChildName -match '^S-1-5-21-[0-9-]+$') {
                $names += "Registry::HKEY_USERS\$($hive.PSChildName)\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
            }
        }
        $facts.uninstall = @(Get-RegistryEntries $names -Children | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -match '^NetSchool' } |
            ForEach-Object {
                @{
                    displayName = [string]$_.DisplayName
                    installLocation = [string]$(if ($_.PSObject.Properties['InstallLocation']) { $_.InstallLocation } else { '' })
                    uninstallString = [string]$(if ($_.PSObject.Properties['UninstallString']) { $_.UninstallString } else { '' })
                }
            })
    } catch { Add-ProbeError $facts 'uninstall' }

    try {
        $facts.services = @(Get-Service -ErrorAction Stop | Where-Object { $_.Name -eq $LegacyServiceName } | ForEach-Object { [string]$_.Name })
    } catch { Add-ProbeError $facts 'services' }

    try {
        $tasks = @()
        foreach ($task in @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -match '^NetSchool' -or $_.TaskPath -match '(?i)NetSchool' })) {
            $execute = ''
            foreach ($action in @($task.Actions)) { if ($action.PSObject.Properties['Execute']) { $execute += ' ' + $action.Execute } }
            $tasks += @{ name = [string]$task.TaskName; execute = $execute.Trim() }
        }
        $facts.tasks = $tasks
    } catch { Add-ProbeError $facts 'tasks' }

    try {
        $folders = @([Environment]::GetFolderPath('CommonStartMenu'), [Environment]::GetFolderPath('CommonStartup'),
            [Environment]::GetFolderPath('CommonDesktopDirectory'))
        foreach ($userDir in @(Get-ProfileDirs $facts)) {
            $folders += (Join-Path $userDir.FullName 'AppData\Roaming\Microsoft\Windows\Start Menu')
            $folders += (Join-Path $userDir.FullName 'Desktop')
        }
        $shell = New-Object -ComObject WScript.Shell
        $links = @()
        foreach ($folder in $folders) {
            if (-not $folder -or -not (Test-Path -LiteralPath $folder)) { continue }
            foreach ($link in @(Get-ChildItem -LiteralPath $folder -Filter 'NetSchool*.lnk' -Recurse -Depth 3 -Force -ErrorAction SilentlyContinue)) {
                $target = [string]$shell.CreateShortcut($link.FullName).TargetPath
                $links += @{ name = $link.Name; target = $target; startup = [bool]($link.FullName -match '(?i)\\Startup\\') }
            }
        }
        $facts.shortcuts = $links
    } catch { Add-ProbeError $facts 'shortcuts' }

    try {
        $dirs = @()
        $local = @($env:LOCALAPPDATA)
        foreach ($userDir in @(Get-ProfileDirs $facts)) { $local += (Join-Path $userDir.FullName 'AppData\Local') }
        foreach ($base in @($local | Sort-Object -Unique)) {
            foreach ($dir in @(Get-Entries $facts 'updater' $base)) {
                if ($dir.Name -match '(?i)^(netschool|@netschool).*-updater$|^netschool.*updater') { $dirs += @{ name = $dir.Name } }
            }
        }
        $facts.updaterDirs = $dirs
    } catch { Add-ProbeError $facts 'updater' }

    try {
        $spools = @()
        $bases = @($roots) + @(Get-Entries $facts 'recordings' $RecordingRoot | ForEach-Object { $_.FullName })
        foreach ($root in $bases) {
            foreach ($name in $RecordingNames) {
                $path = Join-Path $root $name
                if (Test-Path -LiteralPath $path) {
                    $bytes = 0
                    foreach ($file in @(Get-Entries $facts 'recordings' $path -File -Depth 4)) { $bytes += $file.Length }
                    $spools += @{ name = $name; bytes = [long]$bytes }
                }
            }
        }
        $facts.recordingDirs = $spools
    } catch { Add-ProbeError $facts 'recordings' }
    return $facts
}

# Buyruq matni NetSchool'ga tegishli va eski stekni ko'rsatadi (o'quvchining o'z Update.exe yoki electron'i emas).
function Test-LegacyCommand([string]$Text) { return [bool]($Text -match 'NetSchool' -and $Text -match $LegacyCommand) }

function Test-InNetSchoolDir([string]$Path) { return [bool]($Path -and ($Path -match $NetSchoolDir)) }

# Sof funksiya: faktlar -> hisobot. Hech narsani o'qimaydi, shuning uchun alohida sinaladi.
function ConvertTo-LegacyScan($Facts, [string]$ScanRole, [string]$Source) {
    $electron = 0
    foreach ($p in @($Facts.processes)) {
        $name = [string](Get-Prop $p 'name')
        $path = [string](Get-Prop $p 'path')
        if ($name -match $WebView2Name) {
            if (Test-InNetSchoolDir $path) { $electron++ }
        } elseif ($name -match $ElectronName) {
            # Boshqa dasturning Electron'i (o'quvchi o'zi o'rnatgan) hisoblanmaydi: faqat NetSchool katalogi yoki NetSchool nomi.
            if ((Test-InNetSchoolDir $path) -or $name -match '^NetSchool') { $electron++ }
        }
    }
    $webview = 0
    $companionFiles = 0
    $shellFiles = 0
    $updater = 0
    foreach ($f in @($Facts.files)) {
        $name = [string](Get-Prop $f 'name')
        if (-not (Test-InNetSchoolDir ([string](Get-Prop $f 'path')))) { continue }
        if ($name -match $WebView2Name) { $webview++ }
        elseif ($name -match '^(NetSchool Companion|electron)(\.exe)?$') { $companionFiles++ }
        elseif ($name -match '^(NetSchool Desktop.*|netschool-desktop.*)$|\.asar$') { $shellFiles++ }
        if ($name -match '^(Update\.exe|app-update\.yml)$') { $updater++ }
    }
    $updater += Get-Count $Facts.updaterDirs

    $uninstall = 0
    foreach ($u in @($Facts.uninstall)) {
        $name = [string](Get-Prop $u 'displayName')
        $detail = ([string](Get-Prop $u 'installLocation')) + ' ' + ([string](Get-Prop $u 'uninstallString'))
        if ($name -match $LegacyAppName -or ($name -match '^NetSchool' -and (Test-LegacyCommand $detail))) { $uninstall++ }
    }
    $autostart = 0
    foreach ($r in @($Facts.runValues)) {
        if (([string](Get-Prop $r 'name')) -match '^NetSchool (Companion|Desktop)' -or (Test-LegacyCommand ([string](Get-Prop $r 'data')))) { $autostart++ }
    }
    $desktopShell = 0
    foreach ($s in @($Facts.shortcuts)) {
        $leaf = (([string](Get-Prop $s 'target')) -split '[\\/]')[-1]
        if ($leaf -match $ElectronName) {
            if (Get-Prop $s 'startup') { $autostart++ }
            if ($ScanRole -eq 'Teacher') { $desktopShell++ }
        }
    }
    $tasks = 0
    foreach ($t in @($Facts.tasks)) {
        if (Test-LegacyCommand ([string](Get-Prop $t 'execute'))) { $tasks++ }
    }
    $service = @($Facts.services) -contains $LegacyServiceName
    $recBytes = [long]0
    foreach ($d in @($Facts.recordingDirs)) { $recBytes += [long](Get-Prop $d 'bytes') }

    if ($ScanRole -eq 'Teacher') { $desktopShell += $shellFiles }
    $desktopShell += Get-Count $Facts.shellDirs
    $companion = ($companionFiles -gt 0) -or ($shellFiles -gt 0) -or ($uninstall -gt 0)
    $legacy = ($electron -gt 0) -or $companion -or ($updater -gt 0) -or ($autostart -gt 0) -or $service -or ($tasks -gt 0) -or
        ($desktopShell -gt 0) -or ($webview -gt 0)
    $errors = @($Facts.probeErrors)
    return [ordered]@{
        schema = 'netschool-legacy-scan/1'
        scriptVersion = $ScriptVersion
        source = $Source
        role = $ScanRole
        hostname = [string]$Facts.hostname
        scannedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
        psVersion = $PSVersionTable.PSVersion.ToString()
        complete = ($errors.Count -eq 0)
        probeErrors = $errors
        legacy = $legacy
        found = [ordered]@{
            electronProcesses = $electron
            webView2InNetSchoolDirs = $webview
            companionInstalled = $companion
            updaterPresent = ($updater -gt 0)
            autostartPresent = ($autostart -gt 0)
            helperService = $service
            uninstallEntries = $uninstall
            scheduledTasks = $tasks
            desktopShell = $desktopShell
        }
        legacyRecordings = [ordered]@{ dirs = (Get-Count $Facts.recordingDirs); bytes = $recBytes }
    }
}

# JSON'ni ASCII qiladi: ASCII'dan tashqari belgilar \uXXXX bo'ladi (PowerShell 5.1 va 7 farqidan mustaqil).
function ConvertTo-AsciiJson($Value) {
    $json = $Value | ConvertTo-Json -Depth 6
    $builder = New-Object Text.StringBuilder
    foreach ($ch in $json.ToCharArray()) {
        if ([int]$ch -gt 126) { [void]$builder.AppendFormat('\u{0:x4}', [int]$ch) } else { [void]$builder.Append($ch) }
    }
    return $builder.ToString()
}

if ($FactsFile) {
    $raw = Get-Content -LiteralPath $FactsFile -Raw | ConvertFrom-Json
    $facts = New-Facts
    foreach ($key in @($facts.Keys)) {
        if ($raw.PSObject.Properties[$key]) { $facts[$key] = $raw.$key }
    }
    $source = 'fixture'
} else {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows kerak.' }
    $facts = Get-LiveFacts
    $source = 'system'
}
$scan = ConvertTo-LegacyScan $facts $Role $source
$text = ConvertTo-AsciiJson $scan
# CreateNew: mavjud faylni ustidan yozmaydi (oldingi PC natijasi aralashib ketmasin). .NET nisbiy yo'lni jarayon
# katalogidan hisoblaydi, shuning uchun avval PowerShell joyiga nisbatan to'liq yo'lga aylantiriladi.
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
$stream = [IO.File]::Open($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
try {
    $bytes = (New-Object Text.UTF8Encoding $false).GetBytes($text + "`n")
    $stream.Write($bytes, 0, $bytes.Length)
} finally { $stream.Dispose() }
if ($scan.legacy) { exit 1 }
if (-not $scan.complete) { exit 2 }
exit 0
