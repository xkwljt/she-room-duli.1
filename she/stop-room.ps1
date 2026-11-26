$ports = @(8790, 8780)
$ids = @()
foreach ($p in $ports) {
  Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { $ids += $_.OwningProcess }
}
$ids = $ids | Sort-Object -Unique
if (-not $ids) {
  Write-Host 'room server is not running'
} else {
  foreach ($id in $ids) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -like '*serve.mjs*') {
      Write-Host "stopping room server PID $id"
      Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    } else {
      Write-Host "skipping PID $id (not the room server)"
    }
  }
}
