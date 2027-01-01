# Copy to C:\OpenBrowserPerf\run.ps1 inside pre-provisioned disposable Windows guest.
# Register *on demand*, no trigger, with synthetic local interactive user.
$ErrorActionPreference='Stop'
$base='C:\OpenBrowserPerf'
$script=Join-Path $base 'preview\desktop\frontend\scripts\native_perf\benchmark.py'
$python=Join-Path $base 'venv\Scripts\python.exe'
if (Test-Path (Join-Path $base 'result')) { throw 'Guest result folder already exists' }
& $python $script (Join-Path $base 'legacy\Browserapp') (Join-Path $base 'bin\OpenBrowser-preview.exe') (Join-Path $base 'bin\visual-fixture.exe') (Join-Path $base 'result') --pairs 3 --viewport 1448x960 --isolated-egress-blocked
exit $LASTEXITCODE
