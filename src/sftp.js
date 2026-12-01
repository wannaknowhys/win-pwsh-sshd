import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import ssh2 from 'ssh2';

const {
  utils: {
    sftp: { STATUS_CODE, OPEN_MODE },
  },
} = ssh2;

const MAX_READ_LEN = 1024 * 1024;
const READDIR_BATCH_SIZE = 64;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Map an SFTP client path into a host filesystem path using workspace as the
 * default base for relative paths (without sandbox restriction).
 * @param {string} reqPath
 * @param {string} baseWorkspace
 * @returns {string}
 */
export function sftpToHostPath(reqPath, baseWorkspace) {
  if (!reqPath || reqPath === '.') {
    return baseWorkspace;
  }

  if (process.platform === 'win32') {
    if (reqPath === '/') {
      return path.parse(baseWorkspace).root;
    }

    // Handle SFTP POSIX-wrapped Windows drive paths: /D:/foo or /D:
    const slashDriveMatch = /^\/([A-Za-z]:)(?:\/(.*))?$/.exec(reqPath);
    if (slashDriveMatch) {
      const drive = slashDriveMatch[1];
      const rest = slashDriveMatch[2] ?? '';
      return rest ? `${drive}\\${rest.replace(/\//g, '\\')}` : `${drive}\\`;
    }

    // Handle bare drive specifier like D: or D:/foo
    if (/^[A-Za-z]:$/.test(reqPath)) {
      return `${reqPath}\\`;
    }
    if (/^[A-Za-z]:[\\/]/.test(reqPath)) {
      return path.normalize(reqPath);
    }

    // UNC path
    if (reqPath.startsWith('\\\\') || reqPath.startsWith('//')) {
      return path.normalize(reqPath);
    }

    // Leading slash without drive letter maps to the workspace drive root
    if (reqPath.startsWith('/')) {
      return path.resolve(path.parse(baseWorkspace).root, reqPath.slice(1));
    }

    return path.resolve(baseWorkspace, reqPath);
  }

  if (reqPath.startsWith('/')) {
    return path.normalize(reqPath);
  }
  return path.resolve(baseWorkspace, reqPath);
}

/**
 * Format a host path for SFTP responses (e.g. D:\foo -> /D:/foo on Windows).
 * @param {string} hostPath
 * @returns {string}
 */
export function hostToSftpPath(hostPath) {
  const posix = hostPath.replace(/\\/g, '/');
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(posix)) {
    return `/${posix}`;
  }
  return posix;
}

function sftpFlagsToNodeFlags(flags) {
  const read = (flags & OPEN_MODE.READ) !== 0;
  const write = (flags & OPEN_MODE.WRITE) !== 0;
  let nodeFlags = 0;

  if (read && write) {
    nodeFlags |= fsConstants.O_RDWR;
  } else if (write) {
    nodeFlags |= fsConstants.O_WRONLY;
  } else if (read) {
    nodeFlags |= fsConstants.O_RDONLY;
  } else {
    return null;
  }

  if (flags & OPEN_MODE.APPEND) nodeFlags |= fsConstants.O_APPEND;
  if (flags & OPEN_MODE.CREAT) nodeFlags |= fsConstants.O_CREAT;
  if (flags & OPEN_MODE.TRUNC) nodeFlags |= fsConstants.O_TRUNC;
  if (flags & OPEN_MODE.EXCL) nodeFlags |= fsConstants.O_EXCL;
  return nodeFlags;
}

function mapFsErrorToStatus(err) {
  switch (err?.code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return STATUS_CODE.NO_SUCH_FILE;
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return STATUS_CODE.PERMISSION_DENIED;
    case 'EOPNOTSUPP':
    case 'ENOSYS':
      return STATUS_CODE.OP_UNSUPPORTED;
    default:
      return STATUS_CODE.FAILURE;
  }
}

function statsToAttrs(stats) {
  return {
    mode: stats.mode,
    uid: stats.uid ?? 0,
    gid: stats.gid ?? 0,
    size: stats.size,
    atime: Math.floor(stats.atimeMs / 1000),
    mtime: Math.floor(stats.mtimeMs / 1000),
  };
}

function formatModeString(mode) {
  let typeChar = '-';
  if ((mode & 0o170000) === 0o040000) typeChar = 'd';
  else if ((mode & 0o170000) === 0o120000) typeChar = 'l';

  const perms = [
    mode & 0o400 ? 'r' : '-',
    mode & 0o200 ? 'w' : '-',
    mode & 0o100 ? 'x' : '-',
    mode & 0o040 ? 'r' : '-',
    mode & 0o020 ? 'w' : '-',
    mode & 0o010 ? 'x' : '-',
    mode & 0o004 ? 'r' : '-',
    mode & 0o002 ? 'w' : '-',
    mode & 0o001 ? 'x' : '-',
  ].join('');

  return `${typeChar}${perms}`;
}

function formatLongname(name, stats) {
  const modeStr = formatModeString(stats.mode);
  const nlink = String(stats.nlink ?? 1).padStart(3);
  const size = String(stats.size).padStart(10);
  const d = new Date(stats.mtimeMs);
  const month = MONTHS[d.getUTCMonth()];
  const day = String(d.getUTCDate()).padStart(2, ' ');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${modeStr} ${nlink} owner group ${size} ${month} ${day} ${hh}:${mm} ${name}`;
}

/**
 * Attach SFTP subsystem handlers to an ssh2 SFTPStream.
 * @param {import('ssh2').SFTPWrapper} sftpStream
 * @param {object} config
 * @param {ReturnType<import('./logger.js').createLogger>} logger
 */
export function attachSftpHandlers(sftpStream, config, logger) {
  let nextHandleId = 1;
  const handles = new Map();

  function allocateHandle(entry) {
    const id = nextHandleId;
    nextHandleId += 1;
    handles.set(id, entry);
    const buf = Buffer.allocUnsafe(4);
    buf.writeUInt32BE(id, 0);
    return buf;
  }

  function getHandle(buf) {
    if (!Buffer.isBuffer(buf) || buf.length !== 4) {
      return null;
    }
    const id = buf.readUInt32BE(0);
    return { id, entry: handles.get(id) ?? null };
  }

  async function closeAllHandles() {
    const pending = [];
    for (const [id, entry] of handles.entries()) {
      handles.delete(id);
      if (entry.type === 'file' && entry.fh) {
        pending.push(entry.fh.close().catch(() => {}));
      }
    }
    await Promise.all(pending);
  }

  function sendError(reqid, err) {
    logger.debug('SFTP operation error', {
      reqid,
      code: err?.code,
      message: err?.message,
    });
    sftpStream.status(reqid, mapFsErrorToStatus(err), err?.message ?? 'SFTP error');
  }

  sftpStream.on('close', () => {
    void closeAllHandles();
  });
  sftpStream.on('end', () => {
    void closeAllHandles().finally(() => {
      // ssh2's SFTPStream omits exit-status on close, causing OpenSSH scp to see exit -1.
      if (
        sftpStream._protocol &&
        sftpStream.outgoing?.state === 'open' &&
        typeof sftpStream._protocol.exitStatus === 'function'
      ) {
        sftpStream._protocol.exitStatus(sftpStream.outgoing.id, 0);
      }
      sftpStream.end();
    });
  });
  sftpStream.on('error', (err) => {
    logger.debug('SFTP stream error', { error: err.message });
    void closeAllHandles().finally(() => {
      sftpStream.destroy();
    });
  });

  sftpStream.on('REALPATH', async (reqid, reqPath) => {
    try {
      const target = sftpToHostPath(reqPath, config.workspace);
      let resolved;
      try {
        resolved = await fs.realpath(target);
      } catch {
        resolved = path.resolve(target);
      }
      const sftpPath = hostToSftpPath(resolved);
      sftpStream.name(reqid, [
        {
          filename: sftpPath,
          longname: sftpPath,
          attrs: {},
        },
      ]);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('STAT', async (reqid, reqPath) => {
    try {
      const hostPath = sftpToHostPath(reqPath, config.workspace);
      const stats = await fs.stat(hostPath);
      sftpStream.attrs(reqid, statsToAttrs(stats));
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('LSTAT', async (reqid, reqPath) => {
    try {
      const hostPath = sftpToHostPath(reqPath, config.workspace);
      const stats = await fs.lstat(hostPath);
      sftpStream.attrs(reqid, statsToAttrs(stats));
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('FSTAT', async (reqid, handleBuf) => {
    const ref = getHandle(handleBuf);
    if (!ref || !ref.entry || ref.entry.type !== 'file') {
      return sftpStream.status(reqid, STATUS_CODE.FAILURE, 'Invalid file handle');
    }
    try {
      const stats = await ref.entry.fh.stat();
      sftpStream.attrs(reqid, statsToAttrs(stats));
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('OPEN', async (reqid, filename, flags, attrs) => {
    const nodeFlags = sftpFlagsToNodeFlags(flags);
    if (nodeFlags === null) {
      return sftpStream.status(reqid, STATUS_CODE.OP_UNSUPPORTED, 'Unsupported open flags');
    }
    const hostPath = sftpToHostPath(filename, config.workspace);
    const mode = typeof attrs?.mode === 'number' ? attrs.mode : 0o666;
    try {
      const fh = await fs.open(hostPath, nodeFlags, mode);
      const handleBuf = allocateHandle({ type: 'file', fh, hostPath });
      sftpStream.handle(reqid, handleBuf);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('READ', async (reqid, handleBuf, offset, length) => {
    const ref = getHandle(handleBuf);
    if (!ref || !ref.entry || ref.entry.type !== 'file') {
      return sftpStream.status(reqid, STATUS_CODE.FAILURE, 'Invalid file handle');
    }
    const readLen = Math.min(Math.max(0, length), MAX_READ_LEN);
    const buffer = Buffer.allocUnsafe(readLen);
    try {
      const { bytesRead } = await ref.entry.fh.read(buffer, 0, readLen, offset);
      if (bytesRead === 0) {
        return sftpStream.status(reqid, STATUS_CODE.EOF);
      }
      sftpStream.data(reqid, buffer.subarray(0, bytesRead));
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('WRITE', async (reqid, handleBuf, offset, data) => {
    const ref = getHandle(handleBuf);
    if (!ref || !ref.entry || ref.entry.type !== 'file') {
      return sftpStream.status(reqid, STATUS_CODE.FAILURE, 'Invalid file handle');
    }
    try {
      let writtenTotal = 0;
      while (writtenTotal < data.length) {
        const { bytesWritten } = await ref.entry.fh.write(
          data,
          writtenTotal,
          data.length - writtenTotal,
          offset + writtenTotal
        );
        if (bytesWritten === 0) {
          throw new Error('Zero bytes written');
        }
        writtenTotal += bytesWritten;
      }
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('CLOSE', async (reqid, handleBuf) => {
    const ref = getHandle(handleBuf);
    if (!ref || !ref.entry) {
      return sftpStream.status(reqid, STATUS_CODE.FAILURE, 'Invalid handle');
    }
    handles.delete(ref.id);
    try {
      if (ref.entry.type === 'file' && ref.entry.fh) {
        await ref.entry.fh.close();
      }
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('OPENDIR', async (reqid, dirPath) => {
    const hostPath = sftpToHostPath(dirPath, config.workspace);
    try {
      const names = await fs.readdir(hostPath);
      const handleBuf = allocateHandle({
        type: 'dir',
        hostPath,
        names,
        cursor: 0,
      });
      sftpStream.handle(reqid, handleBuf);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('READDIR', async (reqid, handleBuf) => {
    const ref = getHandle(handleBuf);
    if (!ref || !ref.entry || ref.entry.type !== 'dir') {
      return sftpStream.status(reqid, STATUS_CODE.FAILURE, 'Invalid directory handle');
    }

    const dirEntry = ref.entry;
    if (dirEntry.cursor >= dirEntry.names.length) {
      return sftpStream.status(reqid, STATUS_CODE.EOF);
    }

    const batchNames = dirEntry.names.slice(
      dirEntry.cursor,
      dirEntry.cursor + READDIR_BATCH_SIZE
    );
    dirEntry.cursor += batchNames.length;

    const results = [];
    for (const name of batchNames) {
      const fullPath = path.join(dirEntry.hostPath, name);
      try {
        const stats = await fs.lstat(fullPath);
        results.push({
          filename: name,
          longname: formatLongname(name, stats),
          attrs: statsToAttrs(stats),
        });
      } catch {
        // Fallback entry if lstat fails on a transient or protected file.
        results.push({
          filename: name,
          longname: `---------- 1 owner group 0 Jan  1 00:00 ${name}`,
          attrs: {},
        });
      }
    }

    sftpStream.name(reqid, results);
  });

  sftpStream.on('MKDIR', async (reqid, dirPath, attrs) => {
    const hostPath = sftpToHostPath(dirPath, config.workspace);
    const mode = typeof attrs?.mode === 'number' ? attrs.mode : 0o777;
    try {
      await fs.mkdir(hostPath, { mode });
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('RMDIR', async (reqid, dirPath) => {
    const hostPath = sftpToHostPath(dirPath, config.workspace);
    try {
      await fs.rmdir(hostPath);
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('REMOVE', async (reqid, filePath) => {
    const hostPath = sftpToHostPath(filePath, config.workspace);
    try {
      await fs.unlink(hostPath);
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('RENAME', async (reqid, oldPath, newPath) => {
    const oldHostPath = sftpToHostPath(oldPath, config.workspace);
    const newHostPath = sftpToHostPath(newPath, config.workspace);
    try {
      await fs.rename(oldHostPath, newHostPath);
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('SETSTAT', async (reqid, reqPath, attrs) => {
    const hostPath = sftpToHostPath(reqPath, config.workspace);
    try {
      await applyAttrsPath(hostPath, attrs);
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('FSETSTAT', async (reqid, handleBuf, attrs) => {
    const ref = getHandle(handleBuf);
    if (!ref || !ref.entry || ref.entry.type !== 'file') {
      return sftpStream.status(reqid, STATUS_CODE.FAILURE, 'Invalid file handle');
    }
    try {
      if (typeof attrs?.mode === 'number' && process.platform !== 'win32') {
        await ref.entry.fh.chmod(attrs.mode);
      }
      if (typeof attrs?.atime === 'number' || typeof attrs?.mtime === 'number') {
        const now = Math.floor(Date.now() / 1000);
        const atime = attrs.atime ?? now;
        const mtime = attrs.mtime ?? now;
        await ref.entry.fh.utimes(atime, mtime);
      }
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('READLINK', async (reqid, linkPath) => {
    const hostPath = sftpToHostPath(linkPath, config.workspace);
    try {
      const target = await fs.readlink(hostPath);
      const sftpTarget = hostToSftpPath(target);
      sftpStream.name(reqid, [
        {
          filename: sftpTarget,
          longname: sftpTarget,
          attrs: {},
        },
      ]);
    } catch (err) {
      sendError(reqid, err);
    }
  });

  sftpStream.on('SYMLINK', async (reqid, linkPath, targetPath) => {
    const hostLinkPath = sftpToHostPath(linkPath, config.workspace);
    const hostTargetPath = sftpToHostPath(targetPath, config.workspace);
    try {
      await fs.symlink(hostTargetPath, hostLinkPath);
      sftpStream.status(reqid, STATUS_CODE.OK);
    } catch (err) {
      sendError(reqid, err);
    }
  });
}

async function applyAttrsPath(hostPath, attrs) {
  if (typeof attrs?.mode === 'number' && process.platform !== 'win32') {
    await fs.chmod(hostPath, attrs.mode);
  }
  if (typeof attrs?.atime === 'number' || typeof attrs?.mtime === 'number') {
    const now = Math.floor(Date.now() / 1000);
    const atime = attrs.atime ?? now;
    const mtime = attrs.mtime ?? now;
    await fs.utimes(hostPath, atime, mtime);
  }
}
