<#
.SYNOPSIS
  Packages CircuitLens into a local .vsix (using Python's built-in zipfile, zero downloads)
  and registers it cleanly in your regular VS Code via `code --install-extension`.
#>
$ErrorActionPreference = "Stop"

$sourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$packScript = Join-Path $sourceDir "scripts\pack_vsix.py"

python -I $packScript
if ($LASTEXITCODE -ne 0) { throw "CircuitLens packaging failed." }
$package = Get-Content -Raw -LiteralPath (Join-Path $sourceDir "package.json") | ConvertFrom-Json
$vsixPath = Join-Path $sourceDir "$($package.name)-$($package.version).vsix"

code --install-extension $vsixPath --force
if ($LASTEXITCODE -ne 0) { throw "VS Code could not install CircuitLens." }

Write-Host ""
Write-Host "CircuitLens is now officially installed in your regular VS Code!" -ForegroundColor Green
Write-Host "Reload VS Code (Ctrl+Shift+P -> Developer: Reload Window), then click:"
Write-Host "  - The circuit-board icon in the top-right of any .py file, OR"
Write-Host "  - 'CircuitLens' in the bottom-right status bar."
