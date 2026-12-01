# Design Document — `win-pwsh-sshd`

## 1. Goal & Positioning

`win-pwsh-sshd` is a lightweight, fully asynchronous SSH2 server written in Node.js for Windows, bridging SSH clients (especially AI Coding Agents and automation tooling) directly to PowerShell 7 (`pwsh.exe`) and SFTP without relying on Windows SAM user accounts or NTFS ACL user mapping.

## 2. Architecture Overview

- **Transport & Protocol**: `mscdex/ssh2` (`ssh2.Server`) over TCP.
- **Authentication**:
  - Independent self-managed `hostKeys` (Ed25519 generated locally via `init-keys` or provided via config).
  - Independent public-key authentication reading one or more OpenSSH-format `authorized_keys` files (`authorizedKeysFiles`), verifying key type, public key blob, and request signature.
  - Rejects password / keyboard-interactive authentication (`ctx.reject(['publickey'])`).
- **Session Capabilities**:
  - **No PTY (`pty-req` rejected)**: `pty-req` is explicitly rejected so stdout and stderr remain strictly separated and free of ConPTY/ANSI escape sequences.
  - **`exec`**: Bridges `info.command` to `pwsh.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand <utf16le-base64>`, avoiding shell quoting/escaping bugs.
  - **`shell` (raw pipe)**: Bridges bidirectional raw `stdin`/`stdout`/`stderr` directly to `pwsh.exe -NoLogo -NoProfile` without PTY wrapping.
  - **`env` filtering (OpenSSH `AcceptEnv` style, Option A)**: Defaults to `["LANG", "LC_*", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR"]` (case-insensitive wildcard matching on Windows), plus a built-in safeguard blocking dangerous overrides (`PATH`, `PATHEXT`, `SYSTEMROOT`, `WINDIR`, `COMSPEC`, `USERPROFILE`, `HOME`, `TEMP`, `TMP`, `PSMODULEPATH`, `PYTHONUTF8`, `PYTHONIOENCODING`) even if a user configures `["*"]`.
  - **UTF-8 Alignment**: Forces `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` in child environments, and prepends UTF-8 console encoding setup in `pwsh` execution (`[Console]::InputEncoding`, `[Console]::OutputEncoding`, `$OutputEncoding`).
  - **Process Tree Cleanup**: On channel close, abort, or configured `exec` timeout, terminates the spawned `pwsh` process and all descendants via `taskkill /PID <pid> /T /F` (idempotent cleanup).
- **SFTP Subsystem**:
  - Implements core `SFTPStream` filesystem operations (`OPEN`, `READ`, `WRITE`, `CLOSE`, `FSTAT`, `STAT`, `LSTAT`, `OPENDIR`, `READDIR`, `REALPATH`, `MKDIR`, `RMDIR`, `REMOVE`, `RENAME`, `SETSTAT`, `FSETSTAT`, `READLINK`, `SYMLINK`).
  - `WORKSPACE` (`workspace`) acts purely as the default starting directory (`cwd` for `exec`/`shell` and base for relative SFTP paths), **not** a security sandbox. Clients may navigate to any path accessible to the OS account running the Node.js process, including Windows drive-letter paths (`/D:/foo`, `D:\foo`, `/C:/...`).
  - Tracks all open file and directory handles per SFTP session and deterministically closes them when the SFTP stream closes or errors.

## 3. Non-Goals

- No PTY / ConPTY (`node-pty`) terminal emulation.
- No legacy SCP protocol implementation (modern OpenSSH 9.0+ `scp` uses SFTP by default).
- No Windows SAM / local OS password login.
