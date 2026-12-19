# Builds the Windows installer and the portable exe into tauri/dist/.
#   My-TV_<version>_x64-setup.exe      (NSIS installer, per-user, no admin rights)
#   My-TV_<version>_x64-portable.exe   (the app itself: no install, no extra files)
# Needs: Rust (MSVC), `cargo install tauri-cli --version "^2" --locked`.
$ErrorActionPreference = 'Stop'
$tauri = Resolve-Path (Join-Path $PSScriptRoot '..')
$conf = Get-Content (Join-Path $tauri 'app/tauri.conf.json') -Raw | ConvertFrom-Json
$version = $conf.version
$dist = Join-Path $tauri 'dist'
Remove-Item $dist -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $dist | Out-Null

Push-Location (Join-Path $tauri 'app')
try {
    cargo tauri build
    if ($LASTEXITCODE -ne 0) { throw "cargo tauri build failed" }
} finally { Pop-Location }

$exe = Join-Path $tauri 'target/release/my-tv.exe'
$setup = Get-ChildItem (Join-Path $tauri 'target/release/bundle/nsis') -Filter '*-setup.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not (Test-Path $exe)) { throw "missing $exe" }
if (-not $setup) { throw "the installer was not produced" }
Copy-Item $exe (Join-Path $dist "My-TV_${version}_x64-portable.exe")
Copy-Item $setup.FullName (Join-Path $dist "My-TV_${version}_x64-setup.exe")

Get-ChildItem $dist -Filter '*.exe' | ForEach-Object {
    "{0}  {1}" -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(), $_.Name
} | Set-Content (Join-Path $dist 'SHA256SUMS.txt') -Encoding ascii

Get-ChildItem $dist | ForEach-Object { "{0,-40} {1,8:N1} MB" -f $_.Name, ($_.Length / 1MB) }
