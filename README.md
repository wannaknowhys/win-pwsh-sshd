[English](README.md) | [简体中文](README.zh-CN.md)

# win-pwsh-sshd

A lightweight, fully asynchronous Node.js SSH2 server for Windows designed for AI Coding Agents and remote automation. It bridges SSH `exec`, raw-pipe `shell`, and `SFTP` directly to PowerShell 7 (`pwsh.exe`) using independent host keys and `authorized_keys` public-key authentication—completely bypassing Windows SAM accounts and NTFS ACL permission mapping.

## Features

- **Independent Public-Key Authentication**: Reads one or more OpenSSH `authorized_keys` files (with mtime-based hot reload) and self-managed Ed25519 host keys. Password login is disabled.
- **Clean `exec` Bridge (`pwsh.exe` without PTY)**:
  - Passes commands via UTF-16LE Base64 (`-EncodedCommand`), eliminating shell quoting/escaping bugs.
  - Forces UTF-8 console encoding (`[Console]::InputEncoding`, `[Console]::OutputEncoding`, `$OutputEncoding`) and `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8`.
  - Keeps `stdout` and `stderr` strictly separated without ANSI/ConPTY noise.
  - Cleans up the entire process tree on disconnect or timeout via `taskkill /PID <pid> /T /F`.
- **Raw-Pipe `shell` (No PTY)**: Rejects `pty-req` explicitly and bridges raw `stdin`/`stdout`/`stderr` directly to `pwsh.exe -NoLogo -NoProfile`.
- **Full Core SFTP Subsystem**: Supports OpenSSH `sftp` and modern `scp` (OpenSSH 9.0+ uses SFTP by default) with Windows drive path mapping (`/D:/path`, `D:\path`, relative paths from `workspace`).
- **OpenSSH-Style `acceptEnv` Filtering**: Defaults to safe locale/color variables (`LANG`, `LC_*`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`) while protecting critical Windows runtime variables (`PATH`, `SYSTEMROOT`, `COMSPEC`, `TEMP`, etc.) against accidental cross-OS overrides.

## Prerequisites

- **Node.js** `>= 20.0.0`
- **PowerShell 7 (`pwsh.exe`)** installed and available in `PATH` (or configured via `pwshPath`)

## Quick Start

1. **Install dependencies**:
   ```powershell
   npm install
   ```

2. **Create local config & generate keys** (both `config.json` and `keys/` are gitignored):
   ```powershell
   Copy-Item config.example.json config.json
   npm run init-keys
   ```

3. **Add client public key(s)**:
   Append your OpenSSH public key(s) (e.g. from `~/.ssh/id_ed25519.pub`) to `./keys/authorized_keys` (or any file configured in `authorizedKeysFiles`).

4. **Start the server**:
   ```powershell
   npm start
   ```

5. **Connect from a client** (e.g., macOS / Linux / Windows OpenSSH):
   ```bash
   # Single command exec (strictly separated stdout / stderr)
   ssh -p 2222 user@127.0.0.1 "Get-Location; python --version"

   # Raw-pipe interactive pwsh shell (no PTY)
   ssh -T -p 2222 user@127.0.0.1

   # SFTP / SCP (OpenSSH 9.0+)
   sftp -P 2222 user@127.0.0.1
   scp -P 2222 ./local.txt user@127.0.0.1:remote.txt
   ```

> **Tip (macOS / Linux clients)**: Configure `ControlMaster auto` and `ControlPersist 60s` in `~/.ssh/config` so repeated `ssh` `exec` calls reuse a single encrypted TCP connection.

## Configuration (`config.json` / Environment Variables)

| Key | Env Var | Default | Description |
| :--- | :--- | :--- | :--- |
| `host` | `SSH_HOST` | `127.0.0.1` | Listen address (`0.0.0.0` for LAN access) |
| `port` | `SSH_PORT` | `2222` | Listen TCP port |
| `pwshPath` | `SSH_PWSH_PATH` | `pwsh.exe` | Path to PowerShell 7 executable |
| `workspace` | `SSH_WORKSPACE` | `.` | Default starting directory (`cwd` and relative SFTP base; **not** a sandbox) |
| `hostKeys` | `SSH_HOST_KEYS` | `["./keys/host_ed25519.key"]` | Private host key paths (comma-separated in env var) |
| `authorizedKeysFiles` | `SSH_AUTHORIZED_KEYS` | `["./keys/authorized_keys"]` | OpenSSH `authorized_keys` file paths (comma-separated in env var) |
| `acceptEnv` | `SSH_ACCEPT_ENV` | `["LANG","LC_*","TERM","COLORTERM","NO_COLOR","FORCE_COLOR"]` | Allowed client `env` wildcard patterns |
| `execTimeoutMs` | `SSH_EXEC_TIMEOUT_MS` | `0` | Per-exec timeout in ms (`0` = unlimited) |
| `logLevel` | `SSH_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |

### Notes on `workspace` & `acceptEnv`

- **`workspace` is a convenience starting directory, not a sandbox**: Because authenticated users can execute arbitrary `pwsh` commands, `workspace` only sets the initial `cwd` and the base for relative SFTP paths. Absolute paths and drive-letter paths (e.g. `/C:/...` or `D:\...`) are permitted under the OS permissions of the account running Node.js. **Run `win-pwsh-sshd` under a dedicated/unprivileged Windows account if isolation is needed.**
- **`acceptEnv` prevents cross-OS environment pollution**: Unlike arbitrary `SendEnv *` from macOS/Linux clients that could overwrite `PATH`, `HOME`, or `TMP` with POSIX paths, only `acceptEnv` matches are accepted via SSH `env` packets. If a command explicitly needs custom variables, set them directly in PowerShell (e.g. `$env:MY_VAR = '123'; ...`).

## End-to-End Tests

Run the local OpenSSH integration test suite (spawns an ephemeral server on `127.0.0.1` with temporary keys in `temp/`):

```powershell
npm run test:e2e
```

## Security & Git Hygiene

- Keep `config.json`, `.env`, `keys/`, `*.key`, `*.pub`, `authorized_keys`, `temp/`, and `logs/` out of version control (already listed in `.gitignore`).
- Always bind to `127.0.0.1` or a trusted VPN/LAN interface and protect the port with Windows Firewall rules.
