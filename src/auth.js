import crypto from 'node:crypto';
import fs from 'node:fs';
import ssh2 from 'ssh2';

const { utils } = ssh2;

const KNOWN_KEY_TYPES = [
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
];

/**
 * Extract the key substring starting from the key algorithm token,
 * skipping any leading OpenSSH authorized_keys options (including quoted values).
 * @param {string} line
 * @returns {string | null}
 */
function extractKeySegment(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }

  // Fast path: line starts directly with a known key type.
  for (const type of KNOWN_KEY_TYPES) {
    if (trimmed.startsWith(`${type} `) || trimmed.startsWith(`${type}\t`)) {
      return trimmed;
    }
  }

  // Scan whitespace-separated tokens outside double quotes to skip options prefix.
  let inQuotes = false;
  let escaped = false;
  let tokenStart = 0;

  for (let i = 0; i <= trimmed.length; i += 1) {
    const ch = i < trimmed.length ? trimmed[i] : ' ';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === ' ' || ch === '\t')) {
      const token = trimmed.slice(tokenStart, i);
      if (KNOWN_KEY_TYPES.includes(token)) {
        return trimmed.slice(tokenStart);
      }
      while (i + 1 < trimmed.length && (trimmed[i + 1] === ' ' || trimmed[i + 1] === '\t')) {
        i += 1;
      }
      tokenStart = i + 1;
    }
  }

  return null;
}

/**
 * Parse a single authorized_keys file into ssh2 parsed public keys.
 * @param {string} filePath
 * @param {ReturnType<import('./logger.js').createLogger>} logger
 */
function parseAuthorizedKeysFile(filePath, logger) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const keys = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const segment = extractKeySegment(lines[idx]);
    if (!segment) {
      continue;
    }
    const parsed = utils.parseKey(segment);
    if (parsed instanceof Error || !parsed) {
      logger.warn('Failed to parse authorized_keys entry', {
        filePath,
        line: idx + 1,
        reason: parsed instanceof Error ? parsed.message : 'Unknown parse error',
      });
      continue;
    }
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    for (const key of entries) {
      if (key && typeof key.getPublicSSH === 'function') {
        keys.push({ key, filePath, line: idx + 1 });
      }
    }
  }

  return keys;
}

/**
 * Create a public-key authenticator supporting multiple authorized_keys files
 * with mtime-based hot reload.
 * @param {string[]} authorizedKeysFiles
 * @param {ReturnType<import('./logger.js').createLogger>} logger
 */
export function createAuthenticator(authorizedKeysFiles, logger) {
  const cache = new Map();

  function loadAllKeys() {
    const allKeys = [];
    for (const filePath of authorizedKeysFiles) {
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch (err) {
        if (err.code === 'ENOENT') {
          logger.warn('authorized_keys file not found', { filePath });
        } else {
          logger.error('Failed to stat authorized_keys file', {
            filePath,
            error: err.message,
          });
        }
        cache.delete(filePath);
        continue;
      }

      const cached = cache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        allKeys.push(...cached.keys);
        continue;
      }

      try {
        const keys = parseAuthorizedKeysFile(filePath, logger);
        cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, keys });
        allKeys.push(...keys);
        logger.debug('Loaded authorized_keys file', { filePath, count: keys.length });
      } catch (err) {
        logger.error('Failed to read authorized_keys file', {
          filePath,
          error: err.message,
        });
      }
    }
    return allKeys;
  }

  // Warm cache on initialization and report key count.
  const initialKeys = loadAllKeys();
  if (initialKeys.length === 0) {
    logger.warn('No authorized public keys loaded; all SSH logins will be rejected until a key is added.');
  } else {
    logger.info('Authorized public keys loaded', {
      files: authorizedKeysFiles.length,
      keys: initialKeys.length,
    });
  }

  /**
   * Handle ssh2 client 'authentication' event.
   * @param {import('ssh2').AuthContext} ctx
   * @param {string} remoteAddress
   */
  return function authenticate(ctx, remoteAddress) {
    if (ctx.method !== 'publickey') {
      return ctx.reject(['publickey']);
    }

    const candidates = loadAllKeys();
    const clientPubBytes = ctx.key?.data;
    if (!Buffer.isBuffer(clientPubBytes)) {
      return ctx.reject(['publickey']);
    }

    for (const entry of candidates) {
      const { key } = entry;
      if (ctx.key.algo !== key.type) {
        continue;
      }
      const keyBytes = key.getPublicSSH();
      if (
        keyBytes.length !== clientPubBytes.length ||
        !crypto.timingSafeEqual(clientPubBytes, keyBytes)
      ) {
        continue;
      }

      // First probe request has no signature; accept so client proceeds to sign.
      if (!ctx.signature) {
        return ctx.accept();
      }

      const verified = key.verify(ctx.blob, ctx.signature, ctx.sigAlgo);
      if (verified === true) {
        logger.info('SSH publickey authentication succeeded', {
          user: ctx.username,
          remoteAddress,
          keyType: key.type,
          source: `${entry.filePath}:${entry.line}`,
        });
        return ctx.accept();
      }
    }

    logger.warn('SSH publickey authentication rejected', {
      user: ctx.username,
      remoteAddress,
      keyAlgo: ctx.key?.algo,
      hasSignature: Boolean(ctx.signature),
    });
    return ctx.reject(['publickey']);
  };
}
