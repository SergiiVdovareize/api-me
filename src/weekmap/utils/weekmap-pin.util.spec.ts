import { generateBoardKey, hashPin, verifyPin } from './weekmap-pin.util';

describe('weekmap-pin.util', () => {
  describe('generateBoardKey', () => {
    it('generates 12-character lowercase alphanumeric keys', () => {
      for (let i = 0; i < 20; i++) {
        const key = generateBoardKey();
        expect(key).toMatch(/^[a-z0-9]{12}$/);
      }
    });

    it('generates distinct keys across calls', () => {
      const keys = new Set(Array.from({ length: 50 }, () => generateBoardKey()));
      expect(keys.size).toBe(50);
    });
  });

  describe('hashPin and verifyPin', () => {
    it('hashes PIN with scrypt format and random salt', () => {
      const hash1 = hashPin('1234');
      const hash2 = hashPin('1234');

      expect(hash1).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
      expect(hash2).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
      expect(hash1).not.toBe(hash2);
    });

    it('verifies a matching PIN and rejects a wrong PIN', () => {
      const stored = hashPin('s3cr3t!');

      expect(verifyPin('s3cr3t!', stored)).toBe(true);
      expect(verifyPin('wrong!', stored)).toBe(false);
    });

    it('rejects plaintext stored values (no plaintext fallback)', () => {
      expect(verifyPin('1234', '1234')).toBe(false);
      expect(verifyPin('1234', 'plain$1234')).toBe(false);
    });

    it('rejects malformed stored hash formats', () => {
      expect(verifyPin('1234', '')).toBe(false);
      expect(verifyPin('1234', 'scrypt$32768$8$1$' + 'a'.repeat(32) + '$' + 'b'.repeat(64))).toBe(
        false
      );
      expect(verifyPin('1234', 'scrypt$16384$8$1$short$' + 'b'.repeat(64))).toBe(false);
      expect(verifyPin('1234', 'scrypt$16384$8$1$' + 'a'.repeat(32) + '$' + 'Z'.repeat(64))).toBe(
        false
      );
    });

    it('rejects empty, overly long (>32 chars), or non-string inputs', () => {
      const stored = hashPin('1234');

      expect(verifyPin('', stored)).toBe(false);
      expect(verifyPin('a'.repeat(33), stored)).toBe(false);
      expect(verifyPin(null as unknown as string, stored)).toBe(false);
      expect(verifyPin('1234', undefined as unknown as string)).toBe(false);
    });

    it('accepts maximum allowed PIN length (32 chars)', () => {
      const maxPin = 'x'.repeat(32);
      const stored = hashPin(maxPin);

      expect(verifyPin(maxPin, stored)).toBe(true);
      expect(verifyPin('x'.repeat(31), stored)).toBe(false);
    });
  });
});
