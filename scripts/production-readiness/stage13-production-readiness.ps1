[CmdletBinding()]
param(
    [switch]$RunFocusedTests,
    [switch]$RunBuild,
    [switch]$RunDatabaseAudit
)

$ErrorActionPreference = 'Stop'

function Resolve-BackendRoot {
    $candidate = (Get-Location).Path
    if ((Test-Path -LiteralPath (Join-Path $candidate 'package.json')) -and
        (Test-Path -LiteralPath (Join-Path $candidate 'src'))) {
        return (Resolve-Path -LiteralPath $candidate).Path
    }
    if ((Test-Path -LiteralPath (Join-Path $candidate 'backend\package.json')) -and
        (Test-Path -LiteralPath (Join-Path $candidate 'backend\src'))) {
        return (Resolve-Path -LiteralPath (Join-Path $candidate 'backend')).Path
    }
    throw 'Run this script from the backend directory or its repository root.'
}

$BackendRoot = Resolve-BackendRoot
$ReportRoot = Join-Path $BackendRoot 'stage-reports'
New-Item -ItemType Directory -Path $ReportRoot -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$ReportPath = Join-Path $ReportRoot "stage13-readiness-$stamp.txt"
$script:Results = [System.Collections.Generic.List[object]]::new()

function Add-Result {
    param(
        [string]$Name,
        [ValidateSet('PASS', 'FAIL', 'WARN', 'INFO')][string]$Status,
        [string]$Detail
    )
    $script:Results.Add([pscustomobject]@{
        Check = $Name
        Status = $Status
        Detail = $Detail
    }) | Out-Null
}

function Get-SourceText {
    param([Parameter(Mandatory)][string]$RelativePath)
    $path = Join-Path $BackendRoot $RelativePath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        return $null
    }
    return Get-Content -LiteralPath $path -Raw
}

function Test-SourceMarker {
    param(
        [string]$Name,
        [string]$RelativePath,
        [string]$Pattern,
        [string]$SuccessDetail
    )
    $content = Get-SourceText -RelativePath $RelativePath
    if ($null -eq $content) {
        Add-Result $Name 'FAIL' "Missing file: $RelativePath"
        return
    }
    if ($content -match $Pattern) {
        Add-Result $Name 'PASS' $SuccessDetail
    }
    else {
        Add-Result $Name 'FAIL' "Expected integration marker was not found in $RelativePath"
    }
}

Write-Host "2xPredict Stage 13 production-readiness audit" -ForegroundColor Cyan
Write-Host "Backend: $BackendRoot"
Write-Host 'This audit does not change MongoDB data, indexes, .env values or PM2 processes.'

# Runtime and project metadata.
$node = Get-Command node -ErrorAction SilentlyContinue
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
if ($node) {
    $nodeVersion = (& node --version 2>$null | Out-String).Trim()
    Add-Result 'Node.js available' 'PASS' $nodeVersion
}
else {
    Add-Result 'Node.js available' 'FAIL' 'Node.js was not found on PATH.'
}
if ($npm) {
    $npmVersion = (& $npm.Source --version 2>$null | Out-String).Trim()
    Add-Result 'npm available' 'PASS' $npmVersion
}
else {
    Add-Result 'npm available' 'FAIL' 'npm was not found on PATH.'
}

$packagePath = Join-Path $BackendRoot 'package.json'
if (Test-Path -LiteralPath $packagePath) {
    try {
        $package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json
        $hasBuild = $null -ne $package.scripts.build
        $hasTest = $null -ne $package.scripts.test
        Add-Result 'Backend build script' $(if ($hasBuild) { 'PASS' } else { 'FAIL' }) $(if ($hasBuild) { 'package.json defines scripts.build.' } else { 'scripts.build is missing.' })
        Add-Result 'Backend test script' $(if ($hasTest) { 'PASS' } else { 'FAIL' }) $(if ($hasTest) { 'package.json defines scripts.test.' } else { 'scripts.test is missing.' })
    }
    catch {
        Add-Result 'Backend package.json' 'FAIL' "Could not parse package.json: $($_.Exception.Message)"
    }
}
else {
    Add-Result 'Backend package.json' 'FAIL' 'package.json is missing from the backend root.'
}

if (Test-Path -LiteralPath (Join-Path $BackendRoot 'node_modules')) {
    Add-Result 'Dependencies installed' 'PASS' 'node_modules directory exists.'
}
else {
    Add-Result 'Dependencies installed' 'WARN' 'node_modules is missing. Install the project lockfile dependencies before running tests/build.'
}

# Stage 2: exact active market whitelist.
$catalog = Get-SourceText 'src/odds/catalog/football-market-catalog.ts'
if ($null -eq $catalog) {
    Add-Result 'Stage 2 active-market whitelist' 'FAIL' 'Canonical market catalogue is missing.'
}
else {
    $match = [regex]::Match($catalog, 'ACTIVE_FOOTBALL_MARKET_IDS[\s\S]*?Object\.freeze\(\[([\s\S]*?)\]\)')
    if ($match.Success) {
        $actualIds = @([regex]::Matches($match.Groups[1].Value, "'([^']+)'") | ForEach-Object { $_.Groups[1].Value })
        $expectedIds = @('MATCH_RESULT', 'DOUBLE_CHANCE', 'DRAW_NO_BET', 'TOTAL_GOALS_OVER_UNDER', 'BOTH_TEAMS_TO_SCORE')
        if (($actualIds -join '|') -eq ($expectedIds -join '|')) {
            Add-Result 'Stage 2 active-market whitelist' 'PASS' 'Exactly the five approved score-matrix markets are listed.'
        }
        else {
            Add-Result 'Stage 2 active-market whitelist' 'FAIL' "Unexpected active market list: $($actualIds -join ', ')"
        }
    }
    else {
        Add-Result 'Stage 2 active-market whitelist' 'FAIL' 'Could not parse ACTIVE_FOOTBALL_MARKET_IDS.'
    }
}

# Stage 4: one shared feature context.
Test-SourceMarker 'Stage 4 feature builder exists' 'src/predictions-engine/services/prediction-feature-builder.service.ts' 'class\s+PredictionFeatureBuilderService' 'Shared prediction feature builder is present.'
Test-SourceMarker 'Stage 4 provider registration' 'src/predictions-engine/predictions-engine.module.ts' 'PredictionFeatureBuilderService' 'Feature builder is registered with the Predictions Engine module.'
Test-SourceMarker 'Stage 4 engine consumes builder' 'src/predictions-engine/services/prediction-engine.service.ts' 'predictionFeatureBuilder' 'Prediction engine delegates feature construction to the shared builder.'

# Stage 5/6: durable 80-hour Odds and 72-hour Prediction checkpoints.
Test-SourceMarker 'Stage 5 T-80 config' 'src/odds/config/odds.config.ts' 'pricingCheckpointHoursBeforeKickoff:\s*80' 'Grivit pricing checkpoint is configured for T-80.'
Test-SourceMarker 'Stage 5 checkpoint schema' 'src/odds/schemas/fixture-odds-checkpoint.schema.ts' 'class\s+FixtureOddsCheckpoint' 'Durable Odds checkpoint schema is present.'
Test-SourceMarker 'Stage 5 checkpoint module registration' 'src/odds/odds.module.ts' 'FixtureOddsCheckpointSchema' 'Odds checkpoint schema is registered.'
Test-SourceMarker 'Stage 6 T-72 config' 'src/predictions-engine/config/prediction-engine.config.ts' 'predictionCheckpointHoursBeforeKickoff:\s*72' 'Prediction generation checkpoint is configured for T-72.'
Test-SourceMarker 'Stage 6 T-80 prerequisite' 'src/predictions-engine/services/prediction-engine.service.ts' 'assertT72OddsCheckpoint' 'Prediction generation validates the committed T-80 Odds checkpoint.'

# Stage 7: one payout calculator is used by both placement adapter and settlement service.
Test-SourceMarker 'Stage 7 shared payout calculator' 'src/bet-lab/utils/bet-lab-settlement-payout.util.ts' 'function\s+calculateBetLabTicketPayout' 'Shared ticket payout calculator is present.'
Test-SourceMarker 'Stage 7 settlement adapter uses calculator' 'src/bet-lab/services/bet-lab-settlement-adapter.service.ts' 'calculateBetLabTicketPayout' 'Bet Lab settlement adapter verifies payout using the shared calculator.'
Test-SourceMarker 'Stage 7 Settlement uses calculator' 'src/settlement/services/bet-lab-settlement.service.ts' 'calculateBetLabTicketPayout' 'Settlement uses the same payout calculator.'

# Stages 8/9: fixture-derived team identity, Summary news and guarded YouTube lane.
Test-SourceMarker 'Stage 8 team catalogue disabled' 'src/sports/config/sports-collection-schedule.config.ts' 'teamCatalogue:\s*\{\s*enabled:\s*false' 'Separate team catalogue refresh is disabled.'
Test-SourceMarker 'Stage 8 team detail disabled' 'src/sports/config/sports-collection-schedule.config.ts' 'teamDetails:\s*\{\s*enabled:\s*false' 'Separate team-detail refresh is disabled.'
Test-SourceMarker 'Stage 9 duplicate news feeds disabled' 'src/sports/config/sports-collection-schedule.config.ts' 'soccerNews:\s*\{\s*enabled:\s*false' 'Legacy recurring soccer news feed is disabled.'
Test-SourceMarker 'Stage 9 Summary news extraction' 'src/sports/services/sports-queue-job-processor.service.ts' 'collectSummaryArticles' 'News extraction reads retained ESPN Summary payloads.'
Test-SourceMarker 'Stage 9 YouTube quota lane guard' 'src/sports/services/sports-queue-worker.service.ts' 'quotaPausePeriod' 'YouTube worker has persisted quota-pause handling.'
Test-SourceMarker 'Stage 9 YouTube remaining-quota check' 'src/sports/services/sports-queue-worker.service.ts' "getRemainingDailyRequests\('youtube'\)" 'YouTube lane checks provider quota before continuing.'

# Stage 10/11: lease recovery and database indexes. The Stage 11 queue schema must
# retain Stage 10's bootstrapRecoveryAttempt property (reconciled by Stage 13).
Test-SourceMarker 'Stage 10 expired lease recovery' 'src/sports/services/sports-queue.service.ts' 'recoverExpiredProcessing' 'Queue supports expired-processing recovery.'
Test-SourceMarker 'Stage 10 startup recovery before lanes' 'src/sports/services/sports-queue-worker.service.ts' 'await\s+this\.recoverLeases\(\)' 'Worker performs recovery before scheduling worker lanes.'
Test-SourceMarker 'Stage 10 bootstrap retry attempt retained' 'src/sports/schemas/operations/sports-queue.schema.ts' 'bootstrapRecoveryAttempt\?\:' 'Queue embedded scope persists bootstrap recovery attempts.'
Test-SourceMarker 'Stage 11 queue index' 'src/sports/schemas/operations/sports-queue.schema.ts' 'idx_sports_queue_active_competition_day' 'Sports queue compound index is declared.'
Test-SourceMarker 'Stage 11 Settlement index' 'src/settlement/schemas/settlement-job.schema.ts' 'idx_settlement_event_active_latest' 'Settlement event/status index is declared.'
Test-SourceMarker 'Stage 11 Bet Lab index' 'src/bet-lab/schemas/bet-lab-ticket.schema.ts' 'idx_bet_lab_ticket_leg_event_status' 'Bet Lab ticket-leg lookup index is declared.'
Test-SourceMarker 'Stage 11 production autoIndex policy' 'src/app.module.ts' 'autoIndex:\s*explicitlyEnableAutoIndex\s*\|\|\s*!isProduction' 'Production automatic index creation is opt-in.'

# Stage 12/13: monitoring cache with the correct T-80 pricing horizon.
Test-SourceMarker 'Stage 12 cache utility' 'src/system-monitor/admin-monitor-snapshot-cache.util.ts' 'class\s+AdminMonitorSnapshotCache' 'Single-flight admin snapshot cache is present.'
Test-SourceMarker 'Stage 12 Bet Lab monitor cache' 'src/bet-lab/services/bet-lab-monitor.service.ts' 'AdminMonitorSnapshotCache' 'Bet Lab admin monitor uses the cache.'
Test-SourceMarker 'Stage 12 Settlement monitor cache' 'src/settlement/services/settlement-monitor.service.ts' 'AdminMonitorSnapshotCache' 'Settlement admin monitor uses the cache.'
Test-SourceMarker 'Stage 12 Prediction monitor cache' 'src/predictions-engine/services/prediction-engine-monitor.service.ts' 'AdminMonitorSnapshotCache' 'Prediction monitor uses the cache.'
Test-SourceMarker 'Stage 13 T-72 readiness horizon restored' 'src/predictions-engine/services/prediction-engine-monitor.service.ts' 'predictionHorizonHours:\s*PREDICTION_ENGINE_CONFIG\.queue\.predictionCheckpointHoursBeforeKickoff' 'Coverage audit uses the T-72 generation checkpoint, not the 14-day discovery window.'
Test-SourceMarker 'Stage 13 prediction discovery horizon reported separately' 'src/predictions-engine/services/prediction-engine-monitor.service.ts' 'predictionDiscoveryHours:\s*PREDICTION_ENGINE_CONFIG\.queue\.forwardWindowHours' 'Fourteen-day prediction discovery horizon is reported separately from T-72 generation.'
Test-SourceMarker 'Stage 13 T-80 readiness horizon restored' 'src/predictions-engine/services/prediction-engine-monitor.service.ts' 'oddsHorizonHours:\s*ODDS_CONFIG\.pricingCheckpointHoursBeforeKickoff' 'Coverage audit uses the T-80 pricing checkpoint, not the 14-day discovery window.'
Test-SourceMarker 'Stage 13 discovery horizon reported separately' 'src/predictions-engine/services/prediction-engine-monitor.service.ts' 'oddsDiscoveryHours:\s*ODDS_CONFIG\.pricingLookaheadHours' 'Fourteen-day discovery horizon is reported separately from the T-80 checkpoint.'
$monitorHorizonSource = Get-SourceText 'src/predictions-engine/services/prediction-engine-monitor.service.ts'
if ($null -ne $monitorHorizonSource) {
    $predictionDueCount = [regex]::Matches($monitorHorizonSource, 'predictionHours:\s*PREDICTION_ENGINE_CONFIG\.queue\.predictionCheckpointHoursBeforeKickoff').Count
    $predictionDiscoveryCount = [regex]::Matches($monitorHorizonSource, 'predictionDiscoveryHours:\s*PREDICTION_ENGINE_CONFIG\.queue\.forwardWindowHours').Count
    $oddsDueCount = [regex]::Matches($monitorHorizonSource, 'oddsHours:\s*ODDS_CONFIG\.pricingCheckpointHoursBeforeKickoff').Count
    $oddsDiscoveryCount = [regex]::Matches($monitorHorizonSource, 'oddsDiscoveryHours:\s*ODDS_CONFIG\.pricingLookaheadHours').Count
    if ($predictionDueCount -ge 2 -and $predictionDiscoveryCount -ge 2 -and $oddsDueCount -ge 2 -and $oddsDiscoveryCount -ge 2) {
        Add-Result 'Stage 13 populated and empty response horizons agree' 'PASS' 'Both coverage response paths report T-72/T-80 due horizons and separate discovery horizons.'
    }
    else {
        Add-Result 'Stage 13 populated and empty response horizons agree' 'FAIL' "Coverage response horizon mappings are incomplete (prediction due/discovery: $predictionDueCount/$predictionDiscoveryCount; Odds due/discovery: $oddsDueCount/$oddsDiscoveryCount)."
    }
}
else {
    Add-Result 'Stage 13 populated and empty response horizons agree' 'FAIL' 'Prediction monitor source is missing.'
}
Test-SourceMarker 'Stage 13 projection changes schedule T-80' 'src/sports/services/sports-queue-job-processor.service.ts' 'getGrivitCheckpointSchedule\(kickoffAt,\s*now\)' 'Derived projection changes schedule the durable checkpoint time.'
Test-SourceMarker 'Stage 13 deterministic T-80 job identity' 'src/sports/services/sports-queue-job-processor.service.ts' 'odds:t80:' 'Derived projection jobs use the T-80 deterministic queue identity.'
$projectionProcessor = Get-SourceText 'src/sports/services/sports-queue-job-processor.service.ts'
if ($null -ne $projectionProcessor -and $projectionProcessor -notmatch 'triggerEventId:\s*`odds:projection:') {
    Add-Result 'Stage 13 no immediate legacy odds projection jobs' 'PASS' 'Derived projection events no longer emit old immediate-repricing job keys.'
}
else {
    Add-Result 'Stage 13 no immediate legacy odds projection jobs' 'FAIL' 'Legacy immediate odds:projection job producer is still present.'
}

# The installed focused tests must all exist before they are run.
$FocusedSpecs = @(
    # Stage 2
    'src/odds/catalog/football-market-catalog.spec.ts',
    'src/predictions-engine/catalog/football-market-catalog.spec.ts',
    'src/prediction-access/prediction-access.service.policy.spec.ts',
    # Stage 4
    'src/predictions-engine/services/prediction-feature-builder.service.spec.ts',
    'src/predictions-engine/services/prediction-data.service.feature-context.spec.ts',
    # Stage 5
    'src/odds/services/odds-worker.service.horizon.spec.ts',
    'src/odds/services/odds-worker.service.retries.spec.ts',
    'src/odds/services/odds.service.checkpoint.spec.ts',
    'src/odds/services/odds.service.baseline-pricing.spec.ts',
    'src/odds/services/odds.service.history.spec.ts',
    'src/sports/services/sports-data-change-event-processor.service.spec.ts',
    'src/predictions-engine/utils/fixture-coverage-audit.util.spec.ts',
    # Stage 6
    'src/predictions-engine/services/prediction-queue.service.baseline.spec.ts',
    'src/predictions-engine/services/prediction-queue.service.horizon.spec.ts',
    'src/predictions-engine/services/prediction-queue.service.spec.ts',
    'src/predictions-engine/services/prediction-trigger.service.backfill.spec.ts',
    'src/predictions-engine/services/prediction-engine.service.checkpoint.spec.ts',
    # Stage 7
    'src/bet-lab/utils/bet-lab-settlement-payout.util.spec.ts',
    'src/bet-lab/services/bet-lab-settlement-adapter.service.spec.ts',
    # Stage 8
    'src/sports/services/sports-fixture-team-integrity.service.spec.ts',
    'src/sports/services/sports-domain-read.service.team-identity.spec.ts',
    'src/sports/services/sports-queue-job-processor.stage8.spec.ts',
    # Stage 9
    'src/sports/services/sports-domain-collection.service.stage9.spec.ts',
    'src/sports/services/sports-news-collection.service.stage9.spec.ts',
    'src/sports/services/sports-queue-job-processor.service.spec.ts',
    'src/sports/services/sports-queue-job-processor.stage9.spec.ts',
    'src/sports/services/sports-queue-worker.service.stage9.spec.ts',
    'src/sports/services/sports-youtube-highlight-collection.service.stage9.spec.ts',
    # Stage 10
    'src/sports/services/sports-queue-bootstrap.service.stage10.spec.ts',
    'src/sports/services/sports-queue-worker.service.stage10.spec.ts',
    'src/sports/services/sports-queue.service.coalescing.spec.ts',
    'src/sports/services/sports-queue.service.stage10.recovery.spec.ts',
    # Stage 11
    'src/sports/schemas/operations/sports-queue.schema.stage11.spec.ts',
    'src/settlement/schemas/settlement-job.schema.stage11.spec.ts',
    'src/bet-lab/schemas/bet-lab-ticket.schema.stage11.spec.ts',
    # Stage 12
    'src/system-monitor/admin-monitor-snapshot-cache.util.spec.ts',
    'src/system-monitor/system-monitor-storage.service.stage12.spec.ts',
    'src/bet-lab/services/bet-lab-monitor.service.stage12.spec.ts',
    'src/settlement/services/settlement-monitor.service.stage12.spec.ts',
    'src/predictions-engine/services/prediction-engine-monitor.service.stage12.spec.ts',
    # Stage 13 integration regressions
    'src/sports/schemas/operations/sports-queue.schema.stage13.spec.ts',
    'src/odds/config/odds.config.stage13.spec.ts',
    'src/predictions-engine/config/prediction-engine.config.stage13.spec.ts'
)

$missingSpecs = @($FocusedSpecs | Where-Object { -not (Test-Path -LiteralPath (Join-Path $BackendRoot $_) -PathType Leaf) })
if ($missingSpecs.Count -eq 0) {
    Add-Result 'Focused regression test files' 'PASS' "$($FocusedSpecs.Count) stage test files are present."
}
else {
    Add-Result 'Focused regression test files' 'FAIL' ("Missing: " + ($missingSpecs -join ', '))
}

# Configuration checks report presence only; values/secrets are never printed.
$envCandidates = @((Join-Path $BackendRoot '.env'), (Join-Path (Split-Path $BackendRoot -Parent) '.env'))
$mongoConfigured = [bool]$env:MONGODB_URI
foreach ($envFile in $envCandidates) {
    if (-not $mongoConfigured -and (Test-Path -LiteralPath $envFile -PathType Leaf)) {
        $envText = Get-Content -LiteralPath $envFile -Raw
        $mongoConfigured = $envText -match '(?m)^\s*MONGODB_URI\s*=\s*[^\s#]+'
    }
}
if ($mongoConfigured) {
    Add-Result 'MongoDB connection setting' 'PASS' 'MONGODB_URI is configured (value hidden).'
}
else {
    Add-Result 'MongoDB connection setting' 'WARN' 'MONGODB_URI was not found in process environment or adjacent .env files.'
}

# Save an initial report before optional test/build commands.
function Save-Report {
    $lines = @(
        '2xPredict Stage 13 Production Readiness Report',
        "Generated: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz')",
        "Backend: $BackendRoot",
        'Read-only static audit unless optional test/build/database-audit switches were supplied.',
        ''
    )
    foreach ($item in $script:Results) {
        $lines += ('[{0}] {1} — {2}' -f $item.Status, $item.Check, $item.Detail)
    }
    $failed = @($script:Results | Where-Object Status -eq 'FAIL').Count
    $warned = @($script:Results | Where-Object Status -eq 'WARN').Count
    $lines += ''
    $lines += "Failures: $failed; Warnings: $warned; Checks: $($script:Results.Count)"
    Set-Content -LiteralPath $ReportPath -Value $lines -Encoding UTF8
}

if ($RunFocusedTests) {
    if ($missingSpecs.Count -gt 0) {
        Add-Result 'Focused Jest suite' 'FAIL' 'Not run because one or more required test files are missing.'
    }
    elseif (-not $npm) {
        Add-Result 'Focused Jest suite' 'FAIL' 'Not run because npm is unavailable.'
    }
    else {
        Push-Location $BackendRoot
        try {
            $log = Join-Path $ReportRoot "stage13-focused-tests-$stamp.log"
            Write-Host "Running $($FocusedSpecs.Count) focused stage tests..." -ForegroundColor Yellow
            & $npm.Source test -- --runInBand @FocusedSpecs 2>&1 | Tee-Object -FilePath $log
            $code = $LASTEXITCODE
            Add-Result 'Focused Jest suite' $(if ($code -eq 0) { 'PASS' } else { 'FAIL' }) "Exit code $code; log: $log"
        }
        finally { Pop-Location }
    }
}

if ($RunBuild) {
    if (-not $npm) {
        Add-Result 'NestJS production build' 'FAIL' 'Not run because npm is unavailable.'
    }
    else {
        Push-Location $BackendRoot
        try {
            $log = Join-Path $ReportRoot "stage13-build-$stamp.log"
            Write-Host 'Running npm run build...' -ForegroundColor Yellow
            & $npm.Source run build 2>&1 | Tee-Object -FilePath $log
            $code = $LASTEXITCODE
            Add-Result 'NestJS production build' $(if ($code -eq 0) { 'PASS' } else { 'FAIL' }) "Exit code $code; log: $log"
        }
        finally { Pop-Location }
    }
}

if ($RunDatabaseAudit) {
    $auditScript = Join-Path $BackendRoot 'scripts\database\stage11-database-audit.js'
    if (-not (Test-Path -LiteralPath $auditScript -PathType Leaf)) {
        Add-Result 'MongoDB read-only audit' 'FAIL' 'Stage 11 audit script is missing.'
    }
    elseif (-not $node) {
        Add-Result 'MongoDB read-only audit' 'FAIL' 'Not run because Node.js is unavailable.'
    }
    else {
        Push-Location $BackendRoot
        try {
            $log = Join-Path $ReportRoot "stage13-database-audit-$stamp.log"
            Write-Host 'Running Stage 11 MongoDB audit in read-only mode (no --apply flag)...' -ForegroundColor Yellow
            & node $auditScript 2>&1 | Tee-Object -FilePath $log
            $code = $LASTEXITCODE
            Add-Result 'MongoDB read-only audit' $(if ($code -eq 0) { 'PASS' } else { 'FAIL' }) "Exit code $code; log: $log"
        }
        finally { Pop-Location }
    }
}

Save-Report
$failCount = @($script:Results | Where-Object Status -eq 'FAIL').Count
$warnCount = @($script:Results | Where-Object Status -eq 'WARN').Count
Write-Host ''
Write-Host "Report saved: $ReportPath"
Write-Host "Checks: $($script:Results.Count) | Failures: $failCount | Warnings: $warnCount" -ForegroundColor $(if ($failCount -gt 0) { 'Red' } elseif ($warnCount -gt 0) { 'Yellow' } else { 'Green' })
if ($failCount -gt 0) { exit 1 }
exit 0
