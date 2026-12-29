param([switch]$Uninstall)

$ErrorActionPreference = "Stop"
$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$valueName = "CodexMultiCallAutoHeal"
$bridgeDir = Join-Path $env:USERPROFILE ".codex\codex-multi-call-bridge"
$vbs = Join-Path $bridgeDir "auto-heal-watcher.vbs"
$lock = Join-Path $bridgeDir "auto-heal-watcher.lock"

if ($Uninstall) {
    Remove-ItemProperty -Path $runKey -Name $valueName -ErrorAction SilentlyContinue
    if (Test-Path $lock) {
        $watcherPid = [int](Get-Content $lock -ErrorAction SilentlyContinue)
        if ($watcherPid -gt 0) { Stop-Process -Id $watcherPid -Force -ErrorAction SilentlyContinue }
        Remove-Item $lock -Force -ErrorAction SilentlyContinue
    }
    Write-Output (ConvertTo-Json @{ installed = $false; runValue = $valueName } -Compress)
    exit 0
}

$watcher = Join-Path $PSScriptRoot "auto-heal-watcher.mjs"
$node = (Get-Command node -ErrorAction Stop).Source
New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null

$vbsText = @"
Set sh = CreateObject("WScript.Shell")
sh.Run """$node"" ""$watcher""", 0, False
"@
Set-Content -Path $vbs -Value $vbsText -Encoding ASCII
$command = 'wscript.exe //B "' + $vbs + '"'
Set-ItemProperty -Path $runKey -Name $valueName -Value $command

# Stop a previous watcher instance so the new one can take the lock.
if (Test-Path $lock) {
    $oldPid = [int](Get-Content $lock -ErrorAction SilentlyContinue)
    if ($oldPid -gt 0) { Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue }
    Remove-Item $lock -Force -ErrorAction SilentlyContinue
}
Start-Process -FilePath "wscript.exe" -ArgumentList @("//B", ('"' + $vbs + '"')) -WindowStyle Hidden
Write-Output (ConvertTo-Json @{ installed = $true; runValue = $valueName; command = $command; watcher = $watcher; node = $node } -Compress)
