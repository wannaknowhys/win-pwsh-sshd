import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ssh2 from 'ssh2';
import { loadConfig } from './config.js';

const { utils } = ssh2;

/**
 * Generate an ECDSA P-384 OpenSSH private key if the target file does not exist.
 * @param {string} keyPath
 * @returns {{ created: boolean, keyPath: string }}
 */
export function ensureHostKey(keyPath) {
  if (fs.existsSync(keyPath)) {
    return { created: false, keyPath };
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const { private: privateKey } = utils.generateKeyPairSync('ecdsa', { bits: 384 });
  fs.writeFileSync(keyPath, privateKey, { encoding: 'utf8', mode: 0o600 });
  return { created: true, keyPath };
}

/**
 * Ensure an authorized_keys file exists with a helpful header comment.
 * @param {string} authFilePath
 * @returns {{ created: boolean, authFilePath: string }}
 */
export function ensureAuthorizedKeysFile(authFilePath) {
  if (fs.existsSync(authFilePath)) {
    return { created: false, authFilePath };
  }
  fs.mkdirSync(path.dirname(authFilePath), { recursive: true });
  const template =
    '# Add one OpenSSH ECDSA P-384/P-521 public key per line (e.g. ssh-keygen -t ecdsa -b 384)\n';
  fs.writeFileSync(authFilePath, template, { encoding: 'utf8', mode: 0o600 });
  return { created: true, authFilePath };
}

function runCli() {
  const args = process.argv.slice(2);
  const config = loadConfig(args);

  for (const keyPath of config.hostKeys) {
    const res = ensureHostKey(keyPath);
    console.log(
      res.created
        ? `Generated host key: ${res.keyPath}`
        : `Host key already exists: ${res.keyPath}`
    );
  }

  for (const authPath of config.authorizedKeysFiles) {
    const res = ensureAuthorizedKeysFile(authPath);
    console.log(
      res.created
        ? `Created authorized_keys template: ${res.authFilePath}`
        : `authorized_keys file already exists: ${res.authFilePath}`
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
