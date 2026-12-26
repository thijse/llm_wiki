$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$testProj = Join-Path $repoRoot 'plugins-dotnet\LlmWiki.PluginTests\LlmWiki.PluginTests.csproj'
$connProj = Join-Path $repoRoot 'plugins-dotnet\LlmWiki.OutlookConnector\LlmWiki.OutlookConnector.csproj'
$outDir = Join-Path $repoRoot 'examples\plugins\outlook-mail-csharp\bin'

Write-Host 'Building and running C# plugin SDK & mail tests...'
dotnet run --project $testProj -c Release
if ($LASTEXITCODE -ne 0) { throw "C# plugin tests failed with exit code $LASTEXITCODE" }

Write-Host 'Publishing LlmWiki.OutlookConnector...'
dotnet publish $connProj -c Release -o $outDir -p:PublishReadyToRun=false --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

Write-Host "Published to $outDir"
