/**
 * Encryption keys for the Node.js file fallback (used when keytar is missing).
 *
 * Files used to be encrypted with a key derived from os.hostname(). macOS
 * renames the host when the network changes (Mac.lan -> Mac.home), which made
 * a stored API key undecryptable and logged the user out. The key now comes
 * from a random per-user secret kept beside the encrypted files, so it no
 * longer depends on the machine's name. The old key could be rebuilt from the
 * hostname, the username and a salt shipped in this package, so a 0600 secret
 * file is no weaker.
 *
 * The stable copy lives in its own *.v2.enc file. The hostname-keyed file is
 * still written, because older clients (oauth-client <= 2.0.5, bundled in
 * earlier CLI, repl and extension builds) only read that one, and it is still
 * read here to migrate credentials saved before this change.
 */

type NodeModules = {
  fs: typeof import('fs');
  path: typeof import('path');
  os: typeof import('os');
  crypto: typeof import('crypto');
};

const SECRET_FILE = 'storage.key';
const SECRET_BYTES = 32;
const HKDF_INFO = 'lanonasis-file-storage-v2';
// Suffixes a home router or mDNS appends to the same machine's name.
const HOST_SUFFIXES = ['', '.local', '.lan', '.home', '.localdomain'];

function storageDir(mods: NodeModules): string {
  return mods.path.join(mods.os.homedir(), '.lanonasis');
}

async function readSecret(mods: NodeModules): Promise<Buffer | null> {
  try {
    const hex = (await mods.fs.promises.readFile(mods.path.join(storageDir(mods), SECRET_FILE), 'utf8')).trim();
    const secret = Buffer.from(hex, 'hex');
    return secret.length === SECRET_BYTES ? secret : null;
  } catch {
    return null;
  }
}

async function createSecret(mods: NodeModules): Promise<Buffer> {
  const dir = storageDir(mods);
  await mods.fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = mods.path.join(dir, SECRET_FILE);
  const secret = mods.crypto.randomBytes(SECRET_BYTES);
  // Write the whole secret to a private temp file, then publish it with an
  // exclusive hard link. A reader never sees a half-written secret, and if
  // another process published first we use theirs.
  const tmp = `${target}.${process.pid}.${mods.crypto.randomBytes(6).toString('hex')}.tmp`;
  await mods.fs.promises.writeFile(tmp, secret.toString('hex'), { mode: 0o600, flag: 'wx' });
  try {
    try {
      await mods.fs.promises.link(tmp, target);
      return secret;
    } catch {
      const existing = await readSecret(mods);
      if (existing) return existing;
      // A secret file exists but is unusable (written by an older version
      // that crashed mid-write). It can never decrypt anything, so replace it.
      await mods.fs.promises.rename(tmp, target);
      return secret;
    }
  } finally {
    await mods.fs.promises.unlink(tmp).catch(() => {});
  }
}

function deriveStableKey(mods: NodeModules, secret: Buffer, salt: string): Buffer {
  return Buffer.from(mods.crypto.hkdfSync('sha256', secret, salt, HKDF_INFO, 32));
}

/** Key used for every write. Creates the per-user secret on first use. */
export async function stableFileKey(mods: NodeModules, salt: string): Promise<Buffer> {
  const secret = (await readSecret(mods)) ?? (await createSecret(mods));
  return deriveStableKey(mods, secret, salt);
}

const LEGACY_ITERATIONS = 100000;

function legacyKey(mods: NodeModules, hostname: string, salt: string): Buffer {
  return mods.crypto.pbkdf2Sync(hostname + mods.os.userInfo().username, salt, LEGACY_ITERATIONS, 32, 'sha256');
}

/** Stable key for reads, or null when the per-user secret does not exist yet. */
async function readableStableKey(mods: NodeModules, salt: string): Promise<Buffer | null> {
  const secret = await readSecret(mods);
  return secret ? deriveStableKey(mods, secret, salt) : null;
}

/**
 * Legacy hostname-derived keys for the current name and its usual variants.
 * LANONASIS_PREVIOUS_HOSTNAME (comma-separated) adds names to try by hand.
 * Each key costs a 100k-round PBKDF2, so derive them lazily, only when a
 * legacy file actually has to be read.
 */
function* legacyKeys(mods: NodeModules, salt: string): Generator<Buffer> {
  const current = mods.os.hostname();
  const short = current.split('.')[0];
  const extra = (process.env.LANONASIS_PREVIOUS_HOSTNAME || '').split(',').map((h) => h.trim()).filter(Boolean);
  for (const hostname of new Set([current, ...HOST_SUFFIXES.map((s) => short + s), ...extra])) {
    yield legacyKey(mods, hostname, salt);
  }
}

/** Encrypts as iv:authTag:ciphertext (hex, AES-256-GCM). */
export function encryptForFile(mods: NodeModules, key: Buffer, plaintext: string): string {
  const iv = mods.crypto.randomBytes(16);
  const cipher = mods.crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = cipher.update(plaintext, 'utf8', 'hex') + cipher.final('hex');
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted].join(':');
}

/** Decrypts iv:authTag:ciphertext (GCM) or legacy iv:ciphertext (CBC); null if this key does not fit. */
export function decryptFromFile(mods: NodeModules, key: Buffer, data: string): string | null {
  const parts = data.trim().split(':');
  try {
    if (parts.length === 3) {
      const [ivHex, authTagHex, encrypted] = parts;
      const decipher = mods.crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
      decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
      return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8');
    }
    if (parts.length === 2) {
      const [ivHex, encrypted] = parts;
      const decipher = mods.crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivHex, 'hex'));
      return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8');
    }
  } catch {
    return null;
  }
  return null;
}

export type EncryptedFilePair = {
  /** Encrypted with the stable key; read first. */
  stableFile: string;
  /** Encrypted with the current hostname's key, for oauth-client <= 2.0.5 readers. */
  legacyFile: string;
};

async function writeFile(mods: NodeModules, file: string, data: string): Promise<void> {
  await mods.fs.promises.mkdir(mods.path.dirname(file), { recursive: true, mode: 0o700 });
  await mods.fs.promises.writeFile(file, data, { mode: 0o600 });
}

async function readFile(mods: NodeModules, file: string): Promise<string | null> {
  try {
    return await mods.fs.promises.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/** Both callers store JSON. CBC padding can succeed under a wrong key, so check the plaintext. */
function isUsable(plaintext: string | null): plaintext is string {
  if (plaintext === null) return false;
  try {
    JSON.parse(plaintext);
    return true;
  } catch {
    return false;
  }
}

async function mtimeMs(mods: NodeModules, file: string): Promise<number | null> {
  try {
    return (await mods.fs.promises.stat(file)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Writes both copies. The hostname-keyed copy goes first and the stable copy
 * last, so after our own write the stable file is never older than the legacy
 * one. A newer legacy file therefore means an older client has written since.
 */
export async function writeEncryptedFiles(mods: NodeModules, files: EncryptedFilePair, salt: string, plaintext: string): Promise<void> {
  const stable = await stableFileKey(mods, salt);
  await writeFile(mods, files.legacyFile, encryptForFile(mods, legacyKey(mods, mods.os.hostname(), salt), plaintext));
  await writeFile(mods, files.stableFile, encryptForFile(mods, stable, plaintext));
}

/** Decrypts the legacy file under each candidate hostname key; the first plaintext that parses wins. */
function decryptLegacy(mods: NodeModules, legacyData: string, salt: string): string | null {
  for (const key of legacyKeys(mods, salt)) {
    const plaintext = decryptFromFile(mods, key, legacyData);
    if (isUsable(plaintext)) return plaintext;
  }
  return null;
}

/**
 * Copies a legacy hit onto the stable file. Best-effort: the plaintext is
 * already in hand, so a read-only directory must not turn it into a miss.
 * The stable file is created exclusively, so this never overwrites a newer
 * write, and it is backed out if the legacy file was cleared meanwhile.
 */
async function migrateToStable(mods: NodeModules, files: EncryptedFilePair, salt: string, plaintext: string, replace: boolean): Promise<void> {
  try {
    const stableKey = await stableFileKey(mods, salt);
    const data = encryptForFile(mods, stableKey, plaintext);
    if (replace) {
      await writeFile(mods, files.stableFile, data);
    } else {
      await mods.fs.promises.mkdir(mods.path.dirname(files.stableFile), { recursive: true, mode: 0o700 });
      await mods.fs.promises.writeFile(files.stableFile, data, { mode: 0o600, flag: 'wx' });
    }
    if ((await readFile(mods, files.legacyFile)) === null) {
      await mods.fs.promises.unlink(files.stableFile).catch(() => {});
    }
  } catch {
    // Leave the legacy file as the source of truth; the next read retries.
  }
}

/**
 * Reads the stable copy, then falls back to the hostname-keyed copy under the
 * current and earlier hostnames. A legacy hit is copied to the stable file and
 * the legacy file is left as it is, so older clients keep reading it. If an
 * older client rewrote the legacy file after the stable copy, that newer
 * credential wins.
 */
export async function readEncryptedFiles(mods: NodeModules, files: EncryptedFilePair, salt: string): Promise<string | null> {
  const stable = await readableStableKey(mods, salt);
  const stableData = stable ? await readFile(mods, files.stableFile) : null;
  const stablePlaintext = stable && stableData !== null ? decryptFromFile(mods, stable, stableData) : null;

  if (isUsable(stablePlaintext)) {
    // No PBKDF2 work unless the legacy file changed after our last write.
    const [legacyTime, stableTime] = await Promise.all([mtimeMs(mods, files.legacyFile), mtimeMs(mods, files.stableFile)]);
    if (legacyTime === null || stableTime === null || legacyTime <= stableTime) return stablePlaintext;
    const legacyData = await readFile(mods, files.legacyFile);
    const newer = legacyData === null ? null : decryptLegacy(mods, legacyData, salt);
    if (newer === null || newer === stablePlaintext) return stablePlaintext;
    await migrateToStable(mods, files, salt, newer, true);
    return newer;
  }

  const legacyData = await readFile(mods, files.legacyFile);
  if (legacyData === null) return null;
  const plaintext = decryptLegacy(mods, legacyData, salt);
  if (plaintext !== null) {
    await migrateToStable(mods, files, salt, plaintext, stableData !== null);
    return plaintext;
  }

  console.warn(`Stored credentials in ${files.legacyFile} could not be decrypted (the machine name may have changed). Log in again to restore them.`);
  return null;
}
