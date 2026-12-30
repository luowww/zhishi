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
# The script inspects the APK itself before publishing and refuses to continue when:
#   - package name / versionName / versionCode differ from the arguments (and manifest);
#   - the APK is not signed by the expected keystore (default android-probe\debug.keystore);
#   - versionCode does not strictly increase vs the manifest already on the server
#     (or VersionName is already published).
# Requires Android build-tools (aapt.exe + lib\apksigner.jar) and a JDK.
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
  [string]$BuildToolsDir = "",
  [string]$Keystore = "",
  [string]$StorePass = "android",
  [string]$KeyAlias = "androiddebugkey",
  [string]$ExpectedCertSha256 = "",
  [switch]$SkipPublishedCheck,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$AndroidDir = $PSScriptRoot
$Root = Split-Path -Parent $AndroidDir

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $utf8)
}

function Resolve-BuildToolsDir {
  $candidates = @()
  if ($BuildToolsDir) { $candidates += $BuildToolsDir }
  if ($env:ZHISHI_BUILD_TOOLS) { $candidates += $env:ZHISHI_BUILD_TOOLS }
  foreach ($sdk in @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, "F:\SDK", "C:\Android\Sdk")) {
    if (-not $sdk) { continue }
    $btRoot = Join-Path $sdk "build-tools"
    if (Test-Path -LiteralPath $btRoot) {
      Get-ChildItem -LiteralPath $btRoot -Directory | Sort-Object Name -Descending | ForEach-Object {
        $candidates += $_.FullName
      }
    }
  }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath (Join-Path $c "aapt.exe")) -and
        (Test-Path -LiteralPath (Join-Path $c "lib\apksigner.jar"))) {
      return $c
    }
  }
  throw "Android build-tools not found (need aapt.exe and lib\apksigner.jar). Set ANDROID_HOME or pass -BuildToolsDir."
}

function Resolve-JavaExe {
  $candidates = @()
  if ($env:JAVA_HOME) { $candidates += (Join-Path $env:JAVA_HOME "bin\java.exe") }
  $cmd = Get-Command java.exe -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  $candidates += @(
    "C:\Program Files\Android\openjdk\jdk-21.0.8\bin\java.exe",
    "C:\Program Files\Android\Android Studio\jbr\bin\java.exe"
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  throw "java.exe not found. Set JAVA_HOME."
}

function Resolve-KeytoolExe([string]$JavaExe) {
  $sibling = Join-Path (Split-Path -Parent $JavaExe) "keytool.exe"
  if (Test-Path -LiteralPath $sibling) { return $sibling }
  $cmd = Get-Command keytool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw "keytool.exe not found next to java.exe. Set JAVA_HOME."
}

function Get-ApkInfo([string]$Aapt, [string]$ApkPath) {
  $prevEnc = $null
  try { $prevEnc = [Console]::OutputEncoding } catch {}
  try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $badging = & $Aapt dump badging $ApkPath 2>$null
    $exit = $LASTEXITCODE
  }
  finally {
    $ErrorActionPreference = $prevEap
    if ($prevEnc) { try { [Console]::OutputEncoding = $prevEnc } catch {} }
  }
  if ($exit -ne 0) { throw "Cannot read APK info (aapt dump badging failed, exit $exit): $ApkPath" }
  $pkgLine = @($badging | Where-Object { $_ -match "^package:" }) | Select-Object -First 1
  if (-not $pkgLine) { throw "APK metadata has no package line: $ApkPath" }
  $pkgMatch = [regex]::Match($pkgLine, "name='([^']+)'")
  $vcMatch = [regex]::Match($pkgLine, "versionCode='(\d+)'")
  $vnMatch = [regex]::Match($pkgLine, "versionName='([^']*)'")
  if (-not $pkgMatch.Success -or -not $vcMatch.Success -or -not $vnMatch.Success) {
    throw "Cannot parse APK package line: $pkgLine"
  }
  return [pscustomobject]@{
    PackageName = $pkgMatch.Groups[1].Value
    VersionCode = [int]$vcMatch.Groups[1].Value
    VersionName = $vnMatch.Groups[1].Value
  }
}

function Get-ApkCertSha256([string]$JavaExe, [string]$ApksignerJar, [string]$ApkPath) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & $JavaExe -jar $ApksignerJar verify --print-certs $ApkPath 2>&1
    $exit = $LASTEXITCODE
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
  $text = ($out | Out-String)
  if ($exit -ne 0) {
    throw "APK signature verification failed (apksigner exit $exit): $($text.Trim())"
  }
  $m = [regex]::Match($text, "certificate SHA-256 digest:\s*([0-9a-fA-F]{64})")
  if (-not $m.Success) {
    throw "Cannot parse signer certificate SHA-256 from apksigner output: $($text.Trim())"
  }
  return $m.Groups[1].Value.ToLowerInvariant()
}

function Get-KeystoreCertSha256([string]$Keytool, [string]$KsPath, [string]$KsPass, [string]$Alias) {
  if (-not (Test-Path -LiteralPath $KsPath)) { throw "Keystore not found: $KsPath" }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & $Keytool -list -v -keystore $KsPath -storepass $KsPass -alias $Alias 2>&1
    $exit = $LASTEXITCODE
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
  $text = ($out | Out-String)
  if ($exit -ne 0) { throw "Cannot read keystore certificate (keytool exit $exit): $($text.Trim())" }
  $m = [regex]::Match($text, "SHA256:\s*([0-9A-Fa-f:]{95})")
  if (-not $m.Success) {
    throw "Cannot parse certificate SHA256 from keytool output for alias '$Alias'"
  }
  return ($m.Groups[1].Value -replace ":", "").ToLowerInvariant()
}

if ($VersionName -notmatch '^[0-9A-Za-z._-]+$') {
  throw "Invalid VersionName: $VersionName (use digits, letters, dot, underscore, hyphen)"
}
if ($VersionCode -lt 1) { throw "VersionCode must be a positive integer" }
if (-not (Test-Path -LiteralPath $Apk)) { throw "APK not found: $Apk" }
if (-not $Apk.ToLowerInvariant().EndsWith(".apk")) { throw "Not an .apk file: $Apk" }
if (-not $Keystore) { $Keystore = Join-Path $AndroidDir "debug.keystore" }

if ($NotesFile) {
  if (-not (Test-Path -LiteralPath $NotesFile)) { throw "NotesFile not found: $NotesFile" }
  $Notes = [System.IO.File]::ReadAllText($NotesFile, [System.Text.Encoding]::UTF8).Trim()
}

$apkPath = (Resolve-Path -LiteralPath $Apk).Path
$buildTools = Resolve-BuildToolsDir
$aapt = Join-Path $buildTools "aapt.exe"
$apksignerJar = Join-Path $buildTools "lib\apksigner.jar"
$java = Resolve-JavaExe
$keytool = Resolve-KeytoolExe $java

# ---- 1. Verify APK metadata against arguments ----
$info = Get-ApkInfo $aapt $apkPath
if ($info.PackageName -ne $PackageName) {
  throw "APK package mismatch: apk=$($info.PackageName) expected=$PackageName"
}
if ($info.VersionCode -ne $VersionCode) {
  throw "APK versionCode mismatch: apk=$($info.VersionCode) expected=$VersionCode"
}
if ($info.VersionName -ne $VersionName) {
  throw "APK versionName mismatch: apk=$($info.VersionName) expected=$VersionName"
}

# ---- 2. Verify APK signature matches expected certificate ----
$apkCert = Get-ApkCertSha256 $java $apksignerJar $apkPath
if ($ExpectedCertSha256) {
  $expectedCert = ($ExpectedCertSha256 -replace '[:\s]', "").ToLowerInvariant()
} else {
  $expectedCert = Get-KeystoreCertSha256 $keytool $Keystore $StorePass $KeyAlias
}
if ($apkCert -ne $expectedCert) {
  throw "APK signing certificate mismatch: apk=$apkCert expected=$expectedCert"
}

$base = $PublicBase.TrimEnd("/")
$artifactName = "zhishi-android-$VersionName.apk"

# ---- 3. Reject non-increasing version compared with the published manifest ----
$prevCode = -1
$prevName = ""
if (-not $SkipPublishedCheck) {
  $manifestUrl = "$base/latest.json?ts=$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri $manifestUrl -TimeoutSec 20 -Headers @{ "Cache-Control" = "no-cache" }
    $prev = $resp.Content | ConvertFrom-Json
    if ($prev -and $null -ne $prev.version_code) { $prevCode = [int]$prev.version_code }
    if ($prev -and $prev.version_name) { $prevName = [string]$prev.version_name }
  }
  catch {
    $statusCode = $null
    try { $statusCode = [int]$_.Exception.Response.StatusCode } catch {}
    if ($statusCode -eq 404) {
      $prevCode = -1
    } else {
      throw "Cannot read published manifest ($manifestUrl), aborting to avoid overwriting a released version: $($_.Exception.Message)"
    }
  }
  if ($prevCode -ge 0 -and $VersionCode -le $prevCode) {
    throw "versionCode must increase: published=$prevCode ($prevName), new=$VersionCode"
  }
  if ($prevName -and $prevName -eq $VersionName) {
    throw "versionName already published: $VersionName (published versionCode=$prevCode); use a new version name"
  }
}

$hash = (Get-FileHash -Path $apkPath -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item -LiteralPath $apkPath).Length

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
Write-Host "Package  : $($info.PackageName) (verified by aapt)"
Write-Host "Version  : $($info.VersionName) versionCode=$($info.VersionCode) (verified by aapt)"
Write-Host "Signer   : $apkCert (verified by apksigner)"
Write-Host "Size     : $size bytes"
Write-Host "SHA256   : $hash"
if ($prevCode -ge 0) {
  Write-Host "Previous : $prevName versionCode=$prevCode"
} elseif ($SkipPublishedCheck) {
  Write-Host "Previous : skipped (-SkipPublishedCheck)"
}
Write-Host ""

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
