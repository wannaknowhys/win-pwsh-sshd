const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * Create a lightweight structured console logger.
 * @param {string} [level='info']
 */
export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  function emit(lvl, msg, meta) {
    if ((LEVELS[lvl] ?? LEVELS.info) < threshold) {
      return;
    }
    const ts = new Date().toISOString();
    const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    const line = `[${ts}] [${lvl.toUpperCase()}] ${msg}${suffix}`;
    if (lvl === 'error' || lvl === 'warn') {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}
