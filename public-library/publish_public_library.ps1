# Publish the public library (catalog.json + files/) to the static server.
#
# ASCII-only on purpose (Windows PowerShell 5.1 reads BOM-less UTF-8 poorly).
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File public-library\publish_public_library.ps1 `
#       -Source D:\path\to\sucai -Version 2026.12.30
#   Add -DryRun to only build public-library\dist and refresh public-library\catalog.json + files\.
#
# What it does:
#   1. Runs scripts\build_public_library.py against the source material package.
#   2. Uploads files\* first, then swaps catalog.json atomically (manifest last, so the
#      app never sees a catalog pointing at files that are not uploaded yet).
#   3. The app backend caches the catalog for 5 minutes; no client restart needed.
#
# Output layout on the server:
#   /var/www/zhishi-updates/public-library/catalog.json
#   /var/www/zhishi-updates/public-library/files/<slug>
#   https://bamborder.com/zhishi-updates/public-library/catalog.json

param(
  [Parameter(Mandatory = $true)][string]$Source,
  [string]$Version = "",
  [switch]$DryRun,
  [string]$Server = "ubuntu@111.231.255.88",
  [string]$SshKey = (Join-Path $env:USERPROFILE ".ssh\zhujian.pem"),
  [string]$RemoteRoot = "/var/www/zhishi-updates/public-library",
  [string]$PublicBase = "https://bamborder.com/zhishi-updates/public-library"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Dist = Join-Path $Root "public-library\dist"
$Catalog = Join-Path $Root "public-library\catalog.json"
$TextFiles = Join-Path $Root "public-library\files"

if (-not (Get-ChildItem -Directory -LiteralPath $Source -Filter "01_*" -ErrorAction SilentlyContinue)) {
  throw "Source does not look like the material package (missing 01_* folder): $Source"
}
if (-not $Version) {
  $Version = [DateTime]::UtcNow.ToString("yyyy.MM.dd")
}

function Resolve-BackendPython {
  $candidates = @()
  if ($env:ZHISHI_BACKEND_PYTHON) { $candidates += $env:ZHISHI_BACKEND_PYTHON }
  $candidates += @(
    (Join-Path $Root ".venv\Scripts\python.exe"),
    (Join-Path $Root "backend\.venv312\Scripts\python.exe"),
    "python"
  )
  foreach ($p in $candidates) {
    if ($p -and ($p -eq "python" -or (Test-Path $p))) { return $p }
  }
  throw "Python not found. Set ZHISHI_BACKEND_PYTHON."
}

$Python = Resolve-BackendPython
if (Test-Path $Dist) { Remove-Item -Recurse -Force $Dist }
New-Item -ItemType Directory -Force -Path $Dist | Out-Null

Write-Host "==> Build public library $Version from $Source"
& $Python (Join-Path $Root "scripts\build_public_library.py") `
  --source $Source --out $Dist --version $Version `
  --catalog-out $Catalog --text-out $TextFiles
if ($LASTEXITCODE -ne 0) { throw "build_public_library.py failed" }

$catalogPath = Join-Path $Dist "catalog.json"
$manifest = Get-Content -Raw -Encoding UTF8 $catalogPath | ConvertFrom-Json
$published = @($manifest.items | Where-Object { $_.published -eq $true })
Write-Host ("    {0} published / {1} held" -f $published.Count, (@($manifest.items).Count - $published.Count))

if ($DryRun) {
  Write-Host "==> DryRun: nothing uploaded. Review $catalogPath"
  exit 0
}

$base = $PublicBase.TrimEnd("/")
$sshArgs = @("-i", $SshKey, "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15")
Write-Host "==> Upload to ${Server}:${RemoteRoot}"
& ssh @sshArgs $Server "mkdir -p '$RemoteRoot/files' && chmod 755 '$RemoteRoot' '$RemoteRoot/files'"
if ($LASTEXITCODE -ne 0) { throw "ssh mkdir failed" }

$files = Get-ChildItem -File (Join-Path $Dist "files")
foreach ($file in $files) {
  & scp @sshArgs $file.FullName "${Server}:${RemoteRoot}/files/$($file.Name)"
  if ($LASTEXITCODE -ne 0) { throw "scp failed: $($file.Name)" }
  Write-Host "    uploaded files/$($file.Name)"
}
& ssh @sshArgs $Server "chmod 644 '$RemoteRoot'/files/*"
if ($LASTEXITCODE -ne 0) { throw "ssh chmod files failed" }

$remoteTmp = "$RemoteRoot/catalog.json.tmp"
& scp @sshArgs $catalogPath "${Server}:${remoteTmp}"
if ($LASTEXITCODE -ne 0) { throw "scp catalog failed" }
& ssh @sshArgs $Server "chmod 644 '$remoteTmp' && mv -f '$remoteTmp' '$RemoteRoot/catalog.json'"
if ($LASTEXITCODE -ne 0) { throw "ssh swap catalog failed" }

Write-Host "==> Published: $base/catalog.json (version $($manifest.catalog_version))"
Write-Host "    Commit public-library/catalog.json + public-library/files/ in git."
