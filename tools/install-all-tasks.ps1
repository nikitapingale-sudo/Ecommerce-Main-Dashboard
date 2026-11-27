<#
    Register everything that keeps the dashboard running unattended.

    Three tasks, each fixing a failure we have actually had:

      PW-Orders-Backend    every 5 min     start api.py if it is not answering
      PW-Orders-Watchdog   every 15 min    detect a dead tunnel and repair it
      PW-Orders-Refresh    every 3 hours   refresh data, rebuild CDN snapshots,
                                           deploy

    Uses schtasks.exe, NOT Register-ScheduledTask: on this machine the CIM
    cmdlet is denied to non-admins ("Access is denied", HRESULT 0x80070005)
    while the legacy exe registers fine. So this needs no elevation.

    The backend runs on a 5-minute poll rather than /SC ONLOGON because
    ONLOGON is the one schedule type this account may not register. That is
    the better design regardless: run-backend.cmd exits immediately when
    /api/health answers, so the same task both starts it after a reboot AND
    restarts it if it ever dies — which a logon trigger would not.

    Run once:      powershell -ExecutionPolicy Bypass -File tools\install-all-tasks.ps1
    Remove:        ... -File tools\install-all-tasks.ps1 -Uninstall
    Re-running is safe; /F replaces an existing task of the same name.
#>
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$tools = $PSScriptRoot
$TASKS = @(
    @{ Name = 'PW-Orders-Backend';  Cmd = 'run-backend.cmd';  Args = @('/SC','MINUTE','/MO','5') },
    @{ Name = 'PW-Orders-Watchdog'; Cmd = 'run-watchdog.cmd'; Args = @('/SC','MINUTE','/MO','15') },
    # Anchored at 06:00 and repeating every 3h -> 06/09/12/15/18/21/00/03.
    @{ Name = 'PW-Orders-Refresh';  Cmd = 'run-refresh.cmd';  Args = @('/SC','HOURLY','/MO','3','/ST','06:00') }
)

if ($Uninstall) {
    foreach ($t in $TASKS) {
        schtasks /Delete /TN $t.Name /F 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { Write-Host "removed    $($t.Name)" }
    }
    Write-Host 'All tasks removed.'
    exit 0
}

foreach ($t in $TASKS) {
    $exe = Join-Path $tools $t.Cmd
    if (-not (Test-Path $exe)) { throw "Missing wrapper: $exe" }
    $argv = @('/Create','/TN',$t.Name,'/TR',"`"$exe`"") + $t.Args + @('/F')
    $out = & schtasks @argv 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-Host "FAILED     $($t.Name): $out"
    } else {
        Write-Host "installed  $($t.Name)"
        # schtasks /Create leaves "start only on AC power" and "stop if going on
        # batteries" ON. On a laptop that kills ngrok the moment it is unplugged
        # and refuses every restart (0x800710E0) until it is plugged back in -
        # the dashboard then shows "live backend could not be reached" (24 Nov
        # 2026). Editing an existing task's settings is allowed without admin.
        try {
            $k = Get-ScheduledTask -TaskName $t.Name -ErrorAction Stop
            $k.Settings.DisallowStartIfOnBatteries = $false
            $k.Settings.StopIfGoingOnBatteries = $false
            # A hung watchdog blocks every later run (no parallel instances), so
            # it must never live long: it hung for 35 h on 24-25 Nov 2026.
            if ($t.Name -eq 'PW-Orders-Watchdog') { $k.Settings.ExecutionTimeLimit = 'PT10M' }
            Set-ScheduledTask -InputObject $k -ErrorAction Stop | Out-Null
        } catch {
            Write-Host "  WARNING: could not allow $($t.Name) on battery: $($_.Exception.Message)"
        }
    }
}

Write-Host ''
Write-Host 'Current state:'
foreach ($t in $TASKS) {
    $q = schtasks /Query /TN $t.Name /FO LIST 2>&1 | Select-String 'Status|Next Run Time'
    Write-Host ("  {0}" -f $t.Name)
    $q | ForEach-Object { Write-Host ("     " + $_.ToString().Trim()) }
}
Write-Host ''
Write-Host 'Logs:'
Write-Host "  watchdog : $env:TEMP\pw-tunnel-watchdog.log"
Write-Host "  refresh  : $env:TEMP\pw-refresh.log"
Write-Host "  backend  : $env:TEMP\pw-api.out.log"
Write-Host ''
Write-Host 'NOTE: these run while you are signed in, and resume by themselves after'
Write-Host '      a reboot once you log back in (the backend task polls every 5 min,'
Write-Host '      so it restarts the API without you doing anything). They do NOT run'
Write-Host '      on a signed-out machine - for that an admin must re-register them'
Write-Host '      with an S4U principal.'
