# Builds a clean, small "upload folder" (and a zip) for the server: source code + deploy files, WITHOUT node_modules, secrets or logs.
#   powershell -ExecutionPolicy Bypass -File deploy\make-upload.ps1
#   (optional)  -Out C:\some\folder\DAN-upload
param([string]$Out = (Join-Path $env:USERPROFILE 'Downloads\DAN-upload'))
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (Test-Path $Out) { Remove-Item $Out -Recurse -Force }
New-Item -ItemType Directory -Path $Out | Out-Null

function Copy-Tree($from, $to, $excludeDirs) {
  robocopy $from $to /E /XD $excludeDirs /XF .env .env.local .env.production '*.log' /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE) for $from" }
}
Copy-Tree "$root\backend"  "$Out\backend"  @('node_modules', 'test', 'data')
Copy-Tree "$root\frontend" "$Out\frontend" @('node_modules', 'dist', '.vite')

# Linux scripts/configs must use LF line endings, otherwise bash fails on Windows-style endings.
function Write-Lf($src, $dst) {
  $text = (Get-Content -Raw -Path $src) -replace "`r`n", "`n"
  [System.IO.File]::WriteAllText($dst, $text, (New-Object System.Text.UTF8Encoding($false)))
}
Copy-Item "$root\Dockerfile"   "$Out\Dockerfile"
Copy-Item "$root\.dockerignore" "$Out\.dockerignore"
Write-Lf "$root\deploy\docker-compose.prod.yml" "$Out\docker-compose.yml"
Write-Lf "$root\deploy\Caddyfile"               "$Out\Caddyfile"
Write-Lf "$root\deploy\setup.sh"                "$Out\setup.sh"
Write-Lf "$root\deploy\update.sh"               "$Out\update.sh"
Write-Lf "$root\deploy\DEPLOY-DIGITALOCEAN.md"  "$Out\README-DEPLOY.md"
Write-Lf "$root\deploy\DEPLOY-ORACLE.md"        "$Out\README-DEPLOY-ORACLE.md"
Write-Lf "$root\deploy\MOVE-SUPABASE-TO-MUMBAI.md" "$Out\MOVE-SUPABASE-TO-MUMBAI.md"

$zip = "$Out.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path "$Out\*" -DestinationPath $zip -Force

$files = Get-ChildItem $Out -Recurse -File
"{0} files, {1:N1} MB  ->  {2}" -f $files.Count, (($files | Measure-Object Length -Sum).Sum / 1MB), $Out
"Zip: $zip"
if (Get-ChildItem $Out -Recurse -Force -File | Where-Object { $_.Name -eq '.env' }) { throw 'A .env file ended up in the upload folder!' }
