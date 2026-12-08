$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$proxy = Join-Path $here 'tailnet-proxy.cjs'

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Host ''
  Write-Host '  [x] 找不到 node。请先安装 Node.js（命令行能运行 node --version）。' -ForegroundColor Red
  Read-Host '  按回车退出'
  exit 1
}
if (-not (Test-Path $proxy)) {
  Write-Host ''
  Write-Host "  [x] 找不到 tailnet-proxy.cjs：" -ForegroundColor Red
  Write-Host "      $proxy"
  Read-Host '  按回车退出'
  exit 1
}

$line = (& $node $proxy --show-code 2>$null | Out-String)
$code = ($line -replace '[^\d]', '')
if ($code.Length -ne 6) {
  Write-Host ''
  Write-Host '  [x] 取不到配对码。' -ForegroundColor Red
  Read-Host '  按回车退出'
  exit 1
}

$ts = $null
foreach ($cand in @("$env:ProgramFiles\Tailscale\tailscale.exe", 'tailscale')) {
  try {
    $ip = (& $cand ip -4 2>$null | Out-String).Trim().Split("`n")[0].Trim()
    if ($ip -match '^100\.\d+\.\d+\.\d+$') { $ts = $ip; break }
  } catch { }
}

Set-Clipboard -Value $code

Write-Host ''
Write-Host '  ╔══════════════════════════════════════════╗' -ForegroundColor DarkCyan
Write-Host '  ║            手机配对码                    ║' -ForegroundColor DarkCyan
Write-Host "  ║              $code                ║" -ForegroundColor Cyan
Write-Host '  ╚══════════════════════════════════════════╝' -ForegroundColor DarkCyan
Write-Host ''
if ($ts) {
  Write-Host "  手机打开：     http://${ts}:8090/" -ForegroundColor White
  Write-Host "  直接配对链接： http://${ts}:8090/__pair?code=$code" -ForegroundColor DarkGray
} else {
  Write-Host '  [提示] 没探测到 Tailscale 地址，先打开 Tailscale 并登录。' -ForegroundColor Yellow
}
Write-Host ''
Write-Host '  配对码已复制到剪贴板，配上后 30 天免输。' -ForegroundColor DarkGray
Write-Host '  换新码：node tailnet-proxy.cjs --new-code' -ForegroundColor DarkGray
Write-Host ''
Read-Host '  按回车关闭'
