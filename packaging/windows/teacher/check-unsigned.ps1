# Imzosiz laboratoriya paketida ikkala WinVerifyTrust tekshiruvi ham bajarilishi kerak.
param([Parameter(Mandatory)][string]$Packages)
$ErrorActionPreference = 'Stop'
$m = Get-Content "$Packages/current/manifest.json" -Raw | ConvertFrom-Json -AsHashtable
$hash = $m.artifacts['NetSchool-Teacher.msi']
$app = Join-Path $env:LOCALAPPDATA 'Programs\NetSchool Teacher'
$registration = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$($m.productCode)"
if ((Test-Path -LiteralPath $app) -or (Test-Path -LiteralPath $registration)) { throw "Bo‘sh profil kerak." }
function Stages {
    @(Get-ChildItem -LiteralPath $env:LOCALAPPDATA -Directory -Filter 'NetSchool-Setup-*' | Sort-Object Name).FullName -join '|'
}
$before = Stages
$work = New-TemporaryFile
$err = New-TemporaryFile
try {
    $p = Start-Process -FilePath "$Packages/bootstrap/NetSchool-Teacher-Setup.exe" -ArgumentList '--verify-only' -Wait -PassThru `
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
