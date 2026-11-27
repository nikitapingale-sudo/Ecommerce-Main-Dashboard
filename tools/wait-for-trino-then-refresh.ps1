<#
    Poll Trino until a REAL query succeeds, then run the normal refresh.

    Written 30 Sep 2026: the B2B sheet came back (16,695 rows, September
    Rs 6.53 Cr) while the VPN was down, so the new data could not be loaded.
    Rather than have someone watch for the VPN and re-ask, this waits.

    A TCP check is NOT enough — the host answers on 443 with the tunnel down
    and every query then dies with a reset. Only a real SELECT proves it.
#>
param([int]$MaxHours = 6, [int]$EveryMinutes = 3)
$ErrorActionPreference = 'Stop'
$repo    = Split-Path -Parent $PSScriptRoot
$scripts = Join-Path $repo 'trial\scripts'
$log     = Join-Path $env:TEMP 'pw-wait-trino.log'
function Say($m) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
    Add-Content -Path $log -Value $line -Encoding utf8; Write-Host $line
}
$probe = Join-Path $env:TEMP 'pw-trino-probe.py'
Set-Content -Path $probe -Encoding utf8 -Value @'
import sys
sys.path.insert(0, sys.argv[1])
import dbm
try:
    c = dbm.trino_prod_conn(); cur = c.cursor(); cur.execute('SELECT 1'); cur.fetchall(); c.close()
    sys.exit(0)
except Exception:
    sys.exit(1)
'@
Say "waiting for Trino (up to $MaxHours h, checking every $EveryMinutes min)..."
$deadline = (Get-Date).AddHours($MaxHours)
while ((Get-Date) -lt $deadline) {
    & python $probe $scripts *> $null
    if ($LASTEXITCODE -eq 0) {
        Say 'Trino is answering - running the refresh now.'
        & (Join-Path $PSScriptRoot 'refresh-and-deploy.ps1') 2>&1 |
            ForEach-Object { Say "  $_" }
        Say "refresh finished (exit $LASTEXITCODE)."
        exit $LASTEXITCODE
    }
    Start-Sleep -Seconds ($EveryMinutes * 60)
}
Say 'gave up waiting for Trino - nothing published.'
exit 2
