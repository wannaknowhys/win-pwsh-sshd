import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import ssh2 from 'ssh2';
import { createAuthenticator } from './auth.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { filterSessionEnv, runExec, runRawShell } from './pwsh.js';
import { attachSftpHandlers } from './sftp.js';

const { Server } = ssh2;

// Hardened algorithm policy: prefer ECDSA/ECDH P-384+, disable weak algorithms,
// P-256 (nistp256), Curve25519/Ed25519, SHA-1/SHA-256 KEX/MAC, and legacy ciphers.
export const HARDENED_ALGORITHMS = {
  kex: [
    'ecdh-sha2-nistp384',
    'ecdh-sha2-nistp521',
    'diffie-hellman-group16-sha512',
    'diffie-hellman-group18-sha512',
  ],
  serverHostKey: [
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'rsa-sha2-512',
  ],
  cipher: [
    'aes256-gcm@openssh.com',
    'aes256-ctr',
  ],
  hmac: [
    'hmac-sha2-512-etm@openssh.com',
    'hmac-sha2-512',
  ],
  compress: ['none'],
};

/**
 * Load and validate host private key buffers from configured paths.
 * @param {string[]} hostKeyPaths
 * @returns {Buffer[]}
 */
function loadHostKeys(hostKeyPaths) {
  return hostKeyPaths.map((keyPath) => {
    if (!fs.existsSync(keyPath)) {
      throw new Error(
        `Host key not found at ${keyPath}. Run "npm run init-keys" to generate it.`
      );
    }
    return fs.readFileSync(keyPath);
  });
}

/**
 * Create and configure an ssh2.Server instance without binding a port yet.
 * @param {ReturnType<typeof loadConfig>} config
 * @param {ReturnType<typeof createLogger>} logger
 */
export function createSshServer(config, logger) {
  const hostKeys = loadHostKeys(config.hostKeys);
  const authenticate = createAuthenticator(config.authorizedKeysFiles, logger);
  const activeChildren = new Set();
  const activeClients = new Set();

  const server = new Server({ hostKeys, algorithms: HARDENED_ALGORITHMS }, (client, info) => {
    activeClients.add(client);
    const remoteAddress = info?.ip ?? 'unknown';
    logger.debug('Client TCP connected', { remoteAddress });

    client.on('authentication', (ctx) => authenticate(ctx, remoteAddress));

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        const sessionEnv = Object.create(null);

        // Reject PTY allocation explicitly so clients use clean raw streams.
        session.on('pty', (_acceptPty, rejectPty) => {
          logger.debug('Rejected pty-req (no PTY mode)');
          if (typeof rejectPty === 'function') {
            rejectPty();
          }
        });

        session.on('env', (acceptEnvReq, rejectEnvReq, envInfo) => {
          const allowed = filterSessionEnv(
            envInfo.key,
            envInfo.val,
            config.acceptEnvMatchers
          );
          if (allowed) {
            sessionEnv[envInfo.key] = envInfo.val;
            logger.debug('Accepted session env', { key: envInfo.key });
            if (typeof acceptEnvReq === 'function') {
              acceptEnvReq();
            }
          } else {
            logger.debug('Rejected session env', { key: envInfo.key });
            if (typeof rejectEnvReq === 'function') {
              rejectEnvReq();
            }
          }
        });

        session.on('exec', (acceptExec, _rejectExec, execInfo) => {
          const stream = acceptExec();
          runExec({
            command: execInfo.command,
            stream,
            config,
            sessionEnv,
            activeChildren,
            logger,
          });
        });

        session.on('shell', (acceptShell) => {
          const stream = acceptShell();
          runRawShell({
            stream,
            config,
            sessionEnv,
            activeChildren,
            logger,
          });
        });

        session.on('sftp', (acceptSftp) => {
          const sftpStream = acceptSftp();
          attachSftpHandlers(sftpStream, config, logger);
        });
      });
    });

    client.on('error', (err) => {
      logger.warn('SSH client connection error', {
        remoteAddress,
        error: err.message,
      });
    });

    client.on('close', () => {
      activeClients.delete(client);
      logger.debug('Client disconnected', { remoteAddress });
    });
  });

  server.on('error', (err) => {
    logger.error('SSH server error', { error: err.message });
  });

  async function shutdown() {
    logger.info('Shutting down SSH server...');
    await Promise.all(Array.from(activeChildren, (entry) => entry.kill()));
    for (const client of activeClients) {
      try {
        client.end();
      } catch {
        // Ignore already closed clients.
      }
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
    logger.info('SSH server stopped.');
  }

  return { server, shutdown, activeChildren };
}

function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`[FATAL] Failed to load config: ${err.message}`);
    process.exit(1);
  }

  const logger = createLogger(config.logLevel);
  let instance;
  try {
    instance = createSshServer(config, logger);
  } catch (err) {
    logger.error(`Failed to initialize SSH server: ${err.message}`);
    process.exit(1);
  }

  instance.server.listen(config.port, config.host, () => {
    const addr = instance.server.address();
    logger.info('win-pwsh-sshd listening', {
      host: addr?.address ?? config.host,
      port: addr?.port ?? config.port,
      workspace: config.workspace,
      pwshPath: config.pwshPath,
      acceptEnv: config.acceptEnv,
    });
  });

  let shuttingDown = false;
  const handleSignal = (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal}`);
    instance.shutdown().then(
      () => process.exit(0),
      (err) => {
        logger.error('Error during shutdown', { error: err.message });
        process.exit(1);
      }
    );
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
