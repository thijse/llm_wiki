# Builds LLM Wiki from this repository and installs it into a local folder, next to (not over) an official install.
#   default      standard checks, fast build (minutes), install
#   -Release     release build; needs a passed full check on this commit (npm run quality:full)
#   -SkipChecks  no checks, for an urgent fix; says so loudly
#   -NoBuild     install the existing build of the chosen profile
#   -Force       stop the app even while an ingest or another run is working (the ingest queue and
#                resumable plugin runs start again after the restart; other runs show as interrupted)
#   -PluginsOnly quick checks, rebuild the bundled plugins and copy them in WITHOUT stopping the app.
#                Each plugin starts as a new process per run, so the next run uses the new files.
#                A plugin that is running now is skipped. Changes to plugin.json need Settings > Plugins > Reload.
#                Changes to the app, the worker or the host APIs still need a full deploy.
# Windows only. The app's settings and projects are shared with any other install of the same app.
param(
    [string]$InstallDir = "$env:LOCALAPPDATA\LLM Wiki Source",
    [switch]$Release,
    [switch]$SkipChecks,
    [switch]$NoBuild,
    [switch]$Force,
    [switch]$PluginsOnly
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$buildProfile = if ($Release) { 'release' } else { 'fast' }
$exe = Join-Path $repo "src-tauri\target\$buildProfile\llm-wiki.exe"
$statePath = "$env:APPDATA\com.llmwiki.app\app-state.json"
$health = 'http://127.0.0.1:19828/health'

$mode = if ($SkipChecks) { 'no checks' } elseif ($Release) { 'needs a passed full check' } else { 'standard checks' }
Write-Host "deploy-local: $buildProfile build, $mode$(if ($NoBuild) { ', existing build' }) -> $InstallDir"
Write-Host '  Options: -Release (needs npm run quality:full first), -SkipChecks (urgent fix), -NoBuild (reuse the build), -Force (stop while work is running), -PluginsOnly (plugins only, app keeps running), -InstallDir <folder>.'

# What still works in the last opened project: the ingest queues and runs.json (saved within ~2 s of a change).
function Get-BusyWork {
    if (-not (Test-Path $statePath)) { return @() }
    $project = (Get-Content $statePath -Raw | ConvertFrom-Json).lastProject
    if (-not $project) { return @() }
    $dir = Join-Path $project.path '.llm-wiki'
    $busy = @()
    $items = @(try { Get-Content "$dir\ingest-queue.json" -Raw | ConvertFrom-Json } catch { })
    $items += @(try { (Get-Content "$dir\file-change-queue.json" -Raw | ConvertFrom-Json).tasks } catch { })
    if ($items | Where-Object { $_.status -in 'pending', 'processing' }) { $busy += 'ingest' }
    $runs = @(try { Get-Content "$dir\runs.json" -Raw | ConvertFrom-Json } catch { })
    $busy += @($runs | Where-Object { $_.state -eq 'running' } | ForEach-Object { $_.activity })
    @($busy | Select-Object -Unique)
}

function Stop-App {
    if (-not (Get-Process llm-wiki -ErrorAction SilentlyContinue)) { return }
    $busy = if ($Force) { @() } else { @(Get-BusyWork) }
    if ($busy.Count -gt 0) {
        throw "Still working: $($busy -join ', '). Wait for it, or use -Force (the ingest queue and resumable runs start again after the restart)."
    }
    Get-Process llm-wiki | Stop-Process
    Wait-Process llm-wiki -Timeout 20 -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object CommandLine -like '*com.llmwiki.app*' |
        ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
    if (Get-Process llm-wiki -ErrorAction SilentlyContinue) { throw 'llm-wiki is still running.' }
}

# Plugin-only deploy: the app keeps running; only plugin folders that are not in use are replaced.
if ($PluginsOnly) {
    Push-Location $repo
    try {
        if ($SkipChecks) { Write-Warning 'Deploying plugins WITHOUT checks.' }
        else {
            npm run check
            if ($LASTEXITCODE -ne 0) { throw 'The quick checks failed. Fix them, or deploy anyway with -SkipChecks.' }
        }
        if (-not $NoBuild) {
            npm run build:plugins
            if ($LASTEXITCODE -ne 0) { throw 'The plugin build failed.' }
        }
    } finally {
        Pop-Location
    }
    $busy = @(Get-BusyWork)
    $copied = @(); $skipped = @()
    foreach ($dir in Get-ChildItem "$repo\dist-plugins" -Directory) {
        $id = (Get-Content "$($dir.FullName)\plugin.json" -Raw | ConvertFrom-Json).id
        if ($busy -contains "plugin:$id") { $skipped += $id; continue }
        robocopy $dir.FullName "$InstallDir\plugins\$($dir.Name)" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "robocopy $($dir.Name) failed ($LASTEXITCODE)" }
        $copied += $id
    }
    Write-Host "Updated $($copied.Count) plugins without restarting the app. The next run of each plugin uses the new files."
    if ($skipped.Count -gt 0) { Write-Warning "Skipped because they are running now: $($skipped -join ', '). Run this again when they are done." }
    Write-Host 'If a plugin.json changed (settings, commands, managed files), press Reload in Settings > Plugins.'
    Write-Host 'A full deploy (scripts/deploy-local.ps1) is still needed for app, worker or host API changes.'
    exit 0
}

Push-Location $repo
try {
    if ($SkipChecks) {
        Write-Warning 'Deploying WITHOUT checks. Run npm run quality afterwards.'
    } elseif ($Release) {
        node scripts/quality/check.mjs --verify-full
        if ($LASTEXITCODE -ne 0) { throw 'A release deploy needs a passed full check on this commit: run npm run quality:full, or use -SkipChecks.' }
    } else {
        node scripts/quality/check.mjs --level=standard | Tee-Object -Variable out
        if ($LASTEXITCODE -ne 0) { throw 'The standard checks failed. Fix them, or deploy anyway with -SkipChecks.' }
        if ($out -match '^full advised') { Write-Warning 'A full check is advised for these changes (see above). Deploying the fast build anyway; run npm run quality:full before a release.' }
    }
    if (-not $NoBuild) {
        npm run "build:$buildProfile"
        if ($LASTEXITCODE -ne 0) { throw "The $buildProfile build failed." }
    }
    npm --prefix mcp-server run build 2>&1 | Select-Object -Last 3
    if ($LASTEXITCODE -ne 0) { throw 'The mcp-server build failed.' }
} finally {
    Pop-Location
}
if (-not (Test-Path $exe)) { throw "No $buildProfile build at $exe" }

Stop-App
New-Item -ItemType Directory -Force "$InstallDir\mcp-server" | Out-Null
if (Test-Path "$InstallDir\llm-wiki.exe") { Copy-Item "$InstallDir\llm-wiki.exe" "$InstallDir\llm-wiki.exe.bak" -Force }
# Windows can keep the exe locked for a moment after the app has exited.
for ($try = 1; ; $try++) {
    try { Copy-Item $exe "$InstallDir\llm-wiki.exe" -Force -ErrorAction Stop; break }
    catch { if ($try -ge 10) { throw }; Start-Sleep -Seconds 1 }
}
Copy-Item "$repo\mcp-server\package.json" "$InstallDir\mcp-server\package.json" -Force
foreach ($dir in 'dist', 'node_modules') {
    robocopy "$repo\mcp-server\$dir" "$InstallDir\mcp-server\$dir" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy $dir failed ($LASTEXITCODE)" }
}
# The background worker and bundled plugins: Tauri copies these resources next to the build's exe.
$buildDir = Split-Path $exe -Parent
foreach ($dir in 'node', 'worker', 'plugins') {
    if (-not (Test-Path "$buildDir\$dir")) { throw "No $dir folder next to the build at $buildDir (run npm run build:$buildProfile)" }
    robocopy "$buildDir\$dir" "$InstallDir\$dir" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy $dir failed ($LASTEXITCODE)" }
}
if ((Get-FileHash $exe).Hash -ne (Get-FileHash "$InstallDir\llm-wiki.exe").Hash) { throw 'The installed exe differs from the build.' }

Start-Process "$InstallDir\llm-wiki.exe"
$up = $false
for ($i = 0; $i -lt 60 -and -not $up; $i++) {
    Start-Sleep -Milliseconds 500
    $up = [bool]$(try { Invoke-RestMethod $health -TimeoutSec 3 } catch { $null })
}
Write-Host "Deployed the $buildProfile build$(if ($SkipChecks) { ' WITHOUT checks' }); the app is $(if ($up) { 'running' } else { 'starting (its API did not answer within 30 s; check the window)' })."
# robocopy leaves exit code 1 (files copied) behind; the deploy succeeded.
exit 0
