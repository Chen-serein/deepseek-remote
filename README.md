# deepseek远程 · DSH Remote

在手机上用电脑上跑的 **DeepSeek Harness**（DSH 桌面端）。

一个自带配对鉴权的单文件反向代理 + 一套手机端 UI 补丁：不改 DSH 本体、不监听公网，只把服务暴露给你的 Tailscale 私有网络。

> **非官方项目**。与 DeepSeek 官方无任何关系。DSH 是闭源商业软件，本项目只是外挂补丁，不包含、不分发它的任何代码或资源。

<p align="center">
  <img src="docs/pairing.png" width="320" alt="配对页面">
</p>

---

## 它解决什么问题

DSH 桌面端只监听 `127.0.0.1`，官方明确不支持对外暴露：

```
--host 0.0.0.0 is intentionally not supported yet for safety:
it would expose remote code execution to the network; use 127.0.0.1 instead
```

所以「在手机上用」需要三件事，这个项目一次做完：

1. **一条安全的通路**——Tailscale（WireGuard，无需公网 IP，能穿透校园网/运营商 NAT）
2. **一层身份验证**——本项目自带的 6 位配对码 + 30 天签名 cookie
3. **一套能用的界面**——把桌面布局改成手机布局（侧栏变抽屉、设置页全屏、输入框贴底）

## 原理

```
手机 ──Tailscale 加密隧道──▶ 电脑 100.x.x.x:8090
                                    │
                                    ▼
                          tailnet-proxy.cjs
                     （校验配对 cookie → 改写 Host/Cookie
                      → 注入手机端 CSS/JS）
                                    │
                                    ▼
                        DSH 桌面端 127.0.0.1:19387
```

代理做的事：

- **验身份**：没配对的一律拦下，只给配对页
- **改写请求**：`Host`/`Origin` → `127.0.0.1:19387`，用 `~/.dsh/.credentials.yaml` 里的密钥现场签一枚 `dsh-auth-*` cookie
- **注入前端**：在 HTML 的 `</head>` 前插入手机端 CSS/JS（探针在响应的 `content-encoding` 上做解压/重算长度）
- **WebSocket 同样鉴权**：未配对的 upgrade 请求直接 401

## 环境要求

| 项 | 要求 |
|---|---|
| 电脑 | Windows 10/11（DSH 桌面端目前只有 Windows 版） |
| Node.js | ≥ 18（用到内置 `fetch`/`zlib`；开发时用 24） |
| Tailscale | 电脑和手机登录**同一个账号**（免费个人版足够） |
| DSH | 桌面端正在运行，且能用 `~/.dsh/` 找到凭据 |

## 快速开始

```bash
# 1. 把本仓库放到任意目录，进入该目录
# 2. 查你电脑的 Tailscale IP
tailscale ip -4          # 形如 100.113.7.36

# 3. 启动代理（把 IP 换成你自己的）
node tailnet-proxy.cjs --listen 100.113.7.36:8090
```

启动后控制台会打印：

```
tailnet-proxy 已启动: http://100.113.7.36:8090/ -> http://127.0.0.1:19387/
手机访问地址: http://100.113.7.36:8090/
配对码: 482913  （首次访问要输入；30 天内免输。换码：--new-code）
PAIR CODE: 482913
```

**4. 手机**：Tailscale 保持连接，浏览器打开 `http://100.113.7.36:8090/`，输入那 6 位码。

也可以直接扫/点这个链接跳过手输：`http://100.113.7.36:8090/__pair?code=482913`

配对成功后：

- cookie 有效期 30 天，期间不用再输
- iOS Safari / Android Chrome 用「添加到主屏幕」，就是全屏 App
- 换码：`node tailnet-proxy.cjs --new-code`（配对码由密钥推导，重启不会变）

## 忘了配对码？

三种方式，从快到慢：

| 方式 | 做法 |
|---|---|
| **双击脚本**（Windows） | 仓库里的 `pair-code.cmd`——弹出大号配对码、自动复制到剪贴板、顺带给出访问地址和直连链接 |
| 命令行 | `node tailnet-proxy.cjs --show-code`（只读，不换码） |
| 看日志 | 代理启动时控制台会打印 `配对码: 482913`，在 `proxy-run.log` 里也能翻到 |

`pair-code.cmd` 只是把 `--show-code` 包了一层，可以给它建个桌面快捷方式。

## 改完代码怎么生效

代理是常驻进程，改了 `tailnet-proxy.cjs` / `mobile/*` 之后要重启一次。Windows 上双击仓库里的 **`restart-proxy.cmd`** 即可：

```
  === 重启 DSH 手机代理 ===
  已停止旧进程：2 个
  [ok] 100.113.7.36:8090 监听中
  [ok] 127.0.0.1:8090 监听中
  /healthz  {"ok":true,"paired":false}
  手机访问：http://100.113.7.36:8090/
  配对码：  482913   （http://100.113.7.36:8090/__pair?code=482913）
```

它会先检查 Tailscale 有没有连上（没连就直说、不白等），再杀掉 8090 上的旧进程，用 `proxy-boot.cjs` 重新拉起两个监听，最后自检一遍并显示配对码。手机上刷新页面就能看到新样式。

## 命令行参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--listen <host:port>` | 自动探测 Tailscale IP + `8090` | 监听地址。**不要写 `0.0.0.0`** |
| `--target <host:port>` | `127.0.0.1:19387` | DSH 桌面端地址 |
| `--port <n>` | `8090` | 只改端口时用 |
| `--secret <path>` | `~/.dsh/.credentials.yaml` | DSH 凭据文件路径 |
| `--pair-file <path>` | `./pairing.json` | 配对密钥保存位置（含密钥，勿提交） |
| `--new-code` | — | 生成新配对码并退出（已配对的设备不受影响） |
| `--show-code` | — | 打印当前配对码并退出（不改码） |
| `--debug` | 关 | 打印每个请求 |

## 让它随开机启动（Windows）

把 `proxy-boot.cjs` 加进「任务计划程序」，触发器选「登录时」：

```powershell
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute $node -Argument '"D:\path\to\proxy-boot.cjs"' -WorkingDirectory 'D:\path\to'
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName 'DSH Remote Proxy' -Action $action -Trigger $trigger -RunLevel Limited
```

`proxy-boot.cjs` 会**等 Tailscale 拿到 100.x 地址**再启动代理（登录时 Tailscale 往往还没就绪）。

## 可选：HTTPS

HTTP 够用，但想要「添加到主屏幕」后没有地址栏的完整体验，可以上 HTTPS：

```bash
# 一次即可：在 https://login.tailscale.com/f/serve 启用 Serve
tailscale serve --bg --https=443 http://127.0.0.1:8090
```

之后手机访问 `https://<机器名>.<你的 tailnet>.ts.net/`。证书由 Tailscale 自动签发，不经过任何第三方。

## 手机端 UI 补丁

`mobile/mobile.css` + `mobile/mobile.js` 由代理自动注入（≤ 820px 生效），包括：

- 侧栏 → 左滑抽屉（左上角按钮呼出，点条目自动收起）
- 设置页 → 全屏 + 顶部横向标签条（原生导航栏在窄屏会串位，所以自建了一个）
- 输入框贴底 + 安全区适配（刘海屏底部不留空）
- 正文 15px/1.7、代码块与表格横向滚动
- 桌面专属元素（拖拽手柄、悬浮挂件）让位

不想用？删掉 `MOBILE_ASSETS` 那段即可，代理本身不依赖它们。

## 安全说明（务必读）

这个项目的本质是**把 DSH 的远程执行能力放出到网络**，请务必理解：

1. **只在可信的 tailnet 里跑**。别人的设备一旦加入你的 tailnet，就和你同处一张私网。
2. **配对码是最后一道门**。6 位数字（约 100 万种），所以做了限流：同一 IP 5 分钟内最多试 8 次。
3. **`pairing.json` 是密钥**，等同于这层鉴权的全部秘密，不要提交、不要外发、不要放网盘。
4. **不要用 `--listen 0.0.0.0`**，那等于对整个局域网开放，在校园网/公司网里尤其危险。
5. **撤销访问**：删掉 `pairing.json` 重启（所有人需重新配对），或直接在 Tailscale 后台移除设备。
6. 走 HTTP 时，tailnet 内是加密的（WireGuard），但**浏览器到代理这一跳没有 TLS**，只适合自己可信的设备。

## 已知限制

- DSH 更新前端后，注入用的 CSS 类名（构建哈希前缀，如 `BynINW_frame`）可能变化，届时布局补丁需要跟着调
- 只做过 Windows + iOS Safari / Android Chrome 的验证
- 会话视图依赖桌面端宽度渲染，代理在超窄屏下会重排，偶有滚动位置跳动

## 许可

MIT，见 [LICENSE](LICENSE)。
