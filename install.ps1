# local-agent-skill installer (Windows PowerShell)

$ErrorActionPreference = "Stop"

$extDir  = "$env:USERPROFILE\.copilot\extensions\local-agent"
$skillDir = "$env:USERPROFILE\.copilot\skills\local-agent"

Write-Host "Installing local-agent-skill..." -ForegroundColor Cyan

# Extension
New-Item -ItemType Directory -Force -Path $extDir | Out-Null
Copy-Item -Force "$PSScriptRoot\extension.mjs" "$extDir\extension.mjs"
Write-Host "  [✓] Extension  → $extDir\extension.mjs" -ForegroundColor Green

# Skill
New-Item -ItemType Directory -Force -Path $skillDir | Out-Null
Copy-Item -Force "$PSScriptRoot\SKILL.md" "$skillDir\SKILL.md"
Write-Host "  [✓] Skill      → $skillDir\SKILL.md" -ForegroundColor Green

Write-Host ""
Write-Host "Done. In GitHub Copilot CLI, run:" -ForegroundColor Cyan
Write-Host '  extensions_reload({})' -ForegroundColor Yellow
Write-Host ""
Write-Host "Then open the builder:" -ForegroundColor Cyan
Write-Host '  open_canvas({ canvasId: "local-agent-builder", instanceId: "my-agent" })' -ForegroundColor Yellow
Write-Host ""
Write-Host "Recommended Ollama model (optional):" -ForegroundColor Cyan
Write-Host "  ollama pull qwen2.5-coder:7b" -ForegroundColor Yellow
