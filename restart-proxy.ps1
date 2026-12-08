$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$proxy = Join-Path $here 'tailnet-proxy.cjs'
$boot = Join-Path $here 'proxy-boot.cjs'
$port = 8090

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Host '  [x] 找不到 node，请先安装 Node.js。' -ForegroundColor Red
  Read-Host '  按回车退出'; exit 1
}

function Line { param($text, $color = 'Gray') Write-Host $text -ForegroundColor $color }

Line ''
Line '  === 重启 DSH 手机代理 ===' Cyan
Line ''

# 1) 先看 Tailscale 状态，没连上就别白等
$ts = $null
foreach ($cand in @("$env:ProgramFiles\Tailscale\tailscale.exe", 'tailscale')) {
  try {
    $st = (& $cand status --json 2>$null | Out-String | ConvertFrom-Json)
    if ($st) { $ts = $cand; break }
  } catch { }
}
$tsIp = ''
if ($ts) {
  try { $tsIp = (& $ts ip -4 2>$null | Out-String).Trim().Split("`n")[0].Trim() } catch { }
}
if ($tsIp -notmatch '^100\.') {
  Line '  [x] Tailscale 没连上（或还没拿到 100.x 地址）。' Red
  Line '      先在托盘里把 Tailscale 连上（Connected），再运行本脚本。' Yellow
  Read-Host '  按回车退出'; exit 1
}

# 2) 停掉旧代理
$killed = 0
$owners = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique
foreach ($pid_ in $owners) {
  try { Stop-Process -Id $pid_ -Force -ErrorAction Stop; $killed++ } catch { }
}
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'tailnet-proxy\.cjs|proxy-boot\.cjs' } |
  ForEach-Object {
    try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; $killed++ } catch { }
  }
Start-Sleep -Milliseconds 900
Line ("  已停止旧进程：$killed 个") DarkGray

# 3) 重新拉起（boot 脚本会按 tailnet IP + 127.0.0.1 起两个监听）
& $node $boot | Out-Null
Start-Sleep -Seconds 2

# 4) 验证
$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty LocalAddress
$want = @($tsIp, '127.0.0.1')
$okAll = $true
foreach ($w in $want) {
  if ($listening -contains $w) {
    Line ("  [ok] $w`:$port 监听中") Green
  } else {
    Line ("  [!!] $w`:$port 没起来") Red
    $okAll = $false
  }
}

$health = ''
try {
  $health = (Invoke-WebRequest "http://$tsIp`:$port/healthz" -UseBasicParsing -TimeoutSec 5).Content
} catch {
  $health = "请求失败: $($_.Exception.Message)"
}
Line ("  /healthz  $health") DarkGray

$line = (& $node $proxy --show-code 2>$null | Out-String)
$code = ($line -replace '[^\d]', '')
Write-Host ''
Line ("  手机访问：http://$tsIp`:$port/") White
if ($code.Length -eq 6) {
  Line ("  配对码：  $code   （http://$tsIp`:$port/__pair?code=$code）") Cyan
}
Write-Host ''
Line '  改完代码跑一次这个脚本，手机刷新页面即可。' DarkGray
Write-Host ''
if (-not $okAll) {
  Line '  有监听没起来，日志看 proxy-autostart.log 和 proxy-run.log。' Yellow
  Write-Host ''
}
Read-Host '  按回车关闭'
