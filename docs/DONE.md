# DONE — `win-pwsh-sshd`

Completed items are archived verbatim from `TODO.md` with completion dates.

- [x] Initialize project scaffold, `.gitignore`, and documentation (`docs/DESIGN.md`, `docs/TODO.md`, `docs/DONE.md`) (2026-12-01)
- [x] Install `ssh2` dependency and verify ESM compatibility (2026-12-01)
- [x] Implement configuration loader (`src/config.js`) with `acceptEnv` wildcard & safety rules (2026-12-01)
- [x] Implement host key generator (`src/init-keys.js`) and multi-file `authorized_keys` verifier (`src/auth.js`) (2026-12-01)
- [x] Implement `pwsh` process launcher, UTF-8 setup, `exec`, raw pipe `shell`, and `taskkill` tree cleanup (`src/pwsh.js`) (2026-12-01)
- [x] Implement SFTP subsystem handler (`src/sftp.js`) with Windows drive path mapping and handle lifecycle cleanup (2026-12-01)
- [x] Implement server entry point (`src/server.js`) with graceful shutdown and structured logging (2026-12-01)
- [x] Provide `config.example.json`, `.env.example`, `README.md`, and `README.zh-CN.md` (2026-12-01)
- [x] Run end-to-end verification against local OpenSSH clients (`ssh`, `sftp`, `scp`) (2026-12-01)
- [x] Verify `git status` / `.gitignore` hygiene and push to public GitHub repository `win-pwsh-sshd` (2026-12-01)
