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
  const secret = mods.crypto.randomBytes(SECRET_BYTES);
  try {
    // 'wx' fails if another process created it first; use theirs then.
    await mods.fs.promises.writeFile(mods.path.join(dir, SECRET_FILE), secret.toString('hex'), { mode: 0o600, flag: 'wx' });
    return secret;
  } catch {
    const existing = await readSecret(mods);
    if (existing) return existing;
    throw new Error('Unable to create file storage secret');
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

/**
 * Keys to try on read, stable key first (when the secret exists), then the
 * legacy hostname-derived keys for the current name and its usual variants.
 * LANONASIS_PREVIOUS_HOSTNAME (comma-separated) adds names to try by hand.
 */
export async function readableFileKeys(mods: NodeModules, salt: string): Promise<{ stable: Buffer | null; legacy: Buffer[] }> {
  const secret = await readSecret(mods);
  const stable = secret ? deriveStableKey(mods, secret, salt) : null;

  const current = mods.os.hostname();
  const short = current.split('.')[0];
  const extra = (process.env.LANONASIS_PREVIOUS_HOSTNAME || '').split(',').map((h) => h.trim()).filter(Boolean);
  const hostnames = [...new Set([current, ...HOST_SUFFIXES.map((s) => short + s), ...extra])];
  const username = mods.os.userInfo().username;
  const legacy = hostnames.map((h) => mods.crypto.pbkdf2Sync(h + username, salt, 100000, 32, 'sha256'));

  return { stable, legacy };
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

/** Writes both copies: the stable one, and the hostname-keyed one older clients read. */
export async function writeEncryptedFiles(mods: NodeModules, files: EncryptedFilePair, salt: string, plaintext: string): Promise<void> {
  const stable = await stableFileKey(mods, salt);
  await writeFile(mods, files.stableFile, encryptForFile(mods, stable, plaintext));
  const { legacy } = await readableFileKeys(mods, salt);
  await writeFile(mods, files.legacyFile, encryptForFile(mods, legacy[0], plaintext));
}

/**
 * Reads the stable copy, then falls back to the hostname-keyed copy under the
 * current and earlier hostnames. A legacy hit is copied to the stable file and
 * the legacy file is left as it is, so older clients keep reading it.
 */
export async function readEncryptedFiles(mods: NodeModules, files: EncryptedFilePair, salt: string): Promise<string | null> {
  const { stable, legacy } = await readableFileKeys(mods, salt);

  const stableData = stable ? await readFile(mods, files.stableFile) : null;
  if (stable && stableData !== null) {
    const plaintext = decryptFromFile(mods, stable, stableData);
    if (plaintext !== null) return plaintext;
  }

  const legacyData = await readFile(mods, files.legacyFile);
  if (legacyData === null) return null;
  for (const key of legacy) {
    const plaintext = decryptFromFile(mods, key, legacyData);
    if (plaintext !== null) {
      const stableKey = await stableFileKey(mods, salt);
      await writeFile(mods, files.stableFile, encryptForFile(mods, stableKey, plaintext)).catch(() => {});
      return plaintext;
    }
  }

  console.warn(`Stored credentials in ${files.legacyFile} could not be decrypted (the machine name may have changed). Log in again to restore them.`);
  return null;
}
