[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Path
)

$ErrorActionPreference = 'Stop'
$resolved = (Resolve-Path -LiteralPath $Path).Path
$text = [System.IO.File]::ReadAllText($resolved)

# 只修复日志中确认的形态：startHidden: true/false 后面紧贴 reload 注释。
$pattern = '(?m)^([ \t]*startHidden:[ \t]*(?:true|false))[ \t]*#[ \t]*reload:.*$'
$regex = [regex]::new($pattern)
if (-not $regex.IsMatch($text)) {
    Write-Host "没有发现需要修复的 startHidden/reload 拼接行：$resolved"
    exit 0
}

$backup = "$resolved.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item -LiteralPath $resolved -Destination $backup

$fixed = $regex.Replace($text, '$1')
[System.IO.File]::WriteAllText(
    $resolved,
    $fixed,
    [System.Text.UTF8Encoding]::new($false)
)

Write-Host "已备份：$backup"
Write-Host "已修复：$resolved"
Write-Host "请检查 startHidden 行后重新启动 DSH。"
