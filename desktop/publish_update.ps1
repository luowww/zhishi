# Publish a Windows desktop update to the production update channel.
#
# ASCII-only on purpose (Windows PowerShell 5.1 reads BOM-less UTF-8 poorly).
#
# Usage (run from repo root or anywhere):
#   powershell -ExecutionPolicy Bypass -File desktop\publish_update.ps1 -Version 0.5.0 -Mode installer -Notes "..." 
#   powershell -ExecutionPolicy Bypass -File desktop\publish_update.ps1 -Version 0.5.1 -Mode frontend -Notes "..."
#   powershell -ExecutionPolicy Bypass -File desktop\publish_update.ps1 -Version 0.5.2 -Mode runtime -Notes "..."
#
# Release notes (optional but recommended):
#   Put desktop\release-notes\<version>.md (or pass -HighlightsFile <file>). One item per line,
#   prefixed with the Chinese tags (see desktop\release-notes\TEMPLATE.md) or new: / improve: / fix:.
#   Parsed into manifest.highlights [{type,text}], merged into desktop\release-notes\releases.json
#   and manifest.releases; manifest.notes is auto-filled from highlights when -Notes is empty.
#   No file -> warning only; the app falls back to notes, then to built-in generic copy.
#
# Modes:
#   frontend  -> zip of frontend/dist (archive root: frontend_dist/). Smallest update.
#   runtime   -> zip of zhishi-backend.exe + _internal (archive root: zhishi-backend/).
#   installer -> full NSIS setup exe (Zhishi-Setup-<version>.exe); required for major updates.
#
# Output: uploads artifact + latest.json to https://bamborder.com/zhishi-updates/windows/
# Use -DryRun to build only and write desktop\release-out\<version>\ locally.

param(
  [Parameter(Mandatory = $true)][string]$Version,
  [ValidateSet("frontend", "runtime", "installer")][string]$Mode = "frontend",
  [string]$Notes = "",
  [string]$NotesFile = "",
  [string]$HighlightsFile = "",
  [string]$MinShellVersion = "",
  [switch]$SkipFrontendBuild,
  [switch]$SkipBackendBuild,
  [switch]$DryRun,
  [string]$Server = "ubuntu@111.231.255.88",
  [string]$SshKey = (Join-Path $env:USERPROFILE ".ssh\zhujian.pem"),
  [string]$RemoteRoot = "/var/www/zhishi-updates/windows",
  [string]$PublicBase = "https://bamborder.com/zhishi-updates/windows",
  [string]$BackendConfig = ""
)

$ErrorActionPreference = "Stop"

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $enc)
}

function Resolve-BackendPython {
  $candidates = @()
  if ($env:ZHISHI_BACKEND_PYTHON) { $candidates += $env:ZHISHI_BACKEND_PYTHON }
  $candidates += @(
    (Join-Path $Root ".venv\Scripts\python.exe"),
    (Join-Path $Root "backend\.venv312\Scripts\python.exe")
  )
  foreach ($p in $candidates) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  throw "Python venv not found. Expected .venv\Scripts\python.exe or backend\.venv312\Scripts\python.exe"
}

function New-ZipFromFolder([string]$ParentDir, [string]$FolderName, [string]$ZipPath) {
  if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
  $tar = Get-Command tar.exe -ErrorAction SilentlyContinue
  if ($tar) {
    Push-Location $ParentDir
    try {
      & tar.exe -a -c -f $ZipPath $FolderName
      if ($LASTEXITCODE -eq 0 -and (Test-Path $ZipPath)) { return }
      Write-Warning "tar.exe zip failed, falling back to Compress-Archive"
      Remove-Item $ZipPath -Force -ErrorAction SilentlyContinue
    }
    finally { Pop-Location }
  }
  $src = Join-Path $ParentDir $FolderName
  Compress-Archive -Path $src -DestinationPath $ZipPath -CompressionLevel Optimal -Force
}

function Build-BackendStage([string]$StageDir) {
  $py = Resolve-BackendPython
  New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
  & $py -c "import PyInstaller" 2>$null
  if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller is not installed in $py. Run: & '$py' -m pip install pyinstaller"
  }
  $spec = Join-Path $Root "backend\packaging\zhishi-backend.spec"
  $dist = Join-Path $StageDir "pyi"
  $work = Join-Path $StageDir "pyi-work"
  Remove-Item $dist, $work -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "==> PyInstaller build (may take several minutes)"
  $pyLog = Join-Path $StageDir "pyinstaller.log"
  # Redirect all streams to a log file: native command output returned from a PowerShell
  # function would otherwise pollute the return value ($built became a string array).
  # PyInstaller logs to stderr; PS 5.1 turns redirected native stderr into ErrorRecords,
  # so temporarily relax ErrorActionPreference to keep $ErrorActionPreference = "Stop" from
  # aborting on the first INFO line.
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $py -m PyInstaller $spec --noconfirm --distpath $dist --workpath $work *> $pyLog
    $pyExit = $LASTEXITCODE
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
  if ($pyExit -ne 0) {
    if (Test-Path $pyLog) { Get-Content $pyLog -Tail 40 | ForEach-Object { Write-Host $_ } }
    throw "PyInstaller failed (see $pyLog)"
  }
  if (Test-Path $pyLog) { Get-Content $pyLog -Tail 5 | ForEach-Object { Write-Host $_ } }
  $built = Join-Path $dist "zhishi-backend"
  if (-not (Test-Path (Join-Path $built "zhishi-backend.exe"))) {
    throw "PyInstaller output missing: $built\zhishi-backend.exe"
  }
  return $built
}

if ($Version -notmatch '^\d+\.\d+\.\d+$') {
  throw "Version must be MAJOR.MINOR.PATCH (got '$Version')"
}

$Root = Split-Path $PSScriptRoot -Parent
if (-not (Test-Path (Join-Path $Root "frontend\package.json"))) {
  throw "Unexpected repo root: $Root"
}
if (-not (Test-Path (Join-Path $Root "desktop\app\package.json"))) {
  throw "Unexpected repo root (missing desktop/app): $Root"
}

if ($NotesFile) {
  if (-not (Test-Path $NotesFile)) { throw "NotesFile not found: $NotesFile" }
  $Notes = [System.IO.File]::ReadAllText($NotesFile, [System.Text.Encoding]::UTF8)
}

# ---- 0. 更新说明（highlights）：发布前填写 desktop/release-notes/<version>.md ----
# 脚本文件保持纯 ASCII，中文标签用字符码拼出来（Windows PowerShell 5.1 读 BOM-less UTF-8 会乱码）
$tags = @{
  New     = -join ([char[]](0x65B0, 0x589E))
  Improve = -join ([char[]](0x4F18, 0x5316))
  Fix     = -join ([char[]](0x4FEE, 0x590D))
  Colon   = [string][char]0xFF1A
}
$notesDir = Join-Path $Root "desktop\release-notes"
if (-not $HighlightsFile) {
  $autoNotes = Join-Path $notesDir "$Version.md"
  if (Test-Path $autoNotes) { $HighlightsFile = $autoNotes }
}
$highlights = @()
if ($HighlightsFile) {
  if (-not (Test-Path $HighlightsFile)) { throw "HighlightsFile not found: $HighlightsFile" }
  $rawLines = [System.IO.File]::ReadAllText($HighlightsFile, [System.Text.Encoding]::UTF8) -split '\r?\n'
  $pattern = '^\s*[-*]?\s*(' + [regex]::Escape($tags.New) + '|' + [regex]::Escape($tags.Improve) + '|' + [regex]::Escape($tags.Fix) + '|new|improve|fix)\s*[:' + [regex]::Escape($tags.Colon) + ']\s*(.+?)\s*$'
  foreach ($rawLine in $rawLines) {
    $line = $rawLine.Trim()
    if (-not $line) { continue }
    if ($line.StartsWith("#")) { continue }
    $line = $line.TrimStart([char[]]@('-', '*', ' ')).Trim()
    if (-not $line) { continue }
    $m = [regex]::Match($line, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if ($m.Success) {
      $tag = $m.Groups[1].Value
      if ($tag -eq "new" -or $tag -eq $tags.New) { $type = "new" }
      elseif ($tag -eq "improve" -or $tag -eq $tags.Improve) { $type = "improve" }
      else { $type = "fix" }
      $text = $m.Groups[2].Value.Trim()
    }
    else {
      $type = "note"
      $text = $line
    }
    if (-not $text) { continue }
    if ($text.Length -gt 80) { throw "Release note item too long (max 80 chars): $text" }
    $highlights += [ordered]@{ type = $type; text = $text }
  }
  if ($highlights.Count -gt 8) { throw "Too many release note items (max 8, got $($highlights.Count)): $HighlightsFile" }
  Write-Host "Highlights: $HighlightsFile ($($highlights.Count) items)"
}
else {
  Write-Warning "No release notes for v$Version (desktop\release-notes\$Version.md not found); clients will fall back to notes / generic copy."
}
if (-not $Notes -and $highlights.Count -gt 0) {
  $noteLines = foreach ($item in $highlights) {
    if ($item.type -eq "new") { $tags.New + $tags.Colon + $item.text }
    elseif ($item.type -eq "improve") { $tags.Improve + $tags.Colon + $item.text }
    elseif ($item.type -eq "fix") { $tags.Fix + $tags.Colon + $item.text }
    else { $item.text }
  }
  $Notes = ($noteLines -join "`n")
}

$pkgPath = Join-Path $Root "desktop\app\package.json"
$pkgRaw = [System.IO.File]::ReadAllText($pkgPath)
$verMatch = [regex]::Match($pkgRaw, '"version"\s*:\s*"([^"]*)"')
if (-not $verMatch.Success) { throw "Cannot read version from desktop/app/package.json" }
$currentShellVersion = $verMatch.Groups[1].Value
if (-not $MinShellVersion) { $MinShellVersion = $currentShellVersion }

$StageRoot = Join-Path $Root "desktop\_publish"
if (Test-Path $StageRoot) { Remove-Item $StageRoot -Recurse -Force }
New-Item -ItemType Directory -Force -Path $StageRoot | Out-Null

# ---- 1. frontend build ----
if (-not $SkipFrontendBuild) {
  Write-Host "==> Build frontend"
  Push-Location (Join-Path $Root "frontend")
  try {
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "frontend build failed" }
  }
  finally { Pop-Location }
}
$distIndex = Join-Path $Root "frontend\dist\index.html"
if (-not (Test-Path $distIndex)) { throw "frontend/dist/index.html missing (build frontend first)" }

# ---- 2. build artifact ----
$artifactName = ""
$artifactPath = ""
switch ($Mode) {
  "frontend" {
    $artifactName = "zhishi-frontend-$Version.zip"
    $artifactPath = Join-Path $StageRoot $artifactName
    $feParent = Join-Path $StageRoot "frontend"
    New-Item -ItemType Directory -Force -Path $feParent | Out-Null
    Copy-Item (Join-Path $Root "frontend\dist") (Join-Path $feParent "frontend_dist") -Recurse -Force
    Write-Host "==> Zip frontend_dist"
    New-ZipFromFolder $feParent "frontend_dist" $artifactPath
  }
  "runtime" {
    $artifactName = "zhishi-runtime-$Version.zip"
    $artifactPath = Join-Path $StageRoot $artifactName
    if ($SkipBackendBuild) {
      $existing = Join-Path $Root "desktop\zhishi-backend"
      if (-not (Test-Path (Join-Path $existing "zhishi-backend.exe"))) {
        throw "-SkipBackendBuild set but desktop/zhishi-backend/zhishi-backend.exe not found"
      }
      $built = Join-Path $StageRoot "runtime\zhishi-backend"
      New-Item -ItemType Directory -Force -Path $built | Out-Null
      Copy-Item (Join-Path $existing "zhishi-backend.exe") $built -Force
      Copy-Item (Join-Path $existing "_internal") (Join-Path $built "_internal") -Recurse -Force
      Write-Warning "Reusing existing desktop\zhishi-backend program files (-SkipBackendBuild)"
    }
    else {
      $built = Build-BackendStage (Join-Path $StageRoot "runtime")
    }
    Write-Utf8NoBom (Join-Path $built "VERSION") "$Version`n"
    Write-Host "==> Zip runtime package"
    New-ZipFromFolder (Split-Path $built -Parent) "zhishi-backend" $artifactPath
  }
  "installer" {
    $artifactName = "Zhishi-Setup-$Version.exe"
    $artifactPath = Join-Path $StageRoot $artifactName
    if ($SkipBackendBuild) {
      $existing = Join-Path $Root "desktop\zhishi-backend"
      if (-not (Test-Path (Join-Path $existing "zhishi-backend.exe"))) {
        throw "-SkipBackendBuild set but desktop/zhishi-backend/zhishi-backend.exe not found"
      }
      $built = Join-Path $StageRoot "installer\zhishi-backend"
      New-Item -ItemType Directory -Force -Path $built | Out-Null
      Copy-Item (Join-Path $existing "zhishi-backend.exe") $built -Force
      Copy-Item (Join-Path $existing "_internal") (Join-Path $built "_internal") -Recurse -Force
      Write-Warning "Reusing existing desktop\zhishi-backend program files (-SkipBackendBuild)"
    }
    else {
      $built = Build-BackendStage (Join-Path $StageRoot "installer")
    }
    Write-Utf8NoBom (Join-Path $built "VERSION") "$Version`n"

    Write-Host "==> Prepare desktop/app/backend-clean"
    $cleanDir = Join-Path $Root "desktop\app\backend-clean"
    $savedConfig = $null
    $existingConfig = Join-Path $cleanDir "config.yml"
    if (Test-Path $existingConfig) { $savedConfig = [System.IO.File]::ReadAllText($existingConfig, [System.Text.Encoding]::UTF8) }
    if (Test-Path $cleanDir) { Remove-Item $cleanDir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $cleanDir | Out-Null
    Copy-Item (Join-Path $built "zhishi-backend.exe") $cleanDir -Force
    Copy-Item (Join-Path $built "_internal") (Join-Path $cleanDir "_internal") -Recurse -Force
    Copy-Item (Join-Path $built "VERSION") $cleanDir -Force
    if ($BackendConfig) {
      if (-not (Test-Path $BackendConfig)) { throw "BackendConfig not found: $BackendConfig" }
      Copy-Item $BackendConfig (Join-Path $cleanDir "config.yml") -Force
    }
    elseif ($savedConfig) {
      Write-Utf8NoBom (Join-Path $cleanDir "config.yml") $savedConfig
    }
    elseif (Test-Path (Join-Path $Root "backend\config.yml")) {
      Copy-Item (Join-Path $Root "backend\config.yml") (Join-Path $cleanDir "config.yml") -Force
      Write-Warning "backend-clean/config.yml copied from backend/config.yml - verify zhixu.base_url!"
    }
    else {
      Write-Warning "No config.yml in backend-clean - installed app will use built-in default zhixu.base_url"
    }

    $pkgRaw = [System.IO.File]::ReadAllText($pkgPath)
    if ($currentShellVersion -ne $Version) {
      Write-Host "==> Update desktop/app/package.json version: $currentShellVersion -> $Version"
      $updated = [regex]::Replace($pkgRaw, '("version"\s*:\s*")[^"]*(")', ('${1}' + $Version + '${2}'), 1)
      Write-Utf8NoBom $pkgPath $updated
    }

    Write-Host "==> electron-builder NSIS installer"
    $appDir = Join-Path $Root "desktop\app"
    if (-not (Test-Path (Join-Path $appDir "node_modules"))) {
      throw "desktop\app\node_modules missing. Run: cd desktop\app; npm install"
    }
    $iconPath = Join-Path $appDir "build\icon.ico"
    if (-not (Test-Path $iconPath)) {
      # gitignored generated asset; without it electron-builder silently ships the default Electron icon
      Write-Host "==> Generate app icon (build/icon.ico)"
      $iconPy = Resolve-BackendPython
      & $iconPy (Join-Path $appDir "build\make_icon.py")
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path $iconPath)) {
        throw "Icon generation failed: build\icon.ico missing"
      }
    }
    Push-Location $appDir
    try {
      & npm run dist
      if ($LASTEXITCODE -ne 0) { throw "electron-builder failed" }
    }
    finally { Pop-Location }
    $setup = Join-Path $appDir "release\Zhishi-Setup-$Version.exe"
    if (-not (Test-Path $setup)) { throw "Installer not found: $setup" }
    Copy-Item $setup $artifactPath -Force
  }
}

if (-not (Test-Path $artifactPath)) { throw "Artifact not produced: $artifactPath" }

$hash = (Get-FileHash -Path $artifactPath -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item $artifactPath).Length

$base = $PublicBase.TrimEnd("/")
$artifactUrl = "$base/$Version/$artifactName"

# ---- 更新历史（查看完整更新日志用）：维护在 desktop/release-notes/releases.json ----
$releasesPath = Join-Path $notesDir "releases.json"
$historyFromFile = @()
if (Test-Path $releasesPath) {
  $rawHistory = [System.IO.File]::ReadAllText($releasesPath, [System.Text.Encoding]::UTF8)
  if ($rawHistory.Trim()) {
    $parsedHistory = $rawHistory | ConvertFrom-Json
    foreach ($item in @($parsedHistory)) {
      if (-not $item -or -not $item.version) { continue }
      $entryHighlights = @()
      foreach ($h in @($item.highlights)) {
        if ($h -and $h.text) {
          $entryHighlights += [ordered]@{ type = [string]$h.type; text = [string]$h.text }
        }
      }
      $historyFromFile += [ordered]@{
        version    = [string]$item.version
        date       = [string]$item.date
        highlights = $entryHighlights
      }
    }
  }
}
$releases = @()
foreach ($item in $historyFromFile) {
  if ($item.version -ne $Version) { $releases += $item }
}
if ($highlights.Count -gt 0) {
  $releases += [ordered]@{
    version    = $Version
    date       = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd")
    highlights = $highlights
  }
}
$releases = @($releases | Sort-Object -Property @{ Expression = { [version]$_.version }; Descending = $true })
New-Item -ItemType Directory -Force -Path $notesDir | Out-Null
Write-Utf8NoBom $releasesPath ((ConvertTo-Json -InputObject $releases -Depth 6) + "`n")

$artifactObj = [ordered]@{
  url    = $artifactUrl
  sha256 = $hash
  size   = $size
}
$manifest = [ordered]@{
  schema            = 1
  version           = $Version
  update_type       = $Mode
  min_shell_version = $MinShellVersion
  published_at      = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  notes             = $Notes
  highlights        = $highlights
  releases          = $releases
  artifact          = $artifactObj
}
if ($Mode -eq "installer") {
  $manifest["installer"] = $artifactObj
}
$manifestPath = Join-Path $StageRoot "latest.json"
Write-Utf8NoBom $manifestPath ((ConvertTo-Json -InputObject $manifest -Depth 6) + "`n")

Write-Host ""
Write-Host "Artifact : $artifactName"
Write-Host "Size     : $size bytes"
Write-Host "SHA256   : $hash"
Write-Host "Version  : $Version ($Mode, min_shell=$MinShellVersion)"

if ($DryRun) {
  $outDir = Join-Path $Root "desktop\release-out\$Version"
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  Copy-Item $artifactPath $outDir -Force
  Copy-Item $manifestPath $outDir -Force
  Write-Host "DryRun: files written to $outDir"
  exit 0
}

$sshArgs = @("-i", $SshKey, "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15")
Write-Host "==> Upload to $Server`:$RemoteRoot"
& ssh @sshArgs $Server "mkdir -p '$RemoteRoot/$Version' && chmod 755 '$RemoteRoot/$Version'"
if ($LASTEXITCODE -ne 0) { throw "ssh mkdir failed" }
& scp @sshArgs $artifactPath "${Server}:${RemoteRoot}/${Version}/${artifactName}"
if ($LASTEXITCODE -ne 0) { throw "scp artifact failed" }
$remoteTmp = "$RemoteRoot/latest.json.tmp"
& scp @sshArgs $manifestPath "${Server}:${remoteTmp}"
if ($LASTEXITCODE -ne 0) { throw "scp manifest failed" }
& ssh @sshArgs $Server "chmod 644 '$RemoteRoot/$Version/$artifactName' '$remoteTmp' && mv -f '$remoteTmp' '$RemoteRoot/latest.json'"
if ($LASTEXITCODE -ne 0) { throw "activate manifest failed" }

Write-Host ""
Write-Host "PUBLISHED: $artifactUrl"
Write-Host "MANIFEST : $base/latest.json"
