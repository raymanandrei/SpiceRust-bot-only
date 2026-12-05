# External supervisor for competition day: restarts SIMUN if the process ever exits.
# Usage (from the simun folder):  powershell -ExecutionPolicy Bypass -File tools\run.ps1
# Before: copy .env.example to .env and set SIMUN_URL / SIMUN_KEY. Disable sleep, plug in power.
$ErrorActionPreference = 'Continue'
Set-Location (Join-Path $PSScriptRoot '..')
powercfg /change standby-timeout-ac 0 2>$null
$n = 0
while ($true) {
  $n++
  Write-Host "[run.ps1] start #$n $(Get-Date -Format o)"
  node src/main.mjs
  $code = $LASTEXITCODE
  Write-Host "[run.ps1] SIMUN exited with code $code"
  if ($code -eq 3) { Write-Host "[run.ps1] V0 failed (config/key). Fix .env and restart manually."; break }
  Start-Sleep -Seconds 2
}
