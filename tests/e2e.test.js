import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import ssh2 from 'ssh2';
import { DEFAULT_ACCEPT_ENV } from '../src/config.js';
import { ensureHostKey } from '../src/init-keys.js';
import { createLogger } from '../src/logger.js';
import { createSshServer } from '../src/server.js';

const {
  Client,
  utils: { generateKeyPairSync },
} = ssh2;

const ROOT_DIR = process.cwd();
const TEMP_DIR = path.join(ROOT_DIR, 'temp', 'e2e');
const WORKSPACE_DIR = path.join(TEMP_DIR, 'workspace');
const OUTSIDE_DIR = path.join(TEMP_DIR, 'outside');

function runProcess(cmd, args, { env = process.env, input = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Command timed out: ${cmd} ${args.join(' ')}`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    if (input !== null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

async function writePrivateKeyFile(filePath, content) {
  await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform === 'win32') {
    const username = os.userInfo().username;
    const res = await runProcess('icacls', [
      filePath,
      '/inheritance:r',
      '/grant:r',
      `${username}:F`,
    ]);
    if (res.code !== 0) {
      throw new Error(`icacls failed for ${filePath}: ${res.stderr || res.stdout}`);
    }
  }
}

function wildcardToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
}

describe('win-pwsh-sshd end-to-end tests', () => {
  let serverInstance;
  let port;
  let key1PrivPath;
  let key2PrivPath;
  let unauthPrivPath;

  before(async () => {
    await fs.rm(TEMP_DIR, { recursive: true, force: true });
    await fs.mkdir(WORKSPACE_DIR, { recursive: true });
    await fs.mkdir(OUTSIDE_DIR, { recursive: true });

    const hostKeyPath = path.join(TEMP_DIR, 'host_ecdsa_384.key');
    ensureHostKey(hostKeyPath);

    const kp1 = generateKeyPairSync('ecdsa', { bits: 384 });
    const kp2 = generateKeyPairSync('ecdsa', { bits: 384 });
    const kpUnauth = generateKeyPairSync('ecdsa', { bits: 384 });

    key1PrivPath = path.join(TEMP_DIR, 'client1_ecdsa384');
    key2PrivPath = path.join(TEMP_DIR, 'client2_ecdsa384');
    unauthPrivPath = path.join(TEMP_DIR, 'unauth_ecdsa384');

    await writePrivateKeyFile(key1PrivPath, kp1.private);
    await writePrivateKeyFile(key2PrivPath, kp2.private);
    await writePrivateKeyFile(unauthPrivPath, kpUnauth.private);

    const auth1Path = path.join(TEMP_DIR, 'authorized_keys_1');
    const auth2Path = path.join(TEMP_DIR, 'authorized_keys_2');

    await fs.writeFile(auth1Path, `# primary key\n${kp1.public} client1\n`, 'utf8');
    // Test OpenSSH options prefix parsing in second authorized_keys file.
    await fs.writeFile(
      auth2Path,
      `restrict,port-forwarding ${kp2.public} client2\n`,
      'utf8'
    );

    const config = {
      host: '127.0.0.1',
      port: 0,
      pwshPath: 'pwsh.exe',
      workspace: WORKSPACE_DIR,
      hostKeys: [hostKeyPath],
      authorizedKeysFiles: [auth1Path, auth2Path],
      acceptEnv: DEFAULT_ACCEPT_ENV,
      acceptEnvMatchers: DEFAULT_ACCEPT_ENV.map(wildcardToRegex),
      execTimeoutMs: 0,
      logLevel: 'error',
    };

    const logger = createLogger(config.logLevel);
    serverInstance = createSshServer(config, logger);

    await new Promise((resolve) => {
      serverInstance.server.listen(0, '127.0.0.1', () => {
        port = serverInstance.server.address().port;
        resolve();
      });
    });
  });

  after(async () => {
    if (serverInstance) {
      await serverInstance.shutdown();
    }
    await fs.rm(TEMP_DIR, { recursive: true, force: true });
  });

  function baseSshArgs(identityPath) {
    return [
      '-i',
      identityPath,
      '-p',
      String(port),
      '-o',
      'BatchMode=yes',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=NUL',
      '-o',
      'LogLevel=ERROR',
    ];
  }

  test('authenticates keys across multiple authorized_keys files and rejects unknown keys', async () => {
    const res1 = await runProcess('ssh', [
      ...baseSshArgs(key1PrivPath),
      'tester@127.0.0.1',
      'Write-Output "auth1_ok"',
    ]);
    assert.equal(res1.code, 0);
    assert.equal(res1.stdout.trim(), 'auth1_ok');

    const res2 = await runProcess('ssh', [
      ...baseSshArgs(key2PrivPath),
      'tester@127.0.0.1',
      'Write-Output "auth2_ok"',
    ]);
    assert.equal(res2.code, 0);
    assert.equal(res2.stdout.trim(), 'auth2_ok');

    const resBad = await runProcess('ssh', [
      ...baseSshArgs(unauthPrivPath),
      'tester@127.0.0.1',
      'Write-Output "should_fail"',
    ]);
    assert.notEqual(resBad.code, 0);
  });

  test('exec enforces UTF-8, PYTHONUTF8=1, separates stdout/stderr, and preserves exit code', async () => {
    const cmd = [
      'Write-Output "你好世界_UTF8"',
      'Write-Output "PY=$($env:PYTHONUTF8)/$($env:PYTHONIOENCODING)"',
      '[Console]::Error.WriteLine("err_channel_中文")',
      'exit 42',
    ].join('; ');

    const res = await runProcess('ssh', [
      ...baseSshArgs(key1PrivPath),
      'tester@127.0.0.1',
      cmd,
    ]);

    assert.equal(res.code, 42);
    assert.match(res.stdout, /你好世界_UTF8/);
    assert.match(res.stdout, /PY=1\/utf-8/);
    assert.doesNotMatch(res.stdout, /err_channel/);
    assert.match(res.stderr, /err_channel_中文/);
  });

  test('env filtering accepts allowlisted vars and blocks unlisted/protected vars', async () => {
    const res = await runProcess(
      'ssh',
      [
        ...baseSshArgs(key1PrivPath),
        '-o',
        'SendEnv=LANG',
        '-o',
        'SendEnv=CUSTOM_BLOCKED',
        '-o',
        'SendEnv=PATH',
        'tester@127.0.0.1',
        'Write-Output "LANG=$($env:LANG)|BLOCKED=$($env:CUSTOM_BLOCKED)|HAS_PATH=$([bool]$env:PATH)"',
      ],
      {
        env: {
          ...process.env,
          LANG: 'en_US.UTF-8',
          CUSTOM_BLOCKED: 'secret_value',
        },
      }
    );

    assert.equal(res.code, 0);
    assert.match(res.stdout, /LANG=en_US\.UTF-8\|BLOCKED=\|HAS_PATH=True/);
  });

  test('raw-pipe shell executes commands without PTY', async () => {
    const res = await runProcess(
      'ssh',
      ['-T', ...baseSshArgs(key1PrivPath), 'tester@127.0.0.1'],
      {
        input: 'Write-Output "raw_shell_hello"\nexit 0\n',
      }
    );

    assert.equal(res.code, 0);
    assert.match(res.stdout, /raw_shell_hello/);
  });

  test('sftp supports upload, download, and navigation outside workspace', async () => {
    const localSrc = path.join(TEMP_DIR, 'local_upload.txt');
    const localDst = path.join(TEMP_DIR, 'local_download.txt');
    const payload = 'Hello SFTP 中文内容 12345\n';
    await fs.writeFile(localSrc, payload, 'utf8');

    const outsideTargetSftp = `/${OUTSIDE_DIR.replace(/\\/g, '/')}/moved.txt`;
    const batchCommands = [
      'pwd',
      `put "${localSrc.replace(/\\/g, '/')}" uploaded.txt`,
      'ls',
      `rename uploaded.txt "${outsideTargetSftp}"`,
      `cd "${`/${OUTSIDE_DIR.replace(/\\/g, '/')}`}"`,
      `get moved.txt "${localDst.replace(/\\/g, '/')}"`,
      'rm moved.txt',
      'bye',
    ].join('\n');

    const res = await runProcess(
      'sftp',
      [
        '-i',
        key1PrivPath,
        '-P',
        String(port),
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        'UserKnownHostsFile=NUL',
        '-o',
        'LogLevel=ERROR',
        '-b',
        '-',
        'tester@127.0.0.1',
      ],
      { input: batchCommands }
    );

    assert.equal(res.code, 0, `sftp failed: ${res.stderr}`);
    const downloaded = await fs.readFile(localDst, 'utf8');
    assert.equal(downloaded, payload);
  });

  test('scp works via SFTP backend', async () => {
    const scpSrc = path.join(TEMP_DIR, 'scp_src.txt');
    const scpDst = path.join(TEMP_DIR, 'scp_dst.txt');
    const payload = 'SCP over SFTP payload 测试\n';
    await fs.writeFile(scpSrc, payload, 'utf8');

    const uploadRes = await runProcess('scp', [
      '-i',
      key1PrivPath,
      '-P',
      String(port),
      '-o',
      'BatchMode=yes',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=NUL',
      '-o',
      'LogLevel=ERROR',
      scpSrc,
      'tester@127.0.0.1:scp_remote.txt',
    ]);
    assert.equal(uploadRes.code, 0, `scp upload failed: ${uploadRes.stderr}`);

    const downloadRes = await runProcess('scp', [
      '-i',
      key1PrivPath,
      '-P',
      String(port),
      '-o',
      'BatchMode=yes',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=NUL',
      '-o',
      'LogLevel=ERROR',
      'tester@127.0.0.1:scp_remote.txt',
      scpDst,
    ]);
    assert.equal(downloadRes.code, 0, `scp download failed: ${downloadRes.stderr}`);

    const downloaded = await fs.readFile(scpDst, 'utf8');
    assert.equal(downloaded, payload);
  });

  test('rejects pty-req cleanly and still allows exec on the same connection', async () => {
    const privateKey = await fs.readFile(key1PrivPath, 'utf8');
    const result = await new Promise((resolve, reject) => {
      const conn = new Client();
      conn.on('error', reject);
      conn.on('ready', () => {
        conn.exec('Write-Output "should_not_run"', { pty: true }, (ptyErr) => {
          if (!ptyErr) {
            conn.end();
            return reject(new Error('Expected pty-req to be rejected'));
          }
          conn.exec('Write-Output "after_pty_reject"', (err, stream) => {
            if (err) {
              conn.end();
              return reject(err);
            }
            let stdout = '';
            stream.on('data', (chunk) => {
              stdout += chunk.toString('utf8');
            });
            stream.on('close', (code) => {
              conn.end();
              resolve({ ptyErr: ptyErr.message, code, stdout });
            });
          });
        });
      });
      conn.connect({
        host: '127.0.0.1',
        port,
        username: 'tester',
        privateKey,
      });
    });

    assert.match(result.ptyErr, /pseudo-terminal/i);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /after_pty_reject/);
  });

  test('execTimeoutMs terminates pwsh process tree with exit code 124', async () => {
    const hostKeyPath = path.join(TEMP_DIR, 'host_ecdsa_384.key');
    const auth1Path = path.join(TEMP_DIR, 'authorized_keys_1');
    const timeoutConfig = {
      host: '127.0.0.1',
      port: 0,
      pwshPath: 'pwsh.exe',
      workspace: WORKSPACE_DIR,
      hostKeys: [hostKeyPath],
      authorizedKeysFiles: [auth1Path],
      acceptEnv: DEFAULT_ACCEPT_ENV,
      acceptEnvMatchers: DEFAULT_ACCEPT_ENV.map(wildcardToRegex),
      execTimeoutMs: 600,
      logLevel: 'error',
    };
    const timeoutServer = createSshServer(timeoutConfig, createLogger('error'));
    await new Promise((resolve) => timeoutServer.server.listen(0, '127.0.0.1', resolve));
    const tPort = timeoutServer.server.address().port;

    try {
      const res = await runProcess('ssh', [
        '-i',
        key1PrivPath,
        '-p',
        String(tPort),
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'StrictHostKeyChecking=no',
        '-o',
        'UserKnownHostsFile=NUL',
        '-o',
        'LogLevel=ERROR',
        'tester@127.0.0.1',
        'pwsh -NoLogo -NoProfile -Command "Start-Sleep -Seconds 30"',
      ]);
      assert.equal(res.code, 124);
      assert.match(res.stderr, /Command timed out/);
      assert.equal(timeoutServer.activeChildren.size, 0);
    } finally {
      await timeoutServer.shutdown();
    }
  });
});
