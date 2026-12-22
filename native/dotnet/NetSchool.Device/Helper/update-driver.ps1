param(
    [string]$Dir = (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'NetSchool\service\update'),
    [string]$Msiexec = (Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'),
    [int]$ConfirmSeconds = 180,
    [int]$BusySeconds = 30,
    [string]$BootFile = ''  # sinov uchun; bo'sh bo'lsa yuklanish vaqti WMI'dan
)
# NetSchool o'zini yangilash drayveri (SYSTEM, Task Scheduler: hozir va har yonishda). Holat faqat plan.json da:
# har bosqich elektr uzilishidan keyin qayta bajarilishi xavfsiz. Matn o'zgarmas, buyruqqa faqat raqam qo'shiladi.
$ErrorActionPreference = 'Stop'
$planFile = Join-Path $Dir 'plan.json'
$aliveFile = Join-Path $Dir 'alive'

function Stop-Driver {
    try { Unregister-ScheduledTask -TaskName 'NetSchoolUpdate' -Confirm:$false } catch { }
    exit 0
}

# O'chirish (uninstall) reja faylini oladi: shundan keyin hech narsa o'rnatilmaydi va reja qayta yozilmaydi.
function Assert-Plan {
    if (-not (Test-Path -LiteralPath $planFile)) { Stop-Driver }
}

# Xizmat (yoki antivirus) faylni ochib turgan bo'lsa almashtirish bir lahza yiqiladi: bosqich saqlanmasdan o'lmaymiz. Urinishlar
# orasida `Assert-Plan` yo'q: `Move-Item -Force` eskisini o'chirib bo'lgach yiqilishi mumkin; o'chirish (uninstall) esa rejani
# o'chirishdan oldin vazifani to'xtatadi.
function Save-Phase([string]$phase) {
    Assert-Plan
    $plan.phase = $phase
    $text = ConvertTo-Json -InputObject $plan -Compress
    for ($try = 1; ; $try++) {
        try {
            [IO.File]::WriteAllText("$planFile.tmp", $text)
            Move-Item -Force -LiteralPath "$planFile.tmp" -Destination $planFile
            return
        } catch {
            if ($try -ge 20) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
}

# Oxirgi yuklanish vaqti (Unix sekund). Yonishda WMI hali tayyor bo'lmasligi mumkin: bir necha urinish. $null: o'qilmadi.
function Read-Boot {
    for ($try = 1; $try -le 5; $try++) {
        try {
            $text = if ($BootFile) { [IO.File]::ReadAllText($BootFile) }
                else { "$(([DateTimeOffset](Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToUnixTimeSeconds())" }
            if ($text -match '^[0-9]+$') { return [long]$text }
        } catch { }
        Start-Sleep -Seconds $BusySeconds
    }
    return $null
}

# 3010: reja shu yuklanishni eslab qoladi va keyingisini kutadi (vazifa o'chirilmaydi).
function Wait-Reboot([string]$phase) {
    $plan | Add-Member -Force -NotePropertyName boot -NotePropertyValue (Read-Boot)
    Save-Phase $phase
    exit 0
}

# msiexec chiqish kodi. 1618 (boshqa o'rnatish ketyapti): kutib qayta.
function Install-Package([long]$sequence, [string[]]$extra) {
    # Brauzer ochgan native host (o'quvchi sessiyasi) MSI katalogidagi fayllarni ushlab turadi: aks holda 3010.
    Get-Process -Name 'NetSchool.Service' -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -ne 0 } | Stop-Process -Force -ErrorAction SilentlyContinue
    $msi = Join-Path (Join-Path $Dir 'msi') "$sequence.msi"
    $arguments = @('/i', "`"$msi`"") + $extra + @('/qn', '/norestart')
    for ($attempt = 0; ; $attempt++) {
        Assert-Plan
        $code = (Start-Process -FilePath $Msiexec -ArgumentList $arguments -Wait -PassThru).ExitCode
        if ($code -ne 1618 -or $attempt -ge 40) { return $code }
        Start-Sleep -Seconds $BusySeconds
    }
}

Assert-Plan
$plan = [IO.File]::ReadAllText($planFile) | ConvertFrom-Json
if ("$($plan.sequence)" -notmatch '^[0-9]+$' -or "$($plan.previous)" -notmatch '^[0-9]+$') { Stop-Driver }

# 3010 dan keyin (`reboot`; qaytishda `rollback` + `boot`) vazifa ishga tushgani qayta yuklash bo'ldi degani emas: tez ishga
# tushirishda yonish triggeri yuklanishsiz ham ishlashi mumkin. Faqat yuklanish vaqti o'zgarsa davom etiladi; Windows soat
# to'g'rilanganda uni ham suradi, shuning uchun 60 s dan ko'proq keyinga siljishi kerak.
if ($plan.phase -eq 'reboot' -or $plan.PSObject.Properties['boot']) {
    if ("$($plan.boot)" -notmatch '^[0-9]+$') { Wait-Reboot $plan.phase }
    if (-not ((Read-Boot) -gt [long]$plan.boot + 60)) { exit 0 }
    $plan.PSObject.Properties.Remove('boot')
    if ($plan.phase -eq 'reboot') {
        # Qayta yuklashdan oldin yozilgan tasdiq yangi fayllarniki emas.
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $aliveFile
        $plan.phase = 'confirm'
    }
    Save-Phase $plan.phase
}
if ($plan.phase -eq 'install') {
    Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $aliveFile
    $code = Install-Package $plan.sequence @()
    if ($code -eq 1618) { exit 1 }
    if ($code -eq 3010) {
        # Fayllar qayta yonganda almashadi: tasdiq shundan keyin kutiladi. Ungacha xizmat natijani hal qilmaydi va N−1
        # paketini o'chirmaydi.
        Wait-Reboot 'reboot'
    }
    # Boshqa har qanday xatoda ham qaytish: eski xizmat joyida bo'lsa u hech narsa o'zgartirmaydi, elektr uzilgan
    # yangilashdan keyin esa eski xizmat allaqachon olingan bo'lishi mumkin.
    if ($code -ne 0) { Save-Phase 'rollback' } else { Save-Phase 'confirm' }
}
if ($plan.phase -eq 'confirm') {
    $until = (Get-Date).AddSeconds($ConfirmSeconds)
    do {
        # `alive` yozilayotgan lahzada o'qish yiqilsa keyingi soniyada qayta o'qiladi.
        $alive = $null
        try { $alive = [IO.File]::ReadAllText($aliveFile) } catch { }
        if ($alive -eq "$($plan.sequence)") {
            Save-Phase 'done'
            Stop-Driver
        }
        Start-Sleep -Seconds 1
        Assert-Plan
    } while ((Get-Date) -lt $until)
    Save-Phase 'rollback'
}
if ($plan.phase -eq 'rollback') {
    # Bitta tranzaksiya: MSI yangi versiyani o'zi olib tashlaydi, shuning uchun xizmatsiz oraliq va `/x` amali yo'q.
    # Vaqtincha band fayl yoki xizmat uchun shu yurishda bir necha marta; bo'lmasa vazifa qoladi va yonishda qayta uriniladi.
    for ($try = 1; ; $try++) {
        $code = Install-Package $plan.previous @('NETSCHOOLROLLBACK=1')
        if ($code -eq 0 -or $code -eq 3010) { break }
        if ($try -ge 5) { exit 1 }
        Start-Sleep -Seconds $BusySeconds
    }
    # 3010: N−1 fayllari qayta yonganda almashadi. Reja `rollback` da qoladi; yangi yuklanishda shu buyruq qayta beriladi
    # (N−1 o'rnatilgan, o'zgarish yo'q) va 0 bilan yakunlanadi.
    if ($code -eq 3010) { Wait-Reboot 'rollback' }
    Save-Phase 'rolled_back'
}
Stop-Driver
