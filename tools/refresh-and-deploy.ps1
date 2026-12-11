<#
    Refresh the data and publish it, unattended. Runs every 3 hours via
    tools\install-refresh-task.ps1.

    This is what makes the dashboard "always up": the snapshots it writes live
    on Vercel's CDN, so the default view keeps serving even when this laptop is
    off, asleep, or off the VPN. Only custom filters need the live backend.

    Order matters. Each step is a precondition for the next, and the script
    stops rather than publishing something wrong:

      1. VPN reachable?          no  -> exit, nothing to do
      2. Backend up?             no  -> start it, wait for the dataset
      3. Dataset refreshed       (blocks until Trino answers)
      4. DAU + funnel present    (they load behind the request; wait for them)
      5. Snapshots written       snap.py REFUSES to write an incomplete bundle
      6. Deploy                  only if 5 succeeded

    Step 5 is the guard that matters: on 10 Sep a build whose DAU query had hung
    wrote a 12-key bundle with no `dau` / `funnel`, and it went live unnoticed —
    the Overview traffic card and the whole funnel page rendered empty.
#>
param(
    [int]$MaxWaitMinutes = 40,
    [switch]$SkipDeploy,
    # The PW Store Funnel page is hidden and its data frozen (9 Oct 2026), so a
    # routine refresh neither waits for the funnel nor republishes it — snap.py
    # carries the last published block forward. Pass -WithFunnel to refresh it.
    [switch]$WithFunnel
)
$ErrorActionPreference = 'Stop'
$repo  = Split-Path -Parent $PSScriptRoot
$trial = Join-Path $repo 'trial'
$log   = Join-Path $env:TEMP 'pw-refresh.log'

function Say($m) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
    Add-Content -Path $log -Value $line -Encoding utf8
    Write-Host $line
}

function Test-Backend {
    try {
        $r = Invoke-WebRequest 'http://127.0.0.1:8000/api/health' -UseBasicParsing -TimeoutSec 10
        return $r.StatusCode -eq 200
    } catch { return $false }
}

# ── Single instance ──────────────────────────────────────────────────────────
# A manual run and the 3-hourly scheduled one collided on 18 Sep: both warmed
# the dataset, both called snap.py, and one shell wedged between steps with the
# deploy never firing. They also compete for the CPU of a machine that has
# little to spare. A system-wide mutex makes the second one stand down.
$mutex = New-Object System.Threading.Mutex($false, 'Global\PWOrdersRefresh')
if (-not $mutex.WaitOne(0)) {
    Say 'Another refresh is already running - standing down (nothing to do).'
    exit 0
}
try {

Say '--- refresh started ---' 

# ── 1. VPN ───────────────────────────────────────────────────────────────────
# Trino is only reachable on the VPN.
# TCP alone is not proof (it answers even when the tunnel is down and TLS dies),
# but a failure here is conclusive: nothing downstream can work.
# The host comes from the gitignored trial\scripts\llm.env (TRINO_HOST), never
# from this file: internal hostnames must not be committed (security review F-15).
$trinoHost = $null
$llmEnv = Join-Path $PSScriptRoot '..\trial\scripts\llm.env'
if (Test-Path $llmEnv) {
    $line = Select-String -Path $llmEnv -Pattern '^\s*TRINO_HOST\s*=' | Select-Object -First 1
    if ($line) { $trinoHost = ($line.Line -split '=', 2)[1].Trim().Trim('"').Trim("'") }
}
if (-not $trinoHost) {
    Say 'TRINO_HOST is not set in trial\scripts\llm.env - cannot check the VPN; skipping this run.'
    exit 0
}
try {
    $vpn = (Test-NetConnection $trinoHost -Port 443 -WarningAction SilentlyContinue).TcpTestSucceeded
} catch { $vpn = $false }
if (-not $vpn) {
    Say 'VPN/Trino unreachable - skipping this run (the CDN keeps serving the last good snapshot).'
    exit 0
}
Say 'VPN reachable.'

# ── 2. Backend ───────────────────────────────────────────────────────────────
if (-not (Test-Backend)) {
    Say 'Backend not responding - starting it.'
    $scripts = Join-Path $trial 'scripts'
    $out = Join-Path $env:TEMP ('pw-api-{0}.out.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    $err = [IO.Path]::ChangeExtension($out, 'err.log')
    Start-Process -FilePath 'C:\Python314\python.exe' -ArgumentList '-u','api.py' `
        -WorkingDirectory $scripts -RedirectStandardOutput $out -RedirectStandardError $err `
        -WindowStyle Hidden | Out-Null
    $deadline = (Get-Date).AddMinutes(3)
    while ((Get-Date) -lt $deadline -and -not (Test-Backend)) { Start-Sleep -Seconds 5 }
    if (-not (Test-Backend)) { Say 'Backend did not come up - aborting.'; exit 1 }
    Say "Backend started (log: $out)."
}

# ── 3-4. Warm the dataset, then wait for the blocks that load behind it ──────
# DAU and the funnel are fetched from Trino on their own threads (deliberately,
# so a hung query cannot freeze a response). They are NOT in the first bundle,
# so snapshotting immediately would publish a page with no traffic card and an
# empty funnel. Poll until they are in hand.
Push-Location $trial
try {
    $py = @'
import json, sys, time, urllib.request
EXCL = ['Cancelled','cancelled','CANCELLED',
        'Refunded',
        'returned','Returned',
        'Shipped & Returned',
        'RETURN','Customer Return',
        'Return - Shopify',
        'RTO','RTO - Shopify',
        'Lost','lost',
        'rejected','Rejected',
        'unfulfillable','Unfulfillable','UNFULFILLABLE']
import datetime
yest = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
f = {'dateFrom': '2026-04-01', 'dateTo': yest, 'lineStatusesExclude': EXCL}

def hit(parts, timeout=2400):
    req = urllib.request.Request('http://127.0.0.1:8000/api/v1/summary',
        data=json.dumps({'filters': f, 'parts': parts}).encode(),
        headers={'Content-Type': 'application/json'})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read())

t0 = time.time()
m = hit('meta')['meta']
print('dataset: %s rows through %s (%.0fs)' % (format(m.get('totalRows',0), ','), m.get('maxDate'), time.time()-t0))

# The dataset is served STALE-WHILE-REVALIDATE: the call above returns the old
# frame straight away while a reload runs behind it. Taking that as "loaded"
# published data through 23 Sep on 25 Sep while the reload, which reached
# 25 Sep, was still in flight. Wait for the reload to actually finish.
def health():
    try:
        with urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=30) as r:
            return json.loads(r.read())
    except Exception:
        return {}

h = health()
if h.get('datasetRefreshing'):
    print('  a dataset reload is in flight - waiting for it (snapshotting now would publish the OLD frame)')
    stop = time.time() + int(sys.argv[1]) * 60
    while time.time() < stop:
        time.sleep(20)
        h = health()
        if not h.get('datasetRefreshing'):
            break
        print('    still loading... (serving %s rows through %s meanwhile)'
              % (format(h.get('datasetRows', 0), ','), h.get('datasetMaxDate')))
    if h.get('datasetRefreshing'):
        print('TIMEOUT waiting for the dataset reload'); sys.exit(2)
    m = hit('meta')['meta']
    print('  reload finished: %s rows through %s' % (format(m.get('totalRows',0), ','), m.get('maxDate')))

want_funnel = len(sys.argv) > 2 and sys.argv[2] == 'funnel'
deadline = time.time() + int(sys.argv[1]) * 60
while time.time() < deadline:
    b = hit('meta,metrics,date')
    fn = b.get('funnel') or {}
    ok_dau = bool(b.get('dau'))
    # want_funnel=False: the funnel page is hidden and its data frozen, so its
    # (very slow) query is not something this refresh waits on.
    ok_fun = True if not want_funnel else (bool(fn) and not fn.get('periodPending'))
    print('  dau=%s funnel=%s%s' % (ok_dau, ok_fun,
          '' if not fn else ' (cvr %s%%)' % (fn.get('rates') or {}).get('overallCvr')))
    if ok_dau and ok_fun:
        print('READY'); sys.exit(0)
    time.sleep(60)
print('TIMEOUT waiting for %s' % ('dau/funnel' if want_funnel else 'dau')); sys.exit(2)
'@
    $pyFile = Join-Path $env:TEMP 'pw-warm.py'
    Set-Content -Path $pyFile -Value $py -Encoding utf8
    Say 'Warming dataset and waiting for DAU + funnel...'
    $env:UPDATE_FUNNEL = if ($WithFunnel) { '1' } else { '0' }
    if (-not $WithFunnel) {
        Say 'Funnel is FROZEN (page hidden) - not waiting for it; the last published block is carried forward. Use -WithFunnel to refresh it.'
    }
    & python $pyFile $MaxWaitMinutes $(if ($WithFunnel) { 'funnel' } else { 'nofunnel' }) 2>&1 |
        ForEach-Object { Say "  $_" }
    if ($LASTEXITCODE -ne 0) {
        Say 'DAU/funnel did not arrive - NOT publishing (last good snapshot stays live).'
        exit 1
    }

    # ── 5. Snapshots — snap.py exits non-zero on an incomplete bundle ────────
    $snap = Join-Path $PSScriptRoot 'snap.py'
    if (-not (Test-Path $snap)) { Say "snap.py missing at $snap - aborting."; exit 1 }
    Say 'Building snapshots...'
    & python $snap 2>&1 | ForEach-Object { Say "  $_" }
    if ($LASTEXITCODE -ne 0) { Say 'Snapshot incomplete - NOT publishing.'; exit 1 }
    # Batches Info page snapshot. Fail-soft: never blocks the orders publish.
    $snapB = Join-Path $PSScriptRoot 'snap_batches.py'
    if (Test-Path $snapB) { & python $snapB 2>&1 | ForEach-Object { Say "  $_" } }

    Say 'Rebuilding daily report CSV...'
    & python (Join-Path $trial 'scripts\daily_report.py') --csv --out (Join-Path $trial 'public\data\daily_report.csv') 2>&1 |
        # Keep the last 2 lines, plus any failure/skip line from earlier (the 1P
        # section is optional and used to vanish from the report silently).
        ForEach-Object -Begin { $all = @() } -Process { $all += "$_" } -End {
            $all | Where-Object { $_ -match 'skipped|SKIPPED|failed' } | ForEach-Object { Say "  $_" }
            $all | Select-Object -Last 2 | ForEach-Object { Say "  $_" }
        }

    # ── 6. Publish ──────────────────────────────────────────────────────────
    if ($SkipDeploy) { Say 'SkipDeploy set - stopping before publish.'; exit 0 }

    # Call the globally installed vercel.cmd directly, NOT `npx vercel`.
    # Under the scheduler there is no TTY and npx blocks contacting the npm
    # registry: the 18:22 run on 11 Sep logged "Deploying to Vercel..." and then
    # hung indefinitely, leaving the task at result=1 with nothing published.
    $vercel = Join-Path $env:APPDATA 'npm\vercel.cmd'
    # No `npx vercel` fallback (security revalidation E-12): it would download
    # and run an unpinned CLI with the deploy token in reach.
    if (-not (Test-Path $vercel)) { Say 'vercel CLI is not installed (npm i -g vercel) - not deploying.'; exit 1 }
    Say "Deploying to Vercel (via $vercel)..."

    # Hard timeout as well, so a hung CLI cannot wedge the task until the next
    # run. 15 minutes is generous; a normal deploy is under two.
    $args = @('deploy','--prod','--yes')
    $outFile = Join-Path $env:TEMP 'pw-deploy.out'
    $p = Start-Process -FilePath $vercel -ArgumentList $args -WorkingDirectory $trial `
            -RedirectStandardOutput $outFile -RedirectStandardError "$outFile.err" `
            -NoNewWindow -PassThru
    if (-not $p.WaitForExit(15 * 60 * 1000)) {
        try { $p.Kill() } catch {}
        Say 'Deploy TIMED OUT after 15 min - killed. Snapshots are on disk; next run will retry.'
        exit 1
    }
    # The parameterless overload after the timed one: without it ExitCode can
    # come back empty (redirected streams are still draining), which made a
    # SUCCESSFUL deploy log "Deploy failed (exit )" on 12 Sep.
    $p.WaitForExit()
    $code = $p.ExitCode

    # Judge success on what the CLI actually EMITTED, not on the exit code.
    #
    # Two things make the exit code useless here: Start-Process -PassThru with
    # redirected streams often hands back an empty ExitCode, and when stdout is
    # a FILE rather than a TTY the CLI prints only the deployment URL - no
    # `"readyState": "READY"` JSON, which is what the old check looked for. So
    # three successful scheduled deploys on 17 Sep were all logged as
    # "Deploy failed (exit )" while the dashboard had in fact updated.
    #
    # Progress goes to stderr, so stderr is NOT evidence of failure.
    $so = (Get-Content $outFile -Raw -EA SilentlyContinue)
    $se = (Get-Content "$outFile.err" -Raw -EA SilentlyContinue)
    $both = "$so`n$se"
    $ok = ($code -eq 0) -or
          ($both -match 'Aliased') -or
          ($both -match '"readyState":\s*"READY"') -or
          ($both -match 'https://[a-z0-9-]+\.vercel\.app')
    if ($so) { Say ("  " + (($so -split "`n" | Where-Object { $_ -match 'vercel\.app' } | Select-Object -Last 1))) }
    if ($se -match '(?m)^.*Aliased.*$') { Say ("  " + $Matches[0].Trim()) }
    if (-not $ok) {
        Say "Deploy failed (exit $code)."
        ($se -split "`n" | Select-Object -Last 5) | ForEach-Object { Say "  ! $_" }
        exit 1
    }
    Say 'Deployed.'
} finally {
    Pop-Location
}
Say '--- refresh finished ---'

} finally {
    # Always release, even on an early exit, or every later run stands down.
    try { $mutex.ReleaseMutex() } catch { }
    $mutex.Dispose()
}
