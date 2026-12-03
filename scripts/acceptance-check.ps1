# 生命周期验收自检（只读，不改任何东西）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\acceptance-check.ps1
#
# 判定分两类：
#   硬性（PASS/FAIL）—— 失败返回退出码 1，代表真的回归（例如退出递归、日志缺失）
#   快照（INFO）—— 只描述当前状态（例如"她正在运行"时子进程数必然 > 0），不影响退出码

$ErrorActionPreference = 'SilentlyContinue'
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$root = Join-Path $dshHome 'deepfish'
$control = Join-Path $root 'control.json'
$log = Join-Path $root 'logs\plugin.log'

$script:hardFails = 0

function Info([string]$name, [string]$detail) {
  Write-Output ("[INFO] {0} —— {1}" -f $name, $detail)
}

function Hard([string]$name, [bool]$ok, [string]$detail) {
  if (-not $ok) { $script:hardFails += 1 }
  $mark = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Output ("[{0}] {1} —— {2}" -f $mark, $name, $detail)
}

Write-Output '== DeepFish 生命周期验收（只读） =='
Write-Output "DSH_HOME = $dshHome"
Write-Output ''

# —— 当前状态快照（不判定） ——
$electron = @(Get-Process electron -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -and $_.Path -like '*deepfish*' })
$renderer = @(Get-Process l2d-render -ErrorAction SilentlyContinue)
$state = '(没有 control.json：插件未运行)'
if (Test-Path $control) {
  $json = Get-Content $control -Raw -Encoding UTF8 | ConvertFrom-Json
  $state = "state=$($json.state) url=$($json.url)"
}
Info '控制通道' $state
Info '子进程快照' ("electron={0} l2d-render={1}" -f $electron.Count, $renderer.Count)

# —— 硬性检查 ——
$bootLine = 0
$churn = 0
$paused = $null
$lazy = $null
if (Test-Path $log) {
  $boot = Select-String -Path $log -Pattern '插件加载' -Encoding UTF8 | Select-Object -Last 1
  if ($boot) { $bootLine = $boot.LineNumber }
  if ($bootLine -gt 0) {
    $churn = (Select-String -Path $log -Pattern '停止运行时' -Encoding UTF8 |
      Where-Object { $_.LineNumber -gt $bootLine } | Measure-Object).Count
  }
  $paused = Select-String -Path $log -Pattern '桌宠已暂停' -Encoding UTF8 | Select-Object -Last 1
  $lazy = Select-String -Path $log -Pattern '按需拉起桌宠' -Encoding UTF8 | Select-Object -Last 1
}

Hard '日志存在' (Test-Path $log) $(if (Test-Path $log) { "plugin.log 可读（第 $bootLine 行是本次启动）" } else { "没找到 $log" })
Hard '没有退出递归（本次启动后停止 < 20 次）' ($churn -lt 20) ("本次启动后「停止运行时」{0} 次" -f $churn)

# —— 行为快照（不判定） ——
Info '暂停记录' $(if ($paused) { '出现过「桌宠已暂停（工具与配置保留）」' } else { '还没触发过暂停' })
Info '按需拉起' $(if ($lazy) { '日志里有「按需拉起桌宠」' } else { '还没触发过（或仍是旧版本）' })
Info '子进程判定' $(if (($electron.Count + $renderer.Count) -eq 0) { '当前无子进程（待机）' } else { '她正在运行，子进程数 > 0 属正常' })

Write-Output ''
Write-Output ('硬性检查：{0}' -f $(if ($script:hardFails -eq 0) { '全部通过' } else { "$script:hardFails 项失败" }))
Write-Output '人工验收项（2/3/6/7/8/10）见 docs/lifecycle-refactor.md'

if ($script:hardFails -gt 0) { exit 1 }
exit 0
