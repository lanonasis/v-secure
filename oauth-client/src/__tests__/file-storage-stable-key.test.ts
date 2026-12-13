import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as realFs from 'fs';
import * as realPath from 'path';
import * as realCrypto from 'crypto';
import { tmpdir, userInfo } from 'os';

// The file fallback used to derive its AES key from os.hostname(). macOS
// renames the host when the network changes (Mac.lan -> Mac.home), so a stored
// API key became undecryptable and the CLI reported the user as logged out.
const state = vi.hoisted(() => ({ hostname: 'Mac.lan', home: '', pbkdf2Calls: 0 }));

vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const patched = { ...real, hostname: () => state.hostname, homedir: () => state.home };
  return { ...patched, default: patched };
});

vi.mock('crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('crypto')>();
  const pbkdf2Sync = (...args: Parameters<typeof real.pbkdf2Sync>) => {
    state.pbkdf2Calls++;
    return real.pbkdf2Sync(...args);
  };
  return { ...real, pbkdf2Sync, default: { ...real, pbkdf2Sync } };
});

vi.mock('keytar', () => {
  throw new Error('keytar unavailable in this test');
});

const { ApiKeyStorage } = await import('../storage/api-key-storage');
const { TokenStorage } = await import('../storage/token-storage');

function readLegacyFile(file: string, hostname: string, salt: string): string {
  const key = realCrypto.pbkdf2Sync(hostname + userInfo().username, salt, 100000, 32, 'sha256');
  const [ivHex, authTagHex, encrypted] = realFs.readFileSync(file, 'utf8').split(':');
  const decipher = realCrypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8');
}

function writeLegacyFile(file: string, plaintext: string, hostname: string, salt: string): void {
  const key = realCrypto.pbkdf2Sync(hostname + userInfo().username, salt, 100000, 32, 'sha256');
  const iv = realCrypto.randomBytes(16);
  const cipher = realCrypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = cipher.update(plaintext, 'utf8', 'hex') + cipher.final('hex');
  realFs.mkdirSync(realPath.dirname(file), { recursive: true });
  realFs.writeFileSync(file, `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`);
}

describe('file storage survives a hostname change', () => {
  beforeEach(() => {
    state.hostname = 'Mac.lan';
    state.home = realFs.mkdtempSync(realPath.join(tmpdir(), 'oc-stable-key-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    realFs.rmSync(state.home, { recursive: true, force: true });
  });

  it('keeps a stored API key readable after the hostname changes', async () => {
    await new ApiKeyStorage().store({ apiKey: 'lano_survives_rename' });
    state.hostname = 'Mac.home';
    expect(await new ApiKeyStorage().getApiKey()).toBe('lano_survives_rename');
  });

  it('keeps stored OAuth tokens readable after the hostname changes', async () => {
    await new TokenStorage().store({ access_token: 'tok_survives', token_type: 'Bearer', expires_in: 3600 });
    state.hostname = 'Mac.home';
    expect((await new TokenStorage().retrieve())?.access_token).toBe('tok_survives');
  });

  it('moves a legacy hostname-keyed API key file onto the stable key on first read', async () => {
    const file = realPath.join(state.home, '.lanonasis', 'api-key.enc');
    writeLegacyFile(file, JSON.stringify({ apiKey: 'lano_legacy' }), 'Mac.lan', 'lanonasis-mcp-api-key-2024');

    expect(await new ApiKeyStorage().getApiKey()).toBe('lano_legacy');
    state.hostname = 'Elsewhere';
    expect(await new ApiKeyStorage().getApiKey()).toBe('lano_legacy');
  });

  it('recovers a legacy file written under the .local form of the same hostname', async () => {
    const file = realPath.join(state.home, '.lanonasis', 'api-key.enc');
    writeLegacyFile(file, JSON.stringify({ apiKey: 'lano_dot_local' }), 'Mac.local', 'lanonasis-mcp-api-key-2024');
    state.hostname = 'Mac.lan';
    expect(await new ApiKeyStorage().getApiKey()).toBe('lano_dot_local');
  });

  it('keeps the storage secret private to the user', async () => {
    await new ApiKeyStorage().store({ apiKey: 'lano_perm' });
    const secret = realPath.join(state.home, '.lanonasis', 'storage.key');
    expect(realFs.statSync(secret).mode & 0o777).toBe(0o600);
  });

  // Older CLI, repl and extension builds bundle oauth-client <= 2.0.5 and only
  // know the hostname-keyed file. They must keep reading what this version writes.
  it('keeps writing the hostname-keyed file that older clients read', async () => {
    await new ApiKeyStorage().store({ apiKey: 'lano_shared' });
    const legacy = realPath.join(state.home, '.lanonasis', 'api-key.enc');
    expect(JSON.parse(readLegacyFile(legacy, 'Mac.lan', 'lanonasis-mcp-api-key-2024')).apiKey).toBe('lano_shared');
  });

  it('leaves the hostname-keyed file alone when migrating it', async () => {
    const legacy = realPath.join(state.home, '.lanonasis', 'api-key.enc');
    writeLegacyFile(legacy, JSON.stringify({ apiKey: 'lano_keep' }), 'Mac.local', 'lanonasis-mcp-api-key-2024');
    state.hostname = 'Mac.lan';
    await new ApiKeyStorage().getApiKey();
    expect(JSON.parse(readLegacyFile(legacy, 'Mac.local', 'lanonasis-mcp-api-key-2024')).apiKey).toBe('lano_keep');
  });

  it('removes both copies on clear', async () => {
    const storage = new ApiKeyStorage();
    await storage.store({ apiKey: 'lano_gone' });
    await storage.clear();
    state.hostname = 'Mac.home';
    expect(await new ApiKeyStorage().getApiKey()).toBeNull();
    expect(realFs.readdirSync(realPath.join(state.home, '.lanonasis')).filter((f) => f.endsWith('.enc'))).toEqual([]);
  });

  describe('review hardening', () => {
    const dir = () => realPath.join(state.home, '.lanonasis');
    const secretFile = () => realPath.join(dir(), 'storage.key');

    it('replaces an unusable (truncated) storage secret instead of failing forever', async () => {
      realFs.mkdirSync(dir(), { recursive: true });
      realFs.writeFileSync(secretFile(), '');
      await new ApiKeyStorage().store({ apiKey: 'lano_recovered' });
      state.hostname = 'Mac.home';
      expect(await new ApiKeyStorage().getApiKey()).toBe('lano_recovered');
      expect(realFs.readdirSync(dir()).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('never leaves a temp file behind after creating the secret', async () => {
      await new ApiKeyStorage().store({ apiKey: 'lano_clean' });
      expect(realFs.readdirSync(dir()).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('prefers a credential an older client wrote to the hostname-keyed file afterwards', async () => {
      await new ApiKeyStorage().store({ apiKey: 'lano_new_client' });
      const legacy = realPath.join(dir(), 'api-key.enc');
      writeLegacyFile(legacy, JSON.stringify({ apiKey: 'lano_old_client' }), 'Mac.lan', 'lanonasis-mcp-api-key-2024');
      const later = new Date(Date.now() + 5000);
      realFs.utimesSync(legacy, later, later);
      expect(await new ApiKeyStorage().getApiKey()).toBe('lano_old_client');
      // and the newer credential is now what the stable copy holds
      state.hostname = 'Mac.home';
      expect(await new ApiKeyStorage().getApiKey()).toBe('lano_old_client');
    });

    it('does not derive legacy keys when the stable copy is current', async () => {
      await new ApiKeyStorage().store({ apiKey: 'lano_fast' });
      state.pbkdf2Calls = 0;
      expect(await new ApiKeyStorage().getApiKey()).toBe('lano_fast');
      expect(state.pbkdf2Calls).toBe(0);
    });

    it('still returns a legacy credential when the directory cannot be written', async () => {
      const legacy = realPath.join(dir(), 'api-key.enc');
      writeLegacyFile(legacy, JSON.stringify({ apiKey: 'lano_readonly' }), 'Mac.lan', 'lanonasis-mcp-api-key-2024');
      realFs.chmodSync(dir(), 0o500);
      try {
        expect(await new ApiKeyStorage().getApiKey()).toBe('lano_readonly');
      } finally {
        realFs.chmodSync(dir(), 0o700);
      }
    });

    it('rejects a wrong-hostname CBC decrypt that is not valid JSON and keeps looking', async () => {
      const legacy = realPath.join(dir(), 'api-key.enc');
      writeLegacyFile(legacy, JSON.stringify({ apiKey: 'lano_right_host' }), 'Mac.local', 'lanonasis-mcp-api-key-2024');
      state.hostname = 'Mac.lan';
      expect(await new ApiKeyStorage().getApiKey()).toBe('lano_right_host');
    });
  });
});
