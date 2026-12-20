# Imzosiz laboratoriya paketida ikkala WinVerifyTrust tekshiruvi ham bajarilishi kerak.
param(
    [Parameter(Mandatory)][string]$Packages,
    [ValidateSet('Teacher', 'Student')][string]$Role = 'Teacher'
)
$ErrorActionPreference = 'Stop'
$Role = if ($Role -eq 'Student') { 'Student' } else { 'Teacher' }
$m = Get-Content "$Packages/current/manifest.json" -Raw | ConvertFrom-Json -AsHashtable
$hash = $m.artifacts["NetSchool-$Role.msi"]
if ($hash -notmatch '^[a-f0-9]{64}$') { throw "Rol uchun MSI xeshi yo‘q." }
$arp = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$($m.productCode)"
if ($Role -eq 'Student') {
    $app = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'NetSchool Student'
    $registration = "HKLM:\$arp"
    $stageRoot = [Environment]::GetFolderPath('CommonApplicationData')
} else {
    $app = Join-Path $env:LOCALAPPDATA 'Programs\NetSchool Teacher'
    $registration = "HKCU:\$arp"
    $stageRoot = [Environment]::GetFolderPath('LocalApplicationData')
}
if ((Test-Path -LiteralPath $app) -or (Test-Path -LiteralPath $registration)) { throw "Bo‘sh profil kerak." }
function Stages {
    @(Get-ChildItem -LiteralPath $stageRoot -Directory -Filter 'NetSchool-Setup-*' | Sort-Object Name).FullName -join '|'
}
$before = Stages
$work = New-TemporaryFile
$err = New-TemporaryFile
try {
    $p = Start-Process -FilePath "$Packages/bootstrap/NetSchool-$Role-Setup.exe" -ArgumentList '--verify-only' -Wait -PassThru `
        -RedirectStandardOutput $work.FullName -RedirectStandardError $err.FullName
    $out = Get-Content -Raw -LiteralPath $work.FullName
    $errors = Get-Content -Raw -LiteralPath $err.FullName
    Write-Output "$out$errors"
    if ($p.ExitCode -ne 3 -or $out -notmatch "MSI SHA-256: $hash" -or
        $errors -notmatch "Setup Authenticode: WinVerifyTrust 0x800B0100" -or
        $errors -notmatch "MSI Authenticode: WinVerifyTrust 0x800B0100") {
        throw "Imzosiz fayllar bo‘yicha kutilgan Authenticode natijasi olinmadi."
    }
    if ($before -ne (Stages) -or (Test-Path -LiteralPath $app) -or (Test-Path -LiteralPath $registration)) {
        throw "Tekshiruvdan keyin MSI qaydi, ilova yoki vaqtinchalik katalog qoldi."
    }
} finally {
    Remove-Item -LiteralPath $work.FullName, $err.FullName
}
