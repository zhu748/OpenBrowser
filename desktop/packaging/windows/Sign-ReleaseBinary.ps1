# Fail-closed Windows Authenticode signing helper for official releases.
# Never creates self-signed certificates, never weakens verification, and never
# logs certificate material or passwords.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $InputFile,
    [string] $OutputManifest,
    [string] $TimestampUrl = 'http://timestamp.digicert.com',
    [string] $Thumbprint
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$target = Get-Item -LiteralPath $InputFile
if ($target.PSIsContainer -or (($target.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
    throw 'InputFile must be an ordinary non-reparse file'
}
if ($TimestampUrl -notmatch '^https?://') {
    throw 'TimestampUrl must use http:// or https://'
}

# Locate official Windows SDK signtool.exe.
$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $signtool) {
    $kitsRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    if (Test-Path -LiteralPath $kitsRoot -PathType Container) {
        $signtool = Get-ChildItem -LiteralPath $kitsRoot -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } |
            Sort-Object FullName -Descending |
            Select-Object -ExpandProperty FullName -First 1
    }
}
if (-not $signtool -or -not (Test-Path -LiteralPath $signtool -PathType Leaf)) {
    throw 'signtool.exe not found; install Windows SDK Signing Tools (fail-closed)'
}

$pfxPath = $null
try {
    if ($Thumbprint) {
        if ($Thumbprint -notmatch '^[a-fA-F0-9]{40}$') {
            throw 'Thumbprint must be a 40-hex SHA-1 certificate thumbprint'
        }
        & $signtool sign /sha1 $Thumbprint /fd SHA256 /tr $TimestampUrl /td SHA256 $target.FullName
        if ($LASTEXITCODE -ne 0) { throw "signtool sign failed with exit code $LASTEXITCODE" }
    } else {
        $pfxB64 = $env:WINDOWS_CERT_PFX_BASE64
        $pfxPwd = $env:WINDOWS_CERT_PASSWORD
        if ([string]::IsNullOrWhiteSpace($pfxB64) -or [string]::IsNullOrEmpty($pfxPwd)) {
            [Console]::Error.WriteLine('MISSING_SIGNING_CREDENTIALS: set WINDOWS_CERT_PFX_BASE64 and WINDOWS_CERT_PASSWORD (or pass -Thumbprint). Refusing to emit an unsigned or self-signed release binary.')
            exit 2
        }
        $pfxDir = if ($env:RUNNER_TEMP -and (Test-Path -LiteralPath $env:RUNNER_TEMP -PathType Container)) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
        $pfxPath = Join-Path $pfxDir ('ob-codesign-' + [guid]::NewGuid().ToString('N') + '.pfx')
        [IO.File]::WriteAllBytes($pfxPath, [Convert]::FromBase64String($pfxB64))
        & $signtool sign /f $pfxPath /p $pfxPwd /fd SHA256 /tr $TimestampUrl /td SHA256 $target.FullName
        if ($LASTEXITCODE -ne 0) { throw "signtool sign failed with exit code $LASTEXITCODE" }
    }

    & $signtool verify /pa /all /v $target.FullName
    if ($LASTEXITCODE -ne 0) { throw "signtool verify /pa /all failed with exit code $LASTEXITCODE" }

    $sig = Get-AuthenticodeSignature -LiteralPath $target.FullName
    if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or -not $sig.TimeStamperCertificate) {
        throw "Authenticode signature validation failed: status=$($sig.Status)"
    }
    $sha = (Get-FileHash -LiteralPath $target.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($OutputManifest) {
        $record = [ordered]@{
            schema = 1
            file = $target.Name
            sha256 = $sha
            status = [string]$sig.Status
            subject = $sig.SignerCertificate.Subject
            thumbprint = $sig.SignerCertificate.Thumbprint
            timestamped = $true
            signed = $true
        }
        $record | ConvertTo-Json | Set-Content -Encoding utf8NoBOM -LiteralPath $OutputManifest
    }
    Write-Host "Signed and verified: $($target.Name) (sha256=$sha, status=$($sig.Status))"
} finally {
    if ($pfxPath -and (Test-Path -LiteralPath $pfxPath -PathType Leaf)) {
        [IO.File]::Delete($pfxPath)
    }
}
