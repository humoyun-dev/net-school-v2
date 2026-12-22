param(
    [string]$Dir = (Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'NetSchool\service\update'),
    [string]$Msiexec = (Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'),
    [int]$ConfirmSeconds = 180,
    [int]$BusySeconds = 30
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

function Save-Phase([string]$phase) {
    $plan.phase = $phase
    [IO.File]::WriteAllText("$planFile.tmp", (ConvertTo-Json -InputObject $plan -Compress))
    Move-Item -Force -LiteralPath "$planFile.tmp" -Destination $planFile
}

# msiexec chiqish kodi. 1618 (boshqa o'rnatish ketyapti): kutib qayta.
function Install-Package([long]$sequence, [string[]]$extra) {
    # Brauzer ochgan native host (o'quvchi sessiyasi) MSI katalogidagi fayllarni ushlab turadi: aks holda 3010.
    Get-Process -Name 'NetSchool.Service' -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -ne 0 } | Stop-Process -Force -ErrorAction SilentlyContinue
    $msi = Join-Path (Join-Path $Dir 'msi') "$sequence.msi"
    $arguments = @('/i', "`"$msi`"") + $extra + @('/qn', '/norestart')
    for ($attempt = 0; ; $attempt++) {
        $code = (Start-Process -FilePath $Msiexec -ArgumentList $arguments -Wait -PassThru).ExitCode
        if ($code -ne 1618 -or $attempt -ge 40) { return $code }
        Start-Sleep -Seconds $BusySeconds
    }
}

if (-not (Test-Path -LiteralPath $planFile)) { Stop-Driver }
$plan = [IO.File]::ReadAllText($planFile) | ConvertFrom-Json
if ("$($plan.sequence)" -notmatch '^[0-9]+$' -or "$($plan.previous)" -notmatch '^[0-9]+$') { Stop-Driver }

if ($plan.phase -eq 'install') {
    Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $aliveFile
    $code = Install-Package $plan.sequence @()
    if ($code -eq 1618) { exit 1 }
    if ($code -eq 3010) {
        # Fayllar qayta yonganda almashadi: tasdiq shundan keyin kutiladi (vazifa yonishda qayta ishlaydi).
        Save-Phase 'confirm'
        exit 0
    }
    if ($code -ne 0) {
        # Windows Installer o'zi qaytaradi: eski xizmat joyida.
        Save-Phase 'failed'
        Stop-Driver
    }
    Save-Phase 'confirm'
}
if ($plan.phase -eq 'confirm') {
    $until = (Get-Date).AddSeconds($ConfirmSeconds)
    do {
        if ((Test-Path -LiteralPath $aliveFile) -and [IO.File]::ReadAllText($aliveFile) -eq "$($plan.sequence)") {
            Save-Phase 'done'
            Stop-Driver
        }
        Start-Sleep -Seconds 1
    } while ((Get-Date) -lt $until)
    Save-Phase 'rollback'
}
if ($plan.phase -eq 'rollback') {
    # Bitta tranzaksiya: MSI yangi versiyani o'zi olib tashlaydi, shuning uchun xizmatsiz oraliq va `/x` amali yo'q.
    $code = Install-Package $plan.previous @('NETSCHOOLROLLBACK=1')
    if ($code -ne 0 -and $code -ne 3010) { exit 1 }
    Save-Phase 'rolled_back'
}
Stop-Driver
