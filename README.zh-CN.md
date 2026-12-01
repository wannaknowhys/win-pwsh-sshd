[English](README.md) | [简体中文](README.zh-CN.md)

# win-pwsh-sshd

面向 AI Coding Agent 与远程自动化的轻量级 Windows 全异步 Node.js SSH2 服务端。通过自管理 Host Key 与独立 `authorized_keys` 公钥认证，将 SSH `exec`、无 PTY 裸连 `shell` 与 `SFTP` 直接桥接到 PowerShell 7（`pwsh.exe`），完全绕过 Windows SAM 账号体系与 NTFS ACL 权限映射限制。

## 核心特性

- **独立公钥认证**：支持多份 OpenSSH 格式 `authorized_keys` 文件（基于文件 mtime 热加载）与自维护 Ed25519 Host Key，禁用密码登录。
- **干净的 `exec` 桥接（无 PTY，`pwsh.exe`）**：
  - 使用 UTF-16LE Base64（`-EncodedCommand`）传递命令，彻底避免多层引号与转义问题。
  - 自动强制 UTF-8 控制台编码（`[Console]::InputEncoding`、`[Console]::OutputEncoding`、`$OutputEncoding`）并注入 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`。
  - `stdout` 与 `stderr` 严格分离，不掺杂 ConPTY / ANSI 控制符。
  - 客户端断开或命令超时时，通过 `taskkill /PID <pid> /T /F` 幂等清理整个子进程树。
- **无 PTY 裸连 `shell`**：显式拒绝 `pty-req`，将原始 `stdin`/`stdout`/`stderr` 管道直接透传给 `pwsh.exe -NoLogo -NoProfile`。
- **完整核心 SFTP 子系统**：原生兼容 `sftp` 与现代 `scp`（OpenSSH 9.0+ 默认走 SFTP 协议），支持 Windows 盘符路径映射（`/D:/path`、`D:\path` 以及基于 `workspace` 的相对路径）。
- **OpenSSH 风格 `acceptEnv` 过滤**：默认仅放行安全的区域/终端色彩变量（`LANG`、`LC_*`、`TERM`、`COLORTERM`、`NO_COLOR`、`FORCE_COLOR`），并内置保护名单防止误将 `PATH`、`SYSTEMROOT`、`COMSPEC`、`TEMP` 等 Windows 核心变量覆盖损坏。

## 环境要求

- **Node.js** `>= 20.0.0`
- **PowerShell 7 (`pwsh.exe`)**：已安装且在 `PATH` 中（或在配置里指定 `pwshPath`）

## 快速开始

1. **安装依赖**：
   ```powershell
   npm install
   ```

2. **创建本地配置并生成服务端密钥**（`config.json` 与 `keys/` 均已加入 `.gitignore`）：
   ```powershell
   Copy-Item config.example.json config.json
   npm run init-keys
   ```

3. **添加客户端公钥**：
   将你的 OpenSSH 公钥（如 `~/.ssh/id_ed25519.pub` 内容）按行添加到 `./keys/authorized_keys`（或 `authorizedKeysFiles` 中配置的任意文件路径）。

4. **启动服务端**：
   ```powershell
   npm start
   ```

5. **从客户端连接测试**（macOS / Linux / Windows OpenSSH）：
   ```bash
   # 单条 exec 命令（stdout 与 stderr 严格分离）
   ssh -p 2222 user@127.0.0.1 "Get-Location; python --version"

   # 无 PTY 裸连 pwsh 交互式管道 shell
   ssh -T -p 2222 user@127.0.0.1

   # SFTP / SCP（OpenSSH 9.0+）
   sftp -P 2222 user@127.0.0.1
   scp -P 2222 ./local.txt user@127.0.0.1:remote.txt
   ```

> **提示（macOS / Linux 客户端）**：建议在 `~/.ssh/config` 中开启 `ControlMaster auto` 与 `ControlPersist 60s`，让多次 `ssh exec` 复用同一条加密 TCP 连接，省去重复握手开销。

## 配置说明（`config.json` / 环境变量）

| 配置项 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `host` | `SSH_HOST` | `127.0.0.1` | 监听地址（内网访问可改为 `0.0.0.0`） |
| `port` | `SSH_PORT` | `2222` | 监听 TCP 端口 |
| `pwshPath` | `SSH_PWSH_PATH` | `pwsh.exe` | PowerShell 7 可执行文件路径 |
| `workspace` | `SSH_WORKSPACE` | `.` | 默认起始目录（`cwd` 与 SFTP 相对路径基准，**非沙箱**） |
| `hostKeys` | `SSH_HOST_KEYS` | `["./keys/host_ed25519.key"]` | 服务端私钥路径数组（环境变量用逗号分隔） |
| `authorizedKeysFiles` | `SSH_AUTHORIZED_KEYS` | `["./keys/authorized_keys"]` | OpenSSH `authorized_keys` 文件路径数组（环境变量用逗号分隔） |
| `acceptEnv` | `SSH_ACCEPT_ENV` | `["LANG","LC_*","TERM","COLORTERM","NO_COLOR","FORCE_COLOR"]` | 允许客户端通过 SSH `env` 传入的变量名通配符 |
| `execTimeoutMs` | `SSH_EXEC_TIMEOUT_MS` | `0` | 单条 `exec` 超时毫秒数（`0` 表示不限制） |
| `logLevel` | `SSH_LOG_LEVEL` | `info` | 日志级别：`debug`、`info`、`warn`、`error` |

### 关于 `workspace` 与 `acceptEnv` 的说明

- **`workspace` 只是初始工作目录指引，而非安全沙箱**：既然已认证用户可以直接执行任意 `pwsh` 命令，服务端实际安全边界取决于启动 Node.js 的 Windows 账号权限。`workspace` 仅决定 `exec`/`shell` 初始 `cwd` 与 SFTP 相对路径起点；客户端可通过 `cd` 或 `/C:/...`、`D:\...` 访问属主账号有权限的任意路径。**如需权限隔离，请使用受限 Windows 账号启动本服务。**
- **`acceptEnv` 用于防止跨系统环境变量污染**：macOS/Linux 客户端若开启 `SendEnv *`，容易把 POSIX 格式的 `PATH`、`HOME`、`TMP` 静默带入 Windows 进程导致命令异常。如命令中确实需要自定义环境变量，直接在 PowerShell 命令内声明即可（例如 `$env:MY_VAR = '123'; ...`）。

## 端到端集成测试

运行本地 OpenSSH 客户端端到端联调测试（会在 `temp/` 下生成临时密钥并启动 `127.0.0.1` 随机端口测试实例）：

```powershell
npm run test:e2e
```

## 安全与 Git 规范

- `config.json`、`.env`、`keys/`、`*.key`、`*.pub`、`authorized_keys`、`temp/`、`logs/` 均已在 `.gitignore` 中排除，切勿提交真实密钥或本机敏感路径。
- 若需对局域网或 VPN 开放，建议绑定内网网卡 IP 并配合 Windows 防火墙限制来源 IP。
