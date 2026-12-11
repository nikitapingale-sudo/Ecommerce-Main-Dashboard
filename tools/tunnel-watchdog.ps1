<#
    Detect a dead tunnel and repair it automatically.

    The quick tunnel fails in a way that is invisible from the outside: the
    cloudflared process stays in the task list, but its control stream drops and
    the *.trycloudflare.com hostname stops resolving. Checking "is cloudflared
    running" therefore tells you nothing - this script checks the thing that
    actually matters, which is whether the dashboard can reach its API.

    Runs every 15 minutes via tools\install-watchdog.ps1. Silent when healthy.

    Deliberately conservative:
      - If the BACKEND is down it does nothing. Restarting a tunnel in front of
        a dead backend produces a healthy-looking tunnel that still serves 502s,
        which is harder to diagnose than an obvious outage.
      - It will not restart more than MaxRepairsPerDay times, so a persistent
        fault surfaces as an outage instead of an endless deploy loop.
#>

param(
    [int]$MaxRepairsPerDay = 6,
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

$repo    = Split-Path -Parent $PSScriptRoot
$log     = Join-Path $env:TEMP 'pw-tunnel-watchdog.log'
$state   = Join-Path $env:TEMP 'pw-tunnel-watchdog.state'
# Probe the ngrok domain directly. The Vercel URL cannot be used any more: since
# the sign-in gate (F-01) /api/* on Vercel answers 401 to anyone without a
# session, so the watchdog read every check as "dead" and bounced a healthy
# tunnel up to 6 times a day - each bounce a burst of API 502s for viewers.
# This is the same host Vercel's TUNNEL_URL points at (fixed ngrok domain).
#
# The hostname is NOT written in this file (security revalidation E-02: a public
# tunnel hostname must not sit in the repository). It is read from the
# PW_TUNNEL_URL environment variable, or from tools\tunnel-url.local.txt, which
# is gitignored and holds just the base URL, e.g. https://<name>.ngrok-free.dev
$tunnelBase = $env:PW_TUNNEL_URL
$tunnelFile = Join-Path $PSScriptRoot 'tunnel-url.local.txt'
if (-not $tunnelBase -and (Test-Path $tunnelFile)) {
    $tunnelBase = (Get-Content $tunnelFile -TotalCount 1).Trim()
}
if (-not $tunnelBase) {
    $line = '{0}  no tunnel URL configured (set PW_TUNNEL_URL or create tools\tunnel-url.local.txt) - cannot check.' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
    Add-Content -Path $log -Value $line -Encoding utf8
    Write-Host $line
    exit 5
}
$publicUrl = $tunnelBase.TrimEnd('/') + '/api/health'
$probeHeaders = @{ 'ngrok-skip-browser-warning' = 'true' }

function Say($m) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
    Add-Content -Path $log -Value $line -Encoding utf8
    Write-Host $line
}

# ── Is the public endpoint healthy? Two attempts: the first DNS lookup of a
#    fresh hostname often times out on this network, and a single failure is
#    not evidence of a dead tunnel. ────────────────────────────────────────────
$healthy = $false
foreach ($i in 1..2) {
    try {
        $r = Invoke-WebRequest -Uri $publicUrl -Headers $probeHeaders -TimeoutSec 45 -UseBasicParsing
        if ($r.StatusCode -eq 200) { $healthy = $true; break }
    } catch { Start-Sleep -Seconds 5 }
}

if ($healthy) {
    # The common case. Stay out of the log - a line every 15 minutes would bury
    # the repairs that actually matter. Stamp a heartbeat file instead, so
    # "is the watchdog even running?" has an answer without log noise:
    #   Get-Item $env:TEMP\pw-tunnel-watchdog.alive | Select LastWriteTime
    Set-Content -Path (Join-Path $env:TEMP 'pw-tunnel-watchdog.alive') `
                -Value (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') -Encoding utf8
    exit 0
}

Say 'public API is NOT healthy'

# ── Backend first. If it is down, a tunnel restart cannot help. ──────────────
try {
    $null = Invoke-RestMethod -Uri 'http://127.0.0.1:8000/api/health' -TimeoutSec 15
    Say 'backend is up, so the tunnel is the problem'
} catch {
    # Start it rather than just reporting it: on 28 Nov the backend was down
    # from boot until ~13:11 while this script logged "DOWN" twice and did
    # nothing. run-backend.cmd is idempotent (exits if api.py is running), so a
    # backend that is merely busy is never doubled up.
    $runBackend = Join-Path $PSScriptRoot 'run-backend.cmd'
    if (-not $WhatIf -and (Test-Path $runBackend)) {
        Say 'backend is DOWN - starting it via run-backend.cmd; tunnel left alone'
        Start-Process -FilePath $runBackend -WindowStyle Hidden
    } else {
        Say 'backend is DOWN - not touching the tunnel. Start it with: python scripts/api.py'
    }
    exit 1
}

# ── Rate-limit repairs so a persistent fault does not loop all day. ─────────
$today = (Get-Date).ToString('yyyy-MM-dd')
$count = 0
if (Test-Path $state) {
    $parts = (Get-Content $state -Raw).Trim() -split ','
    if ($parts.Count -eq 2 -and $parts[0] -eq $today) { $count = [int]$parts[1] }
}

if ($count -ge $MaxRepairsPerDay) {
    Say "already repaired $count times today (limit $MaxRepairsPerDay) - standing down."
    Say 'A tunnel failing this often is not a blip. Host the backend properly.'
    exit 2
}

if ($WhatIf) { Say 'WhatIf: would restart the ngrok agent'; exit 0 }

Say ("repairing (attempt {0} today)..." -f ($count + 1))
Set-Content -Path $state -Value ("{0},{1}" -f $today, ($count + 1)) -Encoding utf8

# Repair is now just "bounce the agent".
#
# It used to run restart-tunnel.ps1, which had to rewrite vercel.json with the
# new hostname and redeploy, because a Cloudflare QUICK tunnel gets a fresh
# random *.trycloudflare.com name on every start. That redeploy was the slow,
# risky part — on 11 Sep it published a half-built snapshot.
#
# ngrok keeps the same domain across restarts, so Vercel never needs touching:
# TUNNEL_URL is set once and the /api/tunnel proxy points at it forever.
# Killing the agent is enough; PW-Orders-Tunnel restarts it within 5 minutes,
# and we start it here directly so the outage is seconds rather than minutes.
Get-Process ngrok -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3
$runNgrok = Join-Path $PSScriptRoot 'run-ngrok.cmd'
if (Test-Path $runNgrok) {
    # Start-Process, NOT `& cmd /c ... | ForEach-Object`: ngrok (started with
    # `start /B`) inherits a piped stdout and never closes it, so the pipeline
    # waited on ngrok forever. The watchdog then hung for 35 hours (24-25 Nov
    # 2026) and, since the task will not start a second instance while one is
    # running, nothing watched the tunnel while it sat dead (ERR_NGROK_3200).
    Start-Process -FilePath $runNgrok -WindowStyle Hidden
    Start-Sleep -Seconds 12
} else {
    Say "run-ngrok.cmd missing at $runNgrok - cannot repair."
    exit 4
}

# ── Confirm the repair actually worked. ─────────────────────────────────────
Start-Sleep -Seconds 5
try {
    $r = Invoke-WebRequest -Uri $publicUrl -Headers $probeHeaders -TimeoutSec 45 -UseBasicParsing
    if ($r.StatusCode -eq 200) { Say 'repaired - API is answering again'; exit 0 }
} catch { }

Say 'repair did not restore the API; will try again on the next run'
exit 3
