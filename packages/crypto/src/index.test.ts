import { describe, expect, test } from 'bun:test';
import {
  generateKeyPair,
  UnwrapError,
  unwrapKey,
  webCryptoX25519,
  wrapKey,
  wrapKeyWith,
} from './index';

describe('§5.11 X25519 key wrap', () => {
  test('wrap → unwrap round-trips the key', async () => {
    const recipient = await generateKeyPair();
    const key = new Uint8Array(32).fill(42);
    const env = await wrapKey(key, recipient.publicKey);
    expect(env[0]).toBe(0x01);
    const back = await unwrapKey(env, recipient.privateKey);
    expect([...back]).toEqual([...key]);
  });

  test('wrapKeyWith refuses keys and nonces of the wrong length', async () => {
    const recipient = await generateKeyPair();
    const ephemeral = await generateKeyPair();
    const nonce = new Uint8Array(12);
    await expect(
      wrapKeyWith(
        new Uint8Array(16),
        recipient.publicKey,
        ephemeral.privateKey,
        nonce,
      ),
    ).rejects.toThrow('32-byte key');
    await expect(
      wrapKeyWith(
        new Uint8Array(32),
        recipient.publicKey.subarray(1),
        ephemeral.privateKey,
        nonce,
      ),
    ).rejects.toThrow('32-byte X25519 keys');
    await expect(
      wrapKeyWith(
        new Uint8Array(32),
        recipient.publicKey,
        ephemeral.privateKey,
        new Uint8Array(8),
      ),
    ).rejects.toThrow('nonce');
  });

  test('rejects an all-zero shared secret from an injected backend', async () => {
    const bytes = new Uint8Array(32);
    const backend = {
      ...webCryptoX25519,
      publicFromPrivate: async () => bytes,
      sharedSecret: async () => bytes,
    };
    await expect(
      wrapKeyWith(bytes, bytes, bytes, new Uint8Array(12), backend),
    ).rejects.toThrow('non-contributory X25519 shared secret');

    const envelope = new Uint8Array(1 + 32 + 12 + 48);
    envelope[0] = 1;
    await expect(unwrapKey(envelope, bytes, backend)).rejects.toMatchObject({
      name: 'UnwrapError',
      code: 'client.decrypt_failed',
      message: 'non-contributory X25519 shared secret',
    });
  });

  test('validates the recipient private key before reading the envelope', async () => {
    await expect(
      unwrapKey(new Uint8Array(), new Uint8Array(31)),
    ).rejects.toMatchObject({
      name: 'UnwrapError',
      code: 'client.decrypt_failed',
      message: 'unwrapKey requires a 32-byte X25519 private key',
    });
  });

  test('rejects an authenticated key of the wrong length', async () => {
    const shared = new Uint8Array(32).fill(1);
    const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, [
      'deriveKey',
    ]);
    const wrapKey = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(),
        info: new TextEncoder().encode('syncular/e2ee/x25519-wrap/v1'),
      },
      ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const nonce = new Uint8Array(12);
    const wrapped = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce },
        wrapKey,
        new Uint8Array(31),
      ),
    );
    const envelope = new Uint8Array(1 + 32 + 12 + wrapped.length);
    envelope[0] = 1;
    envelope.set(wrapped, 45);
    const backend = {
      ...webCryptoX25519,
      sharedSecret: async () => shared,
    };
    await expect(
      unwrapKey(envelope, new Uint8Array(32), backend),
    ).rejects.toMatchObject({
      name: 'UnwrapError',
      code: 'client.decrypt_failed',
      message: 'unwrapped key must be 32 bytes',
    });
  });

  test('a low-order ephemeral key cannot unwrap', async () => {
    const recipient = await generateKeyPair();
    const envelope = new Uint8Array(1 + 32 + 12 + 48);
    envelope[0] = 0x01;
    await expect(unwrapKey(envelope, recipient.privateKey)).rejects.toThrow(
      UnwrapError,
    );
  });

  test('the wrong recipient cannot unwrap', async () => {
    const a = await generateKeyPair();
    const b = await generateKeyPair();
    const env = await wrapKey(new Uint8Array(32).fill(1), a.publicKey);
    await expect(unwrapKey(env, b.privateKey)).rejects.toThrow(UnwrapError);
  });
});
