param(
  [switch]$HostInfo,
  [int]$ChromePid,
  [int]$ServerPid,
  [int]$StepMs = 250,
  [string]$OutputPath,
  [string]$StopPath
)

$ErrorActionPreference = 'Stop'
$cpuSource = 'Win32_PerfRawData_Counters_ProcessorInformation'

if ($HostInfo) {
  $processors = @(Get-CimInstance Win32_Processor)
  $system = Get-CimInstance Win32_ComputerSystem
  $os = Get-CimInstance Win32_OperatingSystem
  $video = @(Get-CimInstance Win32_VideoController)
  $powerLine = $null
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $powerLine = [string][System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus
  } catch {}
  $plan = ((& powercfg /getactivescheme) -join ' ').Trim()
  $dpi = Get-ItemPropertyValue 'HKCU:\Control Panel\Desktop\WindowMetrics' AppliedDPI -ErrorAction SilentlyContinue
  [ordered]@{
    model = $system.Model
    manufacturer = $system.Manufacturer
    family = $system.SystemFamily
    cpu = @($processors | ForEach-Object { $_.Name.Trim() })
    physicalCores = ($processors | Measure-Object -Property NumberOfCores -Sum).Sum
    logicalProcessors = ($processors | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
    osVersion = $os.Version
    osBuild = $os.BuildNumber
    ramBytes = $system.TotalPhysicalMemory
    ac = switch ($powerLine) { 'Online' { $true } 'Offline' { $false } default { $null } }
    powerLine = $powerLine
    powerPlan = $plan
    powerPlanGuid = [regex]::Match($plan, '[0-9a-fA-F-]{36}').Value
    appliedDpi = $dpi
    video = @($video | ForEach-Object {
      @{
        name = $_.Name
        driver = $_.DriverVersion
        width = $_.CurrentHorizontalResolution
        height = $_.CurrentVerticalResolution
        refreshHz = $_.CurrentRefreshRate
      }
    })
  } | ConvertTo-Json -Depth 6 -Compress
  exit
}

function UtcMs { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
if ($ChromePid -le 0 -or !$OutputPath -or !$StopPath -or $StepMs -lt 100) {
  throw 'ChromePid, OutputPath, StopPath and a StepMs of at least 100 are required.'
}
$writer = [IO.StreamWriter]::new($OutputPath, $false, [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
  while (!(Test-Path -LiteralPath $StopPath)) {
    $tick = $clock.ElapsedMilliseconds
    $started = UtcMs
    $processors = $null
    $errors = [ordered]@{}
    try {
      $processors = @(Get-CimInstance $cpuSource -OperationTimeoutSec 5 | ForEach-Object {
        @{
          name = $_.Name
          idle100ns = [string]$_.PercentProcessorTime
          time100ns = [string]$_.Timestamp_Sys100NS
          utility = [string]$_.PercentProcessorUtility
          utilityBase = [string]$_.PercentProcessorUtility_Base
          performance = [string]$_.PercentProcessorPerformance
          performanceBase = [string]$_.PercentProcessorPerformance_Base
        }
      })
    } catch { $errors.logicalProcessors = $_.Exception.Message }
    $processorUtcMs = UtcMs

    $chromeTree = @{}
    try {
      $chromeTree[$ChromePid] = 'browser'
      $chrome = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -OperationTimeoutSec 5 -Property ProcessId,ParentProcessId,CommandLine)
      do {
        $added = $false
        foreach ($process in $chrome) {
          $id = [int]$process.ProcessId
          if (!$chromeTree.ContainsKey($id) -and $chromeTree.ContainsKey([int]$process.ParentProcessId)) {
            $type = [regex]::Match([string]$process.CommandLine, '--type=([^\s"]+)')
            $chromeTree[$id] = if ($type.Success) { $type.Groups[1].Value } else { 'unknown' }
            $added = $true
          }
        }
      } while ($added)
    } catch {
      $chromeTree = $null
      $errors.chromeTree = $_.Exception.Message
    }

    $processes = @(Get-Process | ForEach-Object {
      $id = $_.Id
      $kind = if ($chromeTree -and $chromeTree.ContainsKey($id)) { 'chrome/' + $chromeTree[$id] }
        elseif ($id -eq $ServerPid) { 'server' }
        elseif ($id -eq $PID) { 'sampler' }
        else { 'other' }
      $ticks = $null
      $born = $null
      try {
        $ticks = $_.TotalProcessorTime.TotalMilliseconds
        $born = [string]$_.StartTime.ToUniversalTime().Ticks
      } catch {
        if ($kind -eq 'other') { return }
      }
      @{
        pid = $id
        started = $born
        name = $_.ProcessName
        kind = $kind
        cpuMs = $ticks
      }
    })
    $processUtcMs = UtcMs
    $writer.WriteLine((@{
      nominalStepMs = $StepMs
      queryStartedUtcMs = $started
      processorUtcMs = $processorUtcMs
      processUtcMs = $processUtcMs
      processors = $processors
      processes = $processes
      errors = $errors
    } | ConvertTo-Json -Depth 6 -Compress))
    $remaining = $StepMs - ($clock.ElapsedMilliseconds - $tick)
    if ($remaining -gt 0) { Start-Sleep -Milliseconds $remaining }
  }
} finally {
  $writer.Dispose()
}
