#Requires -Version 5.1
# Alohida Windows x64 sinov profilida ishlating. Uchala SHA-256 ni reliz egasidan
# paketlardan mustaqil oling. PublisherSha256 barg sertifikatining DER baytlariga tegishli.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Teacher', 'Student')][string]$Role,
    [Parameter(Mandatory)][string]$Setup,
    [Parameter(Mandatory)][string]$Msi,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9A-Fa-f]{64}\z')][string]$PublisherSha256,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9A-Fa-f]{64}\z')][string]$SetupSha256,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9A-Fa-f]{64}\z')][string]$MsiSha256
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-SignedFile([IO.FileStream]$File, [string]$Digest, [string]$Publisher) {
    $hash = Get-FileHash -Algorithm SHA256 -InputStream $File
    if ($hash.Hash -ine $Digest) { throw "Fayl SHA-256 mos kelmadi: $($File.Name)" }
    $signature = Get-AuthenticodeSignature -LiteralPath $File.Name
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
        $null -eq $signature.SignerCertificate) {
        throw "Authenticode imzosi tasdiqlanmadi ($($signature.Status)): $($File.Name)"
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $leaf = [BitConverter]::ToString($sha.ComputeHash($signature.SignerCertificate.RawData)).Replace('-', '')
        if ($leaf -ine $Publisher) { throw "Noshir sertifikati mos kelmadi: $($File.Name)" }
    } finally { $sha.Dispose() }
}

function Invoke-VerifyOnly([string]$Exe) {
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $Exe
    $start.Arguments = '--verify-only'
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($Exe)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($start)
    try {
        $text = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "Setup --verify-only chiqish kodi: $($process.ExitCode)." }
        return $text
    } finally { $process.Dispose() }
}

function Assert-SetupReport([string]$Text, [string]$Name, [string]$Digest, [string]$Publisher) {
    $lines = @($Text -split '\r?\n' | Where-Object { $_.Length -gt 0 })
    if ($lines.Count -ne 4 -or $lines[0] -ine "MSI SHA-256: $Digest" -or
        $lines[1] -ine "Setup Authenticode: $Publisher" -or $lines[2] -ine "MSI Authenticode: $Publisher" -or
        !$lines[3].StartsWith("Tasdiqlandi: NetSchool $Name ", [StringComparison]::Ordinal)) {
        throw "Setup tasdig'idagi MSI xeshi, noshir yoki mahsulot mos kelmadi."
    }
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw "Windows x64 sinov muhiti kerak." }
$Role = if ($Role -eq 'Student') { 'Student' } else { 'Teacher' }

# Setup yonida tarqatma katalogidagi boshqa fayllar yuklanmasligi uchun uni ajratamiz.
# Tashqi MSI joyida tekshiriladi. Setup o'ziga joylangan MSI nusxasini tekshiradi.
$setupSource = (Get-Item -LiteralPath $Setup -Force).FullName
$msiFile = (Get-Item -LiteralPath $Msi -Force).FullName
$profileDir = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if (![IO.Path]::IsPathRooted($profileDir) -or $profileDir.StartsWith('\\')) { throw "Mahalliy sinov profili topilmadi." }
$stage = Join-Path $profileDir ('NetSchool-SignedCheck-' + [Guid]::NewGuid().ToString('N'))
$exe = Join-Path $stage "NetSchool-$Role-Setup.exe"
$setupLock = $msiLock = $null
$null = New-Item -ItemType Directory -Path $stage
try {
    [IO.File]::Copy($setupSource, $exe)
    # FileShare.Read tekshiruv va ishga tushirish orasida yozish yoki almashtirishni yopadi.
    $setupLock = [IO.File]::OpenRead($exe)
    $msiLock = [IO.File]::OpenRead($msiFile)
    Assert-SignedFile $setupLock $SetupSha256 $PublisherSha256
    Assert-SignedFile $msiLock $MsiSha256 $PublisherSha256
    $report = Invoke-VerifyOnly $exe
    Assert-SetupReport $report $Role $MsiSha256 $PublisherSha256
} finally {
    if ($null -ne $msiLock) { $msiLock.Dispose() }
    if ($null -ne $setupLock) { $setupLock.Dispose() }
    if ([IO.File]::Exists($exe)) { Remove-Item -LiteralPath $exe -Force }
    [IO.Directory]::Delete($stage)
}
Write-Output "NetSchool $Role tasdiqlandi. Setup SHA-256: $SetupSha256. MSI SHA-256: $MsiSha256. Noshir SHA-256: $PublisherSha256."
