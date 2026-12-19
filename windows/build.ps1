param(
    [string]$ProjectDirectory = (Split-Path -Parent $PSScriptRoot),
    [string]$OutputDirectory = (Join-Path $env:LOCALAPPDATA 'tlimer'),
    [string]$DatabaseSnapshot
)

$ErrorActionPreference = 'Stop'
$source = Join-Path $ProjectDirectory 'windows'
$database = Join-Path $OutputDirectory 'tlimer.sqlite3'
if ($DatabaseSnapshot -and (Test-Path -LiteralPath $database)) {
    throw 'A Windows tlimer database already exists. Build again without a snapshot to keep using it.'
}

$python = (& py.exe -3 -c 'import sqlite3, sys; assert sys.version_info >= (3,10); print(sys.executable)')
if ($LASTEXITCODE -ne 0 -or !$python -or !(Test-Path -LiteralPath $python -PathType Leaf)) {
    throw 'An installed Windows Python 3.10 or newer with SQLite is required.'
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$sdkVersion = '1.0.4314.35'
$cache = Join-Path $env:TEMP "tlimer-webview2-$sdkVersion"
$sdk = Join-Path $cache 'sdk'
$core = Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.Core.dll'
$forms = Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll'
$loader = Join-Path $sdk 'runtimes\win-x64\native\WebView2Loader.dll'
if (@($core, $forms, $loader) | Where-Object { !(Test-Path -LiteralPath $_ -PathType Leaf) }) {
    New-Item -ItemType Directory -Path $cache -Force | Out-Null
    $zip = Join-Path $cache 'webview2.zip'
    $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg"
    Invoke-WebRequest -Uri $url -UseBasicParsing -OutFile $zip -TimeoutSec 60
    Expand-Archive -LiteralPath $zip -DestinationPath $sdk -Force
}

$stage = Join-Path $env:TEMP ('tlimer-build-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    $icon = Join-Path $source 'tlimer.ico'
    $output = Join-Path $stage 'tlimer.exe'
    $compilerArgs = @(
        '/nologo', '/target:winexe', '/platform:x64', '/optimize+', "/out:$output", "/win32icon:$icon",
        '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll',
        "/r:$core", "/r:$forms", (Join-Path $source 'Tlimer.cs')
    )
    & $compiler @compilerArgs
    if ($LASTEXITCODE -ne 0) { throw 'The Windows launcher did not compile.' }

    foreach ($file in 'app.py', 'app.js', 'index.html', 'style.css', 'lime-clock.svg') {
        Copy-Item -LiteralPath (Join-Path $ProjectDirectory $file) -Destination $stage
    }
    Copy-Item -LiteralPath $core, $forms, $loader, $icon -Destination $stage
    Copy-Item -LiteralPath (Join-Path $sdk 'LICENSE.txt') -Destination (Join-Path $stage 'WebView2-LICENSE.txt')
    Set-Content -LiteralPath (Join-Path $stage 'python-path.txt') -Value $python -Encoding UTF8

    if ($DatabaseSnapshot) {
        $copy = Join-Path $stage 'tlimer.sqlite3'
        Copy-Item -LiteralPath $DatabaseSnapshot -Destination $copy
        Push-Location -LiteralPath $stage
        try {
            & $python -B -c "import app, sqlite3; db=sqlite3.connect('file:tlimer.sqlite3?mode=ro', uri=True); app.check_version(db); assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',); assert db.execute('PRAGMA foreign_key_check').fetchone() is None"
            if ($LASTEXITCODE -ne 0) { throw 'The supplied snapshot is not a healthy tlimer database.' }
        } finally {
            Pop-Location
        }
    }
    New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
    if ($DatabaseSnapshot) {
        [IO.File]::Copy((Join-Path $stage 'tlimer.sqlite3'), $database, $false)
    }
    Get-ChildItem -LiteralPath $stage -File | Where-Object { $_.Name -ne 'tlimer.sqlite3' } |
        Copy-Item -Destination $OutputDirectory -Force
    Write-Output (Join-Path $OutputDirectory 'tlimer.exe')
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
}
