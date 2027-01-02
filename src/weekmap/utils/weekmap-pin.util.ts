import { randomBytes, scryptSync, timingSafeEqual } from 'crypto';

const BOARD_KEY_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const BOARD_KEY_LENGTH = 12;
const BOARD_KEY_MAX_UNBIASED_BYTE = 252; // 36 * 7

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 32;
const SCRYPT_SALT_BYTES = 16;
const MAX_PIN_LENGTH = 32;

const STORED_HASH_REGEX = /^scrypt\$16384\$8\$1\$([0-9a-f]{32})\$([0-9a-f]{64})$/;

export function generateBoardKey(): string {
  let key = '';
  while (key.length < BOARD_KEY_LENGTH) {
    const bytes = randomBytes(BOARD_KEY_LENGTH * 2);
    for (let i = 0; i < bytes.length && key.length < BOARD_KEY_LENGTH; i++) {
      const byte = bytes[i];
      if (byte < BOARD_KEY_MAX_UNBIASED_BYTE) {
        key += BOARD_KEY_ALPHABET[byte % BOARD_KEY_ALPHABET.length];
      }
    }
  }
  return key;
}

export function hashPin(pin: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(pin, salt, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPin(pin: string, storedHash: string): boolean {
  if (typeof pin !== 'string' || typeof storedHash !== 'string') {
    return false;
  }

  if (pin.length === 0 || pin.length > MAX_PIN_LENGTH) {
    return false;
  }

  const match = STORED_HASH_REGEX.exec(storedHash);
  if (!match) {
    return false;
  }

  const [, saltHex, hashHex] = match;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const derived = scryptSync(pin, salt, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });

  if (expected.length !== derived.length) {
    return false;
  }

  return timingSafeEqual(expected, derived);
}
