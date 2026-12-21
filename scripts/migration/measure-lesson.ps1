# F01: dars davomida talaba PC'dagi jarayonlarning CPU va RAM sarfi. Faqat o'qiydi; IT o'z vositasi (GPO yoki qo'lda) bilan ishga tushiradi.
# Windows PowerShell 5.1 da ishlaydi (PC'larga pwsh 7 o'rnatish shart emas). SYSTEM hisobidagi xizmat jarayonini o'qish uchun
# administrator sifatida ishga tushiring. D qarori 3: xizmat NetSchoolStudent (SYSTEM), oyna NetSchool.Student (foydalanuvchi sessiyasi).
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [ValidateRange(1, 240)][int]$LessonMinutes = 60,
    [ValidateRange(1, 60)][int]$IntervalSeconds = 5,
    [string[]]$ProcessName = @('NetSchoolStudent', 'NetSchool.Student')
)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion -lt [version]'5.1') { throw "PowerShell 5.1 yoki yangisi kerak, topildi: $($PSVersionTable.PSVersion)." }
if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) { throw 'Bu o`lchov faqat Windows PC uchun.' }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Administrator sifatida ishga tushiring: SYSTEM hisobidagi jarayonlarning CPU vaqti boshqacha o'qilmaydi."
}

# Barcha protsessor guruhlaridagi mantiqiy protsessorlar yig'indisi: ServiceIdle.cs dagi GetActiveProcessorCount(ALL_PROCESSOR_GROUPS)
# bilan bir xil son, shuning uchun CPU foizi B03 bilan solishtiriladi (butun mashina quvvatiga nisbatan).
$logical = [int](Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors).NumberOfLogicalProcessors
$resultDir = (New-Item -ItemType Directory -Path $OutputDirectory -ErrorAction Stop).FullName
$resultPath = Join-Path $resultDir ("lesson-" + $env:COMPUTERNAME + ".json")

$series = @{}
$previous = @{}
foreach ($name in $ProcessName) {
    $series[$name] = @{ cpu = New-Object System.Collections.Generic.List[double]; ram = New-Object System.Collections.Generic.List[long];
        absent = 0; unreadable = 0; restarted = 0; maxInstances = 0 }
}

function Save-Report([bool]$Complete) {
    $report = [ordered]@{ hostname = $env:COMPUTERNAME; logicalProcessors = $logical; intervalSeconds = $IntervalSeconds
        lessonMinutes = $LessonMinutes; complete = $Complete; processes = [ordered]@{} }
    foreach ($name in $ProcessName) {
        $item = $series[$name]
        $cpus = @($item.cpu | Sort-Object)
        $entry = [ordered]@{ samples = $cpus.Count; absentSamples = $item.absent; unreadableSamples = $item.unreadable
            restartedSamples = $item.restarted; maxInstances = $item.maxInstances; cpuAveragePercent = $null; cpuP95Percent = $null; ramMaxBytes = $null }
        if ($cpus.Count -gt 0) {
            $entry.cpuAveragePercent = [math]::Round(($cpus | Measure-Object -Average).Average, 3)
            # p95: tartiblangan N qiymatning ceil(0.95 * N)-o'rindagi qiymati.
            $entry.cpuP95Percent = [math]::Round($cpus[[math]::Ceiling(0.95 * $cpus.Count) - 1], 3)
            $entry.ramMaxBytes = ($item.ram | Measure-Object -Maximum).Maximum
        }
        $report.processes[$name] = $entry
    }
    # BOMsiz UTF-8 (5.1 dagi Set-Content -Encoding utf8 BOM qo'shadi). Vaqtinchalik fayl orqali: yarim yozilgan JSON qolmaydi.
    $temp = "$resultPath.tmp"
    [System.IO.File]::WriteAllText($temp, ($report | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $temp -Destination $resultPath -Force
}

$total = [int](($LessonMinutes * 60) / $IntervalSeconds)
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$last = 0.0
$flushed = 0.0
$complete = $false
try {
    for ($i = 0; $i -le $total; $i++) {
        $now = $clock.Elapsed.TotalSeconds
        foreach ($name in $ProcessName) {
            $item = $series[$name]
            $found = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
            if ($found.Count -eq 0) { $item.absent++; $previous.Remove($name); continue }  # jarayon yo'q: 0 % emas, alohida sanaladi
            $cpu = 0.0
            $ram = 0L
            try {
                foreach ($p in $found) { $cpu += $p.TotalProcessorTime.TotalSeconds; $ram += $p.WorkingSet64 }
            } catch {
                # Jarayon namuna o'rtasida tugagan yoki huquq yetmaydi.
                $item.unreadable++; $previous.Remove($name); continue
            }
            if ($found.Count -gt $item.maxInstances) { $item.maxInstances = $found.Count }
            if ($previous.ContainsKey($name) -and $now -gt $last) {
                if ($cpu -ge $previous[$name]) {
                    $item.cpu.Add(($cpu - $previous[$name]) / ($now - $last) / $logical * 100)
                    $item.ram.Add($ram)
                } else { $item.restarted++ }  # CPU vaqti kamaydi: jarayon qayta ishga tushgan
            }
            $previous[$name] = $cpu
        }
        $last = $now
        if ($now - $flushed -ge 60) { Save-Report $false; $flushed = $now }
        if ($i -lt $total) { Start-Sleep -Seconds $IntervalSeconds }
    }
    $complete = $true
} finally {
    Save-Report $complete  # to'xtatilgan yoki yiqilgan o'lchov ham `complete: false` bilan saqlanadi
}
$report = Get-Content -Raw -LiteralPath $resultPath | ConvertFrom-Json
foreach ($name in $ProcessName) {
    if ($report.processes.$name.samples -eq 0) { throw "$name uchun yaroqli namuna olinmadi (absent $($report.processes.$name.absentSamples), unreadable $($report.processes.$name.unreadableSamples))." }
}
