#Requires -Version 7.2
param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [switch]$Smoke,
    # F01: dars davomida haqiqiy PC'dagi jarayonlarni o'lchash (B03 yig'ilmasini qurmaydi). IT o'zi ishga tushiradi, faqat o'qiydi.
    [switch]$Lesson,
    [ValidateRange(1, 240)][int]$LessonMinutes = 60,
    [ValidateRange(1, 60)][int]$IntervalSeconds = 5,
    # D qarori 3: xizmat SYSTEM hisobida (NetSchoolStudent), UI esa foydalanuvchi sessiyasida (NetSchool.Student).
    [string[]]$ProcessName = @('NetSchoolStudent', 'NetSchool.Student')
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if (-not $IsWindows -or [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw "B03 o‘lchovi uchun Windows x64 kerak."
}
if ($Lesson) {
    # Har jarayon nomi bo'yicha barcha nusxalar jamlanadi. CPU: butun mashina quvvatiga nisbatan foiz (B03 bilan bir xil).
    $resultDir = (New-Item -ItemType Directory -Path $OutputDirectory -ErrorAction Stop).FullName
    $logical = (Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors).NumberOfLogicalProcessors
    $series = @{}
    foreach ($name in $ProcessName) { $series[$name] = [System.Collections.Generic.List[object]]::new() }
    $previous = @{}
    $tick = [System.Diagnostics.Stopwatch]::StartNew()
    $last = 0.0
    $total = [int](($LessonMinutes * 60) / $IntervalSeconds)
    for ($i = 0; $i -le $total; $i++) {
        $now = $tick.Elapsed.TotalSeconds
        foreach ($name in $ProcessName) {
            $found = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
            $cpu = 0.0
            foreach ($p in $found) { $cpu += $p.TotalProcessorTime.TotalSeconds }
            $ram = 0L
            foreach ($p in $found) { $ram += $p.WorkingSet64 }
            if ($previous.ContainsKey($name) -and $now -gt $last -and $cpu -ge $previous[$name]) {
                $series[$name].Add([pscustomobject]@{ cpu = (($cpu - $previous[$name]) / ($now - $last) / $logical * 100); ram = $ram; count = $found.Count })
            }
            $previous[$name] = $cpu
        }
        $last = $now
        if ($i -lt $total) { Start-Sleep -Seconds $IntervalSeconds }
    }
    $report = [ordered]@{ hostname = $env:COMPUTERNAME; logicalProcessors = $logical; intervalSeconds = $IntervalSeconds; lessonMinutes = $LessonMinutes; processes = [ordered]@{} }
    foreach ($name in $ProcessName) {
        $cpus = @($series[$name] | ForEach-Object { $_.cpu } | Sort-Object)
        if ($cpus.Count -eq 0) { throw "$name jarayoni o'lchov davomida topilmadi." }
        $rams = @($series[$name] | ForEach-Object { $_.ram })
        # p95: tartiblangan N qiymatning ceil(0.95 * N)-o'rindagi qiymati.
        $report.processes[$name] = [ordered]@{
            samples = $cpus.Count
            cpuAveragePercent = [math]::Round(($cpus | Measure-Object -Average).Average, 3)
            cpuP95Percent = [math]::Round($cpus[[math]::Ceiling(0.95 * $cpus.Count) - 1], 3)
            ramMaxBytes = ($rams | Measure-Object -Maximum).Maximum
            maxInstances = ($series[$name] | Measure-Object -Property count -Maximum).Maximum
        }
    }
    $report | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $resultDir "lesson-$($env:COMPUTERNAME).json")
    return
}
$serviceName = 'NetSchoolB03Idle'
if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
    throw "Mavjud $serviceName xizmatini almashtirib bo‘lmaydi."
}

$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$serviceProject = Join-Path $repo 'native/dotnet/NetSchool.Service/NetSchool.Service.csproj'
$sampler = Join-Path $PSScriptRoot 'ServiceIdle.cs'
$resultDir = (New-Item -ItemType Directory -Path $OutputDirectory -ErrorAction Stop).FullName
$buildRoot = Join-Path $env:ProgramFiles ('NetSchool-B03-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $buildRoot
$outsideLimits = @()

try {
    $revision = git -C $repo rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw "Sinov talqini topilmadi." }
    $sdk = dotnet --version
    $meterDir = Join-Path $buildRoot 'meter'
    dotnet publish $sampler -c Release --artifacts-path "$buildRoot/meter-build" -o $meterDir
    if ($LASTEXITCODE -ne 0) { throw "O‘lchagich yig‘ilmadi." }
    $meter = Join-Path $meterDir 'ServiceIdle.dll'
    dotnet $meter --self-test
    if ($LASTEXITCODE -ne 0) { throw "O‘lchagichning hisob testi o‘tmadi." }

    foreach ($profile in 'self-contained', 'native-aot') {
        $aot = ($profile -eq 'native-aot').ToString().ToLowerInvariant()
        $bin = Join-Path $buildRoot $profile
        dotnet publish $serviceProject -c Release -r win-x64 --self-contained true "-p:PublishAot=$aot" --artifacts-path "$buildRoot/build-$profile" -o $bin
        if ($LASTEXITCODE -ne 0) { throw "$profile yig‘ilmadi." }
        $exe = Join-Path $bin 'NetSchool.Service.exe'
        & $exe --self-check
        if ($LASTEXITCODE -ne 0) { throw "$profile mahalliy tekshiruvdan o‘tmadi." }

        # LocalService ga faqat ushbu yig‘ilmani o‘qish va bajarish huquqi kerak.
        sc.exe create $serviceName binPath= ('"' + $exe + '"') start= demand obj= 'NT AUTHORITY\LocalService'
        if ($LASTEXITCODE -ne 0) { throw "$serviceName yaratilmadi." }
        try {
            Start-Service -Name $serviceName
            $instance = Get-CimInstance Win32_Service -Filter "Name='$serviceName'"
            if ($instance.State -ne 'Running' -or $instance.ProcessId -le 0) { throw "Xizmat ishga tushmadi." }
            $runArgs = @($instance.ProcessId, $profile)
            if ($Smoke) { $runArgs += '--smoke' }
            # Qisqa sinovda o‘lchagichga boshqa yadro sonini berib, hisobotni Windows bilan solishtiramiz.
            $savedProcessorCount = $env:DOTNET_PROCESSOR_COUNT
            try {
                if ($Smoke) {
                    $machineProcessors = (Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors).NumberOfLogicalProcessors
                    $env:DOTNET_PROCESSOR_COUNT = if ($machineProcessors -eq 1) { '2' } else { '1' }
                }
                $raw = dotnet $meter @runArgs
                $code = $LASTEXITCODE
            }
            finally {
                if ($Smoke) { $env:DOTNET_PROCESSOR_COUNT = $savedProcessorCount }
            }
            if ($code -notin @(0, 1) -or -not $raw) { throw "$profile uchun o‘lchov olinmadi." }
            $after = Get-CimInstance Win32_Service -Filter "Name='$serviceName'"
            if ($after.State -ne 'Running' -or $after.ProcessId -ne $instance.ProcessId) { throw "Xizmat o‘lchov paytida almashdi." }
            $data = $raw | ConvertFrom-Json -AsHashtable
            if ($Smoke -and $data.logicalProcessors -ne $machineProcessors) {
                throw "O‘lchagich $($data.logicalProcessors) ta mantiqiy protsessor qaytardi, Windows $machineProcessors ta ko‘rsatdi."
            }
            $data.revision = $revision
            $data.dotnetSdk = $sdk
            $data.exeSha256 = (Get-FileHash $exe -Algorithm SHA256).Hash
            if (Test-Path "$bin/NetSchool.Service.dll") {
                $data.serviceDllSha256 = (Get-FileHash "$bin/NetSchool.Service.dll" -Algorithm SHA256).Hash
            }
            $data | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $resultDir "$profile.json")
            Write-Output "$profile — $($data.sampleCount) namuna, CPU p95 $($data.cpuP95MachinePercent)%, eng yuqori RAM $($data.peakWorkingSetBytes) bayt."
            if ($code -eq 1) { $outsideLimits += $profile }
        }
        finally {
            try { Stop-Service -Name $serviceName }
            finally {
                sc.exe delete $serviceName
                if ($LASTEXITCODE -ne 0) { throw "Sinov xizmati tozalanmadi." }
            }
        }
    }
}
finally {
    Remove-Item -LiteralPath $buildRoot -Recurse -Force
}
if ($outsideLimits.Count -gt 0) { throw "Limitdan oshgan talqinlar: $($outsideLimits -join ', ')" }
