# Publish an Android (Chaquopy) APK to the auto-update channel.
#
# Usage (PowerShell):
#   powershell -ExecutionPolicy Bypass -File android-probe\publish_update.ps1 `
#     -Apk .\android-probe\app\build\outputs\apk\debug\app-debug.apk `
#     -VersionName 0.5.1 -VersionCode 3 -Notes "Fix xxx"
#
# Dry run (no upload; writes to android-probe\release-out\<VersionName>\):
#   powershell -ExecutionPolicy Bypass -File android-probe\publish_update.ps1 `
#     -Apk <path> -VersionName 0.5.1 -VersionCode 3 -Notes "Fix xxx" -DryRun
#
# The app compares manifest.version_code (integer) with BuildConfig.VERSION_CODE:
# version_code MUST be strictly greater than the previously released one.
# The APK must be signed with the same keystore as the installed app (repo fixed
# debug.keystore for internal builds), otherwise Android refuses to overwrite.
#
# Server layout:
#   /var/www/zhishi-updates/android/latest.json                 (manifest, no-store)
#   /var/www/zhishi-updates/android/<VersionName>/zhishi-android-<VersionName>.apk
# Public URL:
#   https://bamborder.com/zhishi-updates/android/latest.json
param(
  [Parameter(Mandatory = $true)][string]$Apk,
  [Parameter(Mandatory = $true)][string]$VersionName,
  [Parameter(Mandatory = $true)][int]$VersionCode,
  [string]$Notes = "",
  [string]$NotesFile = "",
  [string]$PackageName = "com.zhishi.probe",
  [string]$Server = "ubuntu@111.231.255.88",
  [string]$SshKey = "$HOME\.ssh\zhujian.pem",
  [string]$RemoteRoot = "/var/www/zhishi-updates/android",
  [string]$PublicBase = "https://bamborder.com/zhishi-updates/android",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$AndroidDir = $PSScriptRoot
$Root = Split-Path -Parent $AndroidDir

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $utf8)
}

if ($VersionName -notmatch '^[0-9A-Za-z._-]+$') {
  throw "Invalid VersionName: $VersionName (use digits, letters, dot, underscore, hyphen)"
}
if ($VersionCode -lt 1) { throw "VersionCode must be a positive integer" }
if (-not (Test-Path -LiteralPath $Apk)) { throw "APK not found: $Apk" }
if (-not $Apk.ToLowerInvariant().EndsWith(".apk")) { throw "Not an .apk file: $Apk" }

if ($NotesFile) {
  if (-not (Test-Path -LiteralPath $NotesFile)) { throw "NotesFile not found: $NotesFile" }
  $Notes = [System.IO.File]::ReadAllText($NotesFile, [System.Text.Encoding]::UTF8).Trim()
}

$apkPath = (Resolve-Path -LiteralPath $Apk).Path
$artifactName = "zhishi-android-$VersionName.apk"
$hash = (Get-FileHash -Path $apkPath -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item -LiteralPath $apkPath).Length

$base = $PublicBase.TrimEnd("/")
$artifactUrl = "$base/$VersionName/$artifactName"

$artifactObj = [ordered]@{
  url    = $artifactUrl
  sha256 = $hash
  size   = $size
}
$manifest = [ordered]@{
  schema       = 1
  platform     = "android"
  package      = $PackageName
  version_name = $VersionName
  version_code = $VersionCode
  published_at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  notes        = $Notes
  apk          = $artifactObj
}

Write-Host ""
Write-Host "APK      : $apkPath"
Write-Host "Artifact : $artifactName"
Write-Host "Size     : $size bytes"
Write-Host "SHA256   : $hash"
Write-Host "Version  : $VersionName (versionCode=$VersionCode, package=$PackageName)"

if ($DryRun) {
  $outDir = Join-Path $AndroidDir "release-out\$VersionName"
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $manifestPath = Join-Path $outDir "latest.json"
  Write-Utf8NoBom $manifestPath (($manifest | ConvertTo-Json -Depth 5) + "`n")
  Copy-Item -LiteralPath $apkPath (Join-Path $outDir $artifactName) -Force
  Write-Host "DryRun: files written to $outDir"
  exit 0
}

$stageDir = Join-Path $AndroidDir "release-out\$VersionName"
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
$stagedApk = Join-Path $stageDir $artifactName
Copy-Item -LiteralPath $apkPath $stagedApk -Force
$manifestPath = Join-Path $stageDir "latest.json"
Write-Utf8NoBom $manifestPath (($manifest | ConvertTo-Json -Depth 5) + "`n")

$sshArgs = @("-i", $SshKey, "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15")
Write-Host "==> Upload to ${Server}:${RemoteRoot}"
& ssh @sshArgs $Server "mkdir -p '$RemoteRoot/$VersionName' && chmod 755 '$RemoteRoot/$VersionName'"
if ($LASTEXITCODE -ne 0) { throw "ssh mkdir failed" }
& scp @sshArgs $stagedApk "${Server}:${RemoteRoot}/${VersionName}/${artifactName}"
if ($LASTEXITCODE -ne 0) { throw "scp artifact failed" }
$remoteTmp = "$RemoteRoot/latest.json.tmp"
& scp @sshArgs $manifestPath "${Server}:${remoteTmp}"
if ($LASTEXITCODE -ne 0) { throw "scp manifest failed" }
& ssh @sshArgs $Server "chmod 644 '$RemoteRoot/$VersionName/$artifactName' '$remoteTmp' && mv -f '$remoteTmp' '$RemoteRoot/latest.json'"
if ($LASTEXITCODE -ne 0) { throw "activate manifest failed" }

Write-Host ""
Write-Host "PUBLISHED: $artifactUrl"
Write-Host "MANIFEST : $base/latest.json"
