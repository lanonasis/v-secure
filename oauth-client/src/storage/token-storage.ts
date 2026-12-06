import { TokenResponse } from '../types';
import { readEncryptedFiles, writeEncryptedFiles, type EncryptedFilePair } from './file-key';

const TOKEN_FILE_SALT = 'lanonasis-mcp-oauth-2024';

// Lazy-loaded Node.js modules (only imported when running in Node.js)
let _fs: typeof import('fs') | null = null;
let _path: typeof import('path') | null = null;
let _os: typeof import('os') | null = null;
let _crypto: typeof import('crypto') | null = null;

async function getNodeModules() {
  if (_fs && _path && _os && _crypto) {
    return { fs: _fs, path: _path, os: _os, crypto: _crypto };
  }
  // Dynamic imports - only executed in Node.js environment
  const [fs, path, os, crypto] = await Promise.all([
    import('fs'),
    import('path'),
    import('os'),
    import('crypto')
  ]);
  _fs = fs;
  _path = path;
  _os = os;
  _crypto = crypto;
  return { fs, path, os, crypto };
}

export interface TokenStorageAdapter {
  store(tokens: TokenResponse): Promise<void>;
  retrieve(): Promise<TokenResponse | null>;
  clear(): Promise<void>;
  isTokenExpired(tokens: TokenResponse & { issued_at?: number }): boolean;
}

/** `keytar` ships no type declarations; this covers the 3 methods this module uses. */
interface MinimalKeytar {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
}

/** Runtime bridge injected by the Electron host app. */
interface ElectronWindow {
  electronAPI?: {
    secureStore: {
      set(key: string, value: unknown): Promise<void>;
      get(key: string): Promise<unknown>;
      delete(key: string): Promise<void>;
    };
  };
}

/** Runtime bridge injected by the mobile WebView host app. */
interface MobileWindow {
  SecureStorage?: {
    set(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | null>;
    remove(key: string): Promise<void>;
  };
}

export class TokenStorage implements TokenStorageAdapter {
  private readonly storageKey = 'lanonasis_mcp_tokens';
  private readonly webEncryptionKeyStorage = 'lanonasis_web_token_enc_key';
  private keytar: MinimalKeytar | null = null;
  private keytarLoadAttempted = false;

  private async getKeytar(): Promise<MinimalKeytar | null> {
    if (!this.isNode()) {
      return null;
    }

    if (this.keytarLoadAttempted) {
      return this.keytar;
    }

    this.keytarLoadAttempted = true;

    try {
      const keytarModule = await import('keytar');
      this.keytar = ((keytarModule as { default?: unknown }).default ?? keytarModule) as MinimalKeytar;
    } catch {
      this.keytar = null;
      console.warn('Keytar not available - falling back to file storage');
    }

    return this.keytar;
  }

  async store(tokens: TokenResponse): Promise<void> {
    // Persist an issued_at timestamp alongside tokens for reliable expiry checks
    const tokensWithTimestamp = {
      ...tokens,
      issued_at: Date.now()
    } as TokenResponse & { issued_at: number };

    const tokenString = JSON.stringify(tokensWithTimestamp);

    if (this.isNode()) {
      // Terminal: Use system keychain if available
      const keytar = await this.getKeytar();
      if (keytar) {
        try {
          await keytar.setPassword('lanonasis-mcp', 'tokens', tokenString);
          return;
        } catch {
          // A keytar module can load even when the host keyring is unavailable
          // (for example, in headless Linux CI). Preserve the documented file
          // fallback rather than failing token storage outright.
        }
      } else {
        console.warn('Keytar not available - falling back to file storage');
      }
      // Fallback to encrypted file when keytar is absent or its backend fails.
      await this.storeToFile(tokenString);
    } else if (this.isElectron()) {
      // Desktop: Use Electron secure storage
      await (window as unknown as ElectronWindow).electronAPI!.secureStore.set(this.storageKey, tokensWithTimestamp);
    } else if (this.isMobile()) {
      // Mobile: Use secure storage plugin
      await (window as unknown as MobileWindow).SecureStorage!.set(this.storageKey, tokenString);
    } else {
      // Web: Use encrypted localStorage
      const encrypted = await this.encrypt(tokenString);
      localStorage.setItem(this.storageKey, encrypted);
    }
  }

  async retrieve(): Promise<TokenResponse | null> {
    let tokenString: string | null = null;

    try {
      if (this.isNode()) {
        // Terminal: Try keychain first
        const keytar = await this.getKeytar();
        if (keytar) {
          try {
            tokenString = await keytar.getPassword('lanonasis-mcp', 'tokens');
          } catch {
            // Continue to the encrypted-file fallback when the keyring daemon
            // is unavailable rather than treating the storage as empty.
            tokenString = null;
          }
        }
        
        // Fallback to file if not in keychain
        if (!tokenString) {
          tokenString = await this.retrieveFromFile();
        }
      } else if (this.isElectron()) {
        // Desktop: Use Electron secure storage
        const tokens = await (window as unknown as ElectronWindow).electronAPI!.secureStore.get(this.storageKey);
        return (tokens as TokenResponse | null) || null;
      } else if (this.isMobile()) {
        // Mobile: Use secure storage plugin
        tokenString = await (window as unknown as MobileWindow).SecureStorage!.get(this.storageKey);
      } else {
        // Web: Use encrypted localStorage
        const encrypted = localStorage.getItem(this.storageKey);
        if (encrypted) {
          tokenString = await this.decrypt(encrypted);
        }
      }

      return tokenString ? JSON.parse(tokenString) : null;
    } catch (error) {
      console.error('Error retrieving tokens:', error);
      return null;
    }
  }

  async clear(): Promise<void> {
    if (this.isNode()) {
      const keytar = await this.getKeytar();
      if (keytar) {
        try {
          await keytar.deletePassword('lanonasis-mcp', 'tokens');
        } catch {
          // The encrypted-file fallback must still be removable when a loaded
          // keytar module cannot reach the host keyring service.
        }
      }
      await this.deleteFile();
    } else if (this.isElectron()) {
      await (window as unknown as ElectronWindow).electronAPI!.secureStore.delete(this.storageKey);
    } else if (this.isMobile()) {
      await (window as unknown as MobileWindow).SecureStorage!.remove(this.storageKey);
    } else {
      localStorage.removeItem(this.storageKey);
    }
  }

  isTokenExpired(tokens: TokenResponse & { issued_at?: number }): boolean {
    // API keys never expire (expires_in === 0 or token_type === 'api-key')
    if (tokens.token_type === 'api-key' || tokens.expires_in === 0) {
      return false;
    }

    // OAuth tokens without expiry info are considered valid
    if (!tokens.expires_in) return false;

    if (!tokens.issued_at) {
      console.warn('Token missing issued_at timestamp, treating as expired');
      return true;
    }

    const expiresAt = tokens.issued_at + (tokens.expires_in * 1000);
    const now = Date.now();

    // Consider expired if less than 5 minutes remaining
    return (expiresAt - now) < 300000;
  }


  private async fileNames(): Promise<EncryptedFilePair> {
    const { path, os } = await getNodeModules();
    const dir = path.join(os.homedir(), '.lanonasis');
    return { stableFile: path.join(dir, 'mcp-tokens.v2.enc'), legacyFile: path.join(dir, 'mcp-tokens.enc') };
  }

  private async storeToFile(tokenString: string): Promise<void> {
    if (!this.isNode()) return;
    await writeEncryptedFiles(await getNodeModules(), await this.fileNames(), TOKEN_FILE_SALT, tokenString);
  }

  private async retrieveFromFile(): Promise<string | null> {
    if (!this.isNode()) return null;
    return readEncryptedFiles(await getNodeModules(), await this.fileNames(), TOKEN_FILE_SALT);
  }

  private async deleteFile(): Promise<void> {
    if (!this.isNode()) return;

    const { fs } = await getNodeModules();
    const { stableFile, legacyFile } = await this.fileNames();
    for (const file of [stableFile, legacyFile]) {
      try {
        await fs.promises.unlink(file);
      } catch {
        // Ignore if file doesn't exist
      }
    }
  }


  private async encrypt(text: string): Promise<string> {
    if (typeof window === 'undefined' || !window.crypto?.subtle) {
      const encoder = new TextEncoder();
      const data = encoder.encode(text);
      return this.base64Encode(data);
    }

    const encoder = new TextEncoder();
    const data = encoder.encode(text);
    const passphrase = await this.getWebEncryptionKey();

    const keyMaterial = await window.crypto.subtle.importKey(
      'raw',
      encoder.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveBits', 'deriveKey']
    );

    const key = await window.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: encoder.encode('lanonasis-token-salt'),
        iterations: 100000,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );

    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      data
    );

    const combined = new Uint8Array(iv.length + encrypted.byteLength);
    combined.set(iv, 0);
    combined.set(new Uint8Array(encrypted), iv.length);

    return this.base64Encode(combined);
  }

  private async decrypt(encrypted: string): Promise<string> {
    if (typeof window === 'undefined' || !window.crypto?.subtle) {
      const bytes = this.base64Decode(encrypted);
      const decoder = new TextDecoder();
      return decoder.decode(bytes);
    }

    const bytes = this.base64Decode(encrypted);

    const iv = bytes.slice(0, 12);
    const data = bytes.slice(12);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const passphrase = await this.getWebEncryptionKey();

    const keyMaterial = await window.crypto.subtle.importKey(
      'raw',
      encoder.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveBits', 'deriveKey']
    );

    const key = await window.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: encoder.encode('lanonasis-token-salt'),
        iterations: 100000,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );

    const decrypted = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      data
    );

    return decoder.decode(decrypted);
  }

  private isNode(): boolean {
    return !!(typeof process !== 'undefined' && 
           process.versions && 
           process.versions.node &&
           !this.isElectron());
  }

  private isElectron(): boolean {
    return typeof window !== 'undefined' &&
           (window as unknown as ElectronWindow).electronAPI !== undefined;
  }

  private isMobile(): boolean {
    return typeof window !== 'undefined' &&
           (window as unknown as MobileWindow).SecureStorage !== undefined;
  }

  private base64Encode(bytes: Uint8Array): string {
    if (typeof btoa !== 'undefined') {
      let binary = '';
      bytes.forEach((b) => { binary += String.fromCharCode(b); });
      return btoa(binary);
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(bytes).toString('base64');
    }
    throw new Error('No base64 encoder available');
  }

  private base64Decode(value: string): Uint8Array {
    if (typeof atob !== 'undefined') {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(value, 'base64'));
    }
    throw new Error('No base64 decoder available');
  }

  private async getWebEncryptionKey(): Promise<string> {
    const existing = typeof localStorage !== 'undefined'
      ? localStorage.getItem(this.webEncryptionKeyStorage)
      : null;

    if (existing) {
      return existing;
    }

    let raw: string;
    if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
      const buf = new Uint8Array(32);
      window.crypto.getRandomValues(buf);
      raw = Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
    } else {
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent : 'node';
      raw = `${ua}-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    }

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(this.webEncryptionKeyStorage, raw);
    }

    return raw;
  }
}
