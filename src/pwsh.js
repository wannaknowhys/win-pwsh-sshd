import { spawn } from 'node:child_process';
import { isEnvAllowed } from './config.js';

const UTF8_PREAMBLE = [
  '[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
].join('\n');

/**
 * Filter a client-supplied environment variable against configured acceptEnv patterns.
 * @param {string} name
 * @param {string} value
 * @param {RegExp[]} acceptMatchers
 * @returns {boolean}
 */
export function filterSessionEnv(name, value, acceptMatchers) {
  if (typeof value !== 'string') {
    return false;
  }
  return isEnvAllowed(name, acceptMatchers);
}

/**
 * Build child process environment with forced UTF-8 Python settings.
 * @param {Record<string, string>} sessionEnv
 * @returns {NodeJS.ProcessEnv}
 */
export function buildChildEnv(sessionEnv) {
  return {
    ...process.env,
    ...sessionEnv,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
}

/**
 * Kill a process and its entire descendant tree idempotently.
 * @param {number} pid
 * @param {ReturnType<import('./logger.js').createLogger>} logger
 * @returns {Promise<void>}
 */
export function killProcessTree(pid, logger) {
  if (!pid) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', (err) => {
        logger.debug('taskkill error (process may already have exited)', {
          pid,
          error: err.message,
        });
        resolve();
      });
      killer.on('close', () => resolve());
      return;
    }

    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already exited.
    }
    resolve();
  });
}

/**
 * Wire an interactive/exec pwsh child process to an SSH channel stream
 * with deterministic cleanup and optional execution timeout.
 */
function attachProcessToChannel({
  child,
  stream,
  activeChildren,
  timeoutMs,
  logger,
  mode,
}) {
  let exited = false;
  let streamClosed = false;
  let timedOut = false;
  let cleanupStarted = false;
  let timeoutHandle = null;

  const entry = {
    pid: child.pid,
    mode,
    kill: () => killProcessTree(child.pid, logger),
  };
  activeChildren.add(entry);

  const cleanup = () => {
    if (cleanupStarted || exited) {
      return;
    }
    cleanupStarted = true;
    if (child.pid) {
      void killProcessTree(child.pid, logger);
    }
  };

  if (timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      if (exited) {
        return;
      }
      timedOut = true;
      logger.warn('pwsh process timed out; killing process tree', {
        pid: child.pid,
        mode,
        timeoutMs,
      });
      try {
        stream.stderr.write(`\r\n[win-pwsh-sshd] Command timed out after ${timeoutMs}ms.\r\n`);
      } catch {
        // Ignore if stream is already closed.
      }
      cleanup();
    }, timeoutMs);
  }

  // Keep stream open until child.on('close') so stderr flushes and exit code is sent.
  child.stdout.pipe(stream, { end: false });
  child.stderr.pipe(stream.stderr, { end: false });
  stream.pipe(child.stdin);

  child.stdin.on('error', (err) => {
    if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') {
      logger.debug('Child stdin error', { pid: child.pid, error: err.message });
    }
  });

  stream.on('error', (err) => {
    logger.debug('SSH channel stream error', { pid: child.pid, error: err.message });
    cleanup();
  });

  stream.on('close', () => {
    streamClosed = true;
    cleanup();
  });

  child.on('error', (err) => {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    exited = true;
    activeChildren.delete(entry);
    logger.error('Failed to spawn pwsh process', { mode, error: err.message });
    if (!streamClosed) {
      streamClosed = true;
      try {
        stream.stderr.write(`[win-pwsh-sshd] Failed to start pwsh: ${err.message}\n`);
        stream.exit(127);
        stream.end();
      } catch {
        // Ignore stream write failure on disconnect.
      }
    }
  });

  child.on('close', (code) => {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    exited = true;
    activeChildren.delete(entry);

    if (!streamClosed) {
      streamClosed = true;
      const exitCode = timedOut ? 124 : (typeof code === 'number' ? code : 1);
      try {
        stream.exit(exitCode);
        stream.end();
      } catch {
        // Ignore if channel already closed concurrently.
      }
    }
  });
}

/**
 * Execute a single SSH exec command via pwsh.exe -EncodedCommand (without PTY).
 */
export function runExec({
  command,
  stream,
  config,
  sessionEnv,
  activeChildren,
  logger,
}) {
  if (!command || command.trim().length === 0) {
    stream.exit(0);
    stream.end();
    return;
  }

  const script = `${UTF8_PREAMBLE}\n${command}`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  logger.debug('Spawning pwsh exec', {
    cwd: config.workspace,
    commandLength: command.length,
  });

  const child = spawn(
    config.pwshPath,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      cwd: config.workspace,
      env: buildChildEnv(sessionEnv),
      windowsHide: true,
    }
  );

  attachProcessToChannel({
    child,
    stream,
    activeChildren,
    timeoutMs: config.execTimeoutMs,
    logger,
    mode: 'exec',
  });
}

/**
 * Start an interactive raw-pipe pwsh shell (no PTY/ConPTY).
 */
export function runRawShell({
  stream,
  config,
  sessionEnv,
  activeChildren,
  logger,
}) {
  logger.debug('Spawning raw-pipe pwsh shell', { cwd: config.workspace });

  const child = spawn(
    config.pwshPath,
    ['-NoLogo', '-NoProfile', '-NoExit', '-Command', UTF8_PREAMBLE],
    {
      cwd: config.workspace,
      env: buildChildEnv(sessionEnv),
      windowsHide: true,
    }
  );

  attachProcessToChannel({
    child,
    stream,
    activeChildren,
    timeoutMs: 0,
    logger,
    mode: 'shell',
  });
}
