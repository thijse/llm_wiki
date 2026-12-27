$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$testProj = Join-Path $repoRoot 'plugins-dotnet\LlmWiki.PluginTests\LlmWiki.PluginTests.csproj'
$connProj = Join-Path $repoRoot 'plugins-dotnet\LlmWiki.OutlookConnector\LlmWiki.OutlookConnector.csproj'
$mailOutDir = Join-Path $repoRoot 'examples\plugins\outlook-mail-csharp\bin'
$meetingsOutDir = Join-Path $repoRoot 'examples\plugins\outlook-meetings-csharp\bin'
$peopleOutDir = Join-Path $repoRoot 'examples\plugins\outlook-people-csharp\bin'

Write-Host 'Building and running C# plugin SDK, mail, calendar, and people tests...'
dotnet run --project $testProj -c Release
if ($LASTEXITCODE -ne 0) { throw "C# plugin tests failed with exit code $LASTEXITCODE" }

Write-Host 'Publishing LlmWiki.OutlookConnector...'
dotnet publish $connProj -c Release -o $mailOutDir -p:PublishReadyToRun=false --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

foreach ($destDir in @($meetingsOutDir, $peopleOutDir)) {
    New-Item -ItemType Directory -Force $destDir | Out-Null
    robocopy $mailOutDir $destDir /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy to $destDir failed ($LASTEXITCODE)" }
}

Write-Host "Published to $mailOutDir, $meetingsOutDir, and $peopleOutDir"
exit 0
