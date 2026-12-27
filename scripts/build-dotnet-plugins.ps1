$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$testProj = Join-Path $repoRoot 'plugins-dotnet\LlmWiki.PluginTests\LlmWiki.PluginTests.csproj'
$connProj = Join-Path $repoRoot 'plugins-dotnet\LlmWiki.OutlookConnector\LlmWiki.OutlookConnector.csproj'
$mailOutDir = Join-Path $repoRoot 'examples\plugins\outlook-mail-csharp\bin'
$meetingsOutDir = Join-Path $repoRoot 'examples\plugins\outlook-meetings-csharp\bin'

Write-Host 'Building and running C# plugin SDK, mail, and calendar tests...'
dotnet run --project $testProj -c Release
if ($LASTEXITCODE -ne 0) { throw "C# plugin tests failed with exit code $LASTEXITCODE" }

Write-Host 'Publishing LlmWiki.OutlookConnector...'
dotnet publish $connProj -c Release -o $mailOutDir -p:PublishReadyToRun=false --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

New-Item -ItemType Directory -Force $meetingsOutDir | Out-Null
robocopy $mailOutDir $meetingsOutDir /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy to $meetingsOutDir failed ($LASTEXITCODE)" }

Write-Host "Published to $mailOutDir and $meetingsOutDir"
exit 0
