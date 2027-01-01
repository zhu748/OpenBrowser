# Actual GUI/install/uninstall gate. Restricted to disposable Windows CI.
[CmdletBinding()]
param([Parameter(Mandatory)] [string] $OutputDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or -not $env:RUNNER_TEMP) {
    throw 'Native installer smoke test is only for a disposable GitHub Windows runner'
}

$artifact = Join-Path $OutputDirectory 'OpenBrowser-Migration-Preview-x64-Setup.exe'
$manifest = Get-Content -Raw -LiteralPath (Join-Path $OutputDirectory 'OpenBrowser-Migration-Preview-x64-Setup.json') | ConvertFrom-Json
if ($manifest.schema -ne 1 -or $manifest.architecture -ne 'windows-amd64' -or $manifest.signed -or $manifest.release -or
    (Get-FileHash -Algorithm SHA256 -LiteralPath $artifact).Hash.ToLowerInvariant() -ne $manifest.setupSha256) {
    throw 'Unsigned preview setup manifest/hash mismatch'
}
$artifact = (Get-Item -LiteralPath $artifact).FullName
$install = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\OpenBrowser-Migration-Preview'
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenBrowser-Migration-Preview'
if ((Test-Path -LiteralPath $install) -or (Test-Path -LiteralPath $reg)) {
    throw 'Expected a fresh disposable runner; refusing to touch a pre-existing preview'
}
$root = Join-Path $env:RUNNER_TEMP ('preview-install-smoke-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$oldAppData = $env:APPDATA
$env:APPDATA = Join-Path $root 'Roaming'
$legacyData = Join-Path $env:APPDATA 'OpenBrowser'
$previewData = Join-Path $env:APPDATA 'OpenBrowser-Migration-Preview'
$legacyProgram = Join-Path $root 'Existing Legacy OpenBrowser'
$null = New-Item -ItemType Directory -Path $legacyData,$legacyProgram -Force
$legacyConfigSentinel = Join-Path $legacyData 'private-data.fixture'
$legacyAppSentinel = Join-Path $legacyProgram 'OpenBrowser.exe'
[IO.File]::WriteAllText($legacyConfigSentinel, 'synthetic legacy profile data')
[IO.File]::WriteAllText($legacyAppSentinel, 'synthetic legacy program bytes')
$legacyConfigHash = (Get-FileHash -LiteralPath $legacyConfigSentinel).Hash
$legacyAppHash = (Get-FileHash -LiteralPath $legacyAppSentinel).Hash
$previewProcess = $null

function Invoke-Setup([string] $Arguments, [bool] $ShouldSucceed) {
    $p = Start-Process -FilePath $artifact -ArgumentList $Arguments -PassThru
    try {
        if (-not $p.WaitForExit(60000)) { throw "Installer did not finish: $Arguments" }
        if (($p.ExitCode -eq 0) -ne $ShouldSucceed) { throw "Installer exit code $($p.ExitCode): $Arguments" }
    } finally { $p.Dispose() }
}
function Assert-LegacyUnchanged {
    if ((Get-FileHash -LiteralPath $legacyAppSentinel).Hash -ne $legacyAppHash -or
        (Get-FileHash -LiteralPath $legacyConfigSentinel).Hash -ne $legacyConfigHash -or
        @(Get-ChildItem -LiteralPath $legacyProgram -Force).Count -ne 1 -or
        @(Get-ChildItem -LiteralPath $legacyData -Force).Count -ne 1) {
        throw 'Legacy program/data sentinel changed'
    }
}

try {
    # Refuse an explicit /D targeting the inert neighboring legacy app.
    Invoke-Setup "/S /D=$legacyProgram" $false
    Assert-LegacyUnchanged
    if (Test-Path -LiteralPath $reg) { throw 'Refused installer registered an app' }

    # Refuse even an existing directory with the exact preview name.
    $null = New-Item -ItemType Directory -Path $install -Force
    $existing = Join-Path $install 'existing.fixture'
    [IO.File]::WriteAllText($existing, 'do not overwrite')
    Invoke-Setup "/S /D=$install" $false
    if ([IO.File]::ReadAllText($existing) -cne 'do not overwrite' -or
        @(Get-ChildItem -LiteralPath $install -Force).Count -ne 1 -or (Test-Path -LiteralPath $reg)) {
        throw 'Existing preview directory was modified'
    }
    [IO.File]::Delete($existing)
    [IO.Directory]::Delete($install, $false)

    Invoke-Setup "/S /D=$install" $true
    $exe = Join-Path $install 'OpenBrowser-preview.exe'
    $uninstaller = Join-Path $install 'Uninstall-preview.exe'
    $marker = Join-Path $install '.openbrowser-preview-owner'
    if ((Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant() -ne $manifest.inputSha256 -or
        -not (Test-Path -LiteralPath $uninstaller -PathType Leaf) -or
        -not (Test-Path -LiteralPath $marker -PathType Leaf) -or
        @(Get-ChildItem -LiteralPath $install -Force).Count -ne 3) { throw 'Installed payload mismatch or unexpected bundled content' }
    $entry = Get-ItemProperty -LiteralPath $reg
    if ($entry.InstallLocation -ne $install -or $entry.PreviewPayloadSHA256 -ne $manifest.inputSha256 -or
        $entry.UninstallString -ne ('"' + $uninstaller + '"')) { throw 'Registration mismatch' }

    # A second attempt must not overwrite even the same build.
    Invoke-Setup "/S /D=$install" $false
    if ((Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant() -ne $manifest.inputSha256) { throw 'Reinstall altered preview' }

    # A copied/unusual NSIS uninstaller invocation must not redirect removal
    # into another app. The inert fixture contains no real user program/data.
    $wrongUninstall = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$legacyProgram" -Wait -PassThru
    try { if ($wrongUninstall.ExitCode -eq 0) { throw 'Uninstaller accepted a redirected target' } } finally { $wrongUninstall.Dispose() }
    Assert-LegacyUnchanged
    if ((Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant() -ne $manifest.inputSha256) { throw 'Redirected uninstall altered preview' }

    $previewProcess = Start-Process -FilePath $exe -PassThru -WorkingDirectory $install
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 500
        $previewProcess.Refresh()
        if ($previewProcess.HasExited) { throw 'Installed preview exited before presenting a window' }
    } until (($previewProcess.MainWindowHandle -ne 0 -and $previewProcess.MainWindowTitle -like '*OpenBrowser*') -or [DateTime]::UtcNow -ge $deadline)
    if ($previewProcess.MainWindowHandle -eq 0 -or $previewProcess.MainWindowTitle -notlike '*OpenBrowser*') {
        throw 'Installed executable did not present a native preview window'
    }
    if (-not $previewProcess.CloseMainWindow() -or -not $previewProcess.WaitForExit(30000) -or $previewProcess.ExitCode -ne 0) {
        throw 'Installed preview did not close normally'
    }

    # Add only synthetic profile-preservation bytes in the disposable config
    # root after closing the app, and an unknown user file in the install root.
    $fixtureDir = Join-Path $previewData 'profiles\installer-smoke-fixture'
    $null = New-Item -ItemType Directory -Path $fixtureDir -Force
    $previewFixture = Join-Path $fixtureDir 'owned-profile-data.fixture'
    $unknownFile = Join-Path $install 'user-note.fixture'
    [IO.File]::WriteAllText($previewFixture, 'synthetic preview profile data')
    [IO.File]::WriteAllText($unknownFile, 'retain even in program directory')
    $fixtureHash = (Get-FileHash -LiteralPath $previewFixture).Hash
    $unknownHash = (Get-FileHash -LiteralPath $unknownFile).Hash

    # NSIS relaunches its uninstaller in a temporary process. -Wait waits
    # for that process tree on Windows; verify actual final state, not only
    # the original wrapper's exit status. Never use _?= for normal removal.
    $u = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
    try { if ($u.ExitCode -ne 0) { throw "Uninstaller exit $($u.ExitCode)" } } finally { $u.Dispose() }
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        if (-not ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $uninstaller) -or
            (Test-Path -LiteralPath $marker) -or (Test-Path -LiteralPath $reg))) { break }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $uninstaller) -or
        (Test-Path -LiteralPath $marker) -or (Test-Path -LiteralPath $reg)) { throw 'Incomplete preview uninstall' }
    if ((Get-FileHash -LiteralPath $previewFixture).Hash -ne $fixtureHash -or
        (Get-FileHash -LiteralPath $unknownFile).Hash -ne $unknownHash -or
        @(Get-ChildItem -LiteralPath $install -Force).Count -ne 1) { throw 'Uninstall deleted or modified preserved data' }
    Assert-LegacyUnchanged

    # Remove only the smoke test's known orphan note and empty program leaf.
    # Preserve synthetic config and log evidence for the ephemeral runner.
    [IO.File]::Delete($unknownFile)
    [IO.Directory]::Delete($install, $false)
    Write-Host 'PASS: Windows install, verified executable, native window/close, silent uninstall, legacy/preview preservation.'
} finally {
    $env:APPDATA = $oldAppData
    if ($previewProcess) {
        if (-not $previewProcess.HasExited) { $null = $previewProcess.CloseMainWindow() }
        $previewProcess.Dispose()
    }
}
