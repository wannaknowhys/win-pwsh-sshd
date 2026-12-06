import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ACCEPT_ENV = [
  'LANG',
  'LC_*',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
];

// Built-in safeguard preventing accidental override of critical host/runtime variables
// even if a user configures acceptEnv: ["*"].
export const PROTECTED_ENV_VARS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'PSMODULEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PYTHONUTF8',
  'PYTHONIOENCODING',
]);

/**
 * Convert a glob-like pattern (supporting * and ?) to a case-insensitive RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
function wildcardToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = `^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`;
  return new RegExp(regexStr, 'i');
}

/**
 * Check whether a client-supplied environment variable name is permitted.
 * @param {string} name
 * @param {RegExp[]} acceptMatchers
 * @returns {boolean}
 */
export function isEnvAllowed(name, acceptMatchers) {
  if (typeof name !== 'string' || name.length === 0) {
    return false;
  }
  if (name.includes('=') || name.includes('\0')) {
    return false;
  }
  if (PROTECTED_ENV_VARS.has(name.toUpperCase())) {
    return false;
  }
  return acceptMatchers.some((re) => re.test(name));
}

function parseListEnv(value) {
  if (!value) {
    return null;
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Parse CLI arguments for --config <path>.
 * @param {string[]} argv
 * @returns {string | null}
 */
function getCliConfigPath(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) {
      return argv[i + 1];
    }
    if (argv[i].startsWith('--config=')) {
      return argv[i].slice('--config='.length);
    }
  }
  return null;
}

/**
 * Load and validate server configuration from file, environment variables, and defaults.
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const cliPath = getCliConfigPath(argv);
  const envConfigPath = env.WIN_PWSH_SSHD_CONFIG;
  const explicitPath = cliPath || envConfigPath;
  const defaultPath = path.resolve(process.cwd(), 'config.json');

  let fileConfig = {};
  let baseDir = process.cwd();
  let configPath = null;

  if (explicitPath) {
    configPath = path.resolve(process.cwd(), explicitPath);
    const raw = fs.readFileSync(configPath, 'utf8');
    fileConfig = JSON.parse(raw);
    baseDir = path.dirname(configPath);
  } else if (fs.existsSync(defaultPath)) {
    configPath = defaultPath;
    const raw = fs.readFileSync(defaultPath, 'utf8');
    fileConfig = JSON.parse(raw);
    baseDir = path.dirname(defaultPath);
  }

  const resolveFromBase = (target) =>
    path.isAbsolute(target) ? path.normalize(target) : path.resolve(baseDir, target);

  const host = env.SSH_HOST ?? fileConfig.host ?? '127.0.0.1';
  const portRaw = env.SSH_PORT ?? fileConfig.port ?? 2222;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port configuration: ${portRaw}`);
  }

  const pwshPath = env.SSH_PWSH_PATH ?? fileConfig.pwshPath ?? 'pwsh.exe';

  const workspaceInput = env.SSH_WORKSPACE ?? fileConfig.workspace ?? baseDir;
  const workspace = resolveFromBase(workspaceInput);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error(`Configured workspace directory does not exist: ${workspace}`);
  }

  const hostKeysRaw =
    parseListEnv(env.SSH_HOST_KEYS) ??
    fileConfig.hostKeys ??
    ['./keys/host_ecdsa_384.key'];
  if (!Array.isArray(hostKeysRaw) || hostKeysRaw.length === 0) {
    throw new Error('hostKeys must be a non-empty array of file paths.');
  }
  const hostKeys = hostKeysRaw.map(resolveFromBase);

  const authorizedKeysRaw =
    parseListEnv(env.SSH_AUTHORIZED_KEYS) ??
    fileConfig.authorizedKeysFiles ??
    ['./keys/authorized_keys'];
  if (!Array.isArray(authorizedKeysRaw) || authorizedKeysRaw.length === 0) {
    throw new Error('authorizedKeysFiles must be a non-empty array of file paths.');
  }
  const authorizedKeysFiles = authorizedKeysRaw.map(resolveFromBase);

  const acceptEnv =
    parseListEnv(env.SSH_ACCEPT_ENV) ??
    fileConfig.acceptEnv ??
    DEFAULT_ACCEPT_ENV;
  if (!Array.isArray(acceptEnv)) {
    throw new Error('acceptEnv must be an array of wildcard strings.');
  }
  const acceptEnvMatchers = acceptEnv.map(wildcardToRegex);

  const execTimeoutRaw = env.SSH_EXEC_TIMEOUT_MS ?? fileConfig.execTimeoutMs ?? 0;
  const execTimeoutMs = Number(execTimeoutRaw);
  if (!Number.isFinite(execTimeoutMs) || execTimeoutMs < 0) {
    throw new Error(`Invalid execTimeoutMs configuration: ${execTimeoutRaw}`);
  }

  const logLevel = env.SSH_LOG_LEVEL ?? fileConfig.logLevel ?? 'info';

  return {
    configPath,
    baseDir,
    host,
    port,
    pwshPath,
    workspace,
    hostKeys,
    authorizedKeysFiles,
    acceptEnv,
    acceptEnvMatchers,
    execTimeoutMs,
    logLevel,
  };
}
