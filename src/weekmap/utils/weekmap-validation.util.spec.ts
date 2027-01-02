import { BadRequestException } from '@nestjs/common';
import { WeekmapScope, WeekmapStatus } from '@prisma/client';
import {
  getCurrentIsoWeekYear,
  getIsoWeeksInYear,
  validateBoardKey,
  validateCreateBoardBody,
  validateEntryId,
  validateUpdateBoardBody,
  validateUpsertEntryBody,
  validateVerifyPinInput,
  validateYearParam,
} from './weekmap-validation.util';

describe('weekmap-validation.util', () => {
  describe('getIsoWeeksInYear', () => {
    it('returns 52 weeks for 2025 and 53 weeks for 2026', () => {
      expect(getIsoWeeksInYear(2025)).toBe(52);
      expect(getIsoWeeksInYear(2026)).toBe(53);
      expect(getIsoWeeksInYear(2020)).toBe(53);
      expect(getIsoWeeksInYear(2024)).toBe(52);
    });
  });

  describe('getCurrentIsoWeekYear', () => {
    it('computes ISO week year accurately around year boundaries', () => {
      expect(getCurrentIsoWeekYear(new Date('2025-12-31T12:00:00Z'))).toBe(2026);
      expect(getCurrentIsoWeekYear(new Date('2027-01-01T12:00:00Z'))).toBe(2026);
      expect(getCurrentIsoWeekYear(new Date('2025-06-15T12:00:00Z'))).toBe(2025);
    });

    it('defaults to current date when no argument is provided', () => {
      const year = getCurrentIsoWeekYear();
      expect(Number.isInteger(year)).toBe(true);
      expect(year).toBeGreaterThanOrEqual(2000);
      expect(year).toBeLessThanOrEqual(2100);
    });
  });

  describe('validateBoardKey', () => {
    it('trims and lowercases valid keys', () => {
      expect(validateBoardKey('  AbCd1234Ef  ')).toBe('abcd1234ef');
      expect(validateBoardKey('12345678')).toBe('12345678');
      expect(validateBoardKey('a'.repeat(16))).toBe('a'.repeat(16));
    });

    it('rejects non-string or invalid keys', () => {
      expect(() => validateBoardKey(123)).toThrow(BadRequestException);
      expect(() => validateBoardKey('short')).toThrow(BadRequestException);
      expect(() => validateBoardKey('a'.repeat(17))).toThrow(BadRequestException);
      expect(() => validateBoardKey('bad_key!')).toThrow(BadRequestException);
    });
  });

  describe('validateEntryId', () => {
    it('accepts valid ids and trims whitespace', () => {
      expect(validateEntryId('  cm4xyz_123-abc  ')).toBe('cm4xyz_123-abc');
    });

    it('rejects invalid or overly long ids', () => {
      expect(() => validateEntryId(null)).toThrow(BadRequestException);
      expect(() => validateEntryId('')).toThrow(BadRequestException);
      expect(() => validateEntryId('bad id!')).toThrow(BadRequestException);
      expect(() => validateEntryId('a'.repeat(65))).toThrow(BadRequestException);
    });
  });

  describe('validateYearParam', () => {
    it('returns undefined for omitted, null, or empty values', () => {
      expect(validateYearParam(undefined)).toBeUndefined();
      expect(validateYearParam(null)).toBeUndefined();
      expect(validateYearParam('')).toBeUndefined();
    });

    it('parses valid 4-digit year strings', () => {
      expect(validateYearParam('2000')).toBe(2000);
      expect(validateYearParam(' 2026 ')).toBe(2026);
      expect(validateYearParam('2100')).toBe(2100);
    });

    it('rejects non-string, malformed, or out-of-range years', () => {
      expect(() => validateYearParam(2026)).toThrow(BadRequestException);
      expect(() => validateYearParam('26')).toThrow(BadRequestException);
      expect(() => validateYearParam('202a')).toThrow(BadRequestException);
      expect(() => validateYearParam('1999')).toThrow(BadRequestException);
      expect(() => validateYearParam('2101')).toThrow(BadRequestException);
    });
  });

  describe('validateCreateBoardBody', () => {
    it('applies defaults when optional fields are omitted', () => {
      const result = validateCreateBoardBody({ title: '  My Year Plan  ' });
      expect(result).toEqual({
        title: 'My Year Plan',
        defaultYear: getCurrentIsoWeekYear(),
        pin: null,
        settings: {},
        seedExamples: false,
      });
    });

    it('accepts full valid body including pin, settings, and seedExamples', () => {
      const result = validateCreateBoardBody({
        title: 'Family Map',
        defaultYear: 2026,
        pin: '  4321  ',
        settings: { theme: 'dark', tags: ['trip', 'pool'], nested: { showWeekends: true } },
        seedExamples: true,
      });

      expect(result).toEqual({
        title: 'Family Map',
        defaultYear: 2026,
        pin: '4321',
        settings: { theme: 'dark', tags: ['trip', 'pool'], nested: { showWeekends: true } },
        seedExamples: true,
      });
    });

    it('accepts null pin', () => {
      const result = validateCreateBoardBody({ title: 'Public', pin: null });
      expect(result.pin).toBeNull();
    });

    it('rejects non-object bodies', () => {
      expect(() => validateCreateBoardBody(null)).toThrow(BadRequestException);
      expect(() => validateCreateBoardBody([])).toThrow(BadRequestException);
      expect(() => validateCreateBoardBody('str')).toThrow(BadRequestException);
    });

    it('rejects invalid titles', () => {
      expect(() => validateCreateBoardBody({ title: 123 })).toThrow(BadRequestException);
      expect(() => validateCreateBoardBody({ title: '   ' })).toThrow(BadRequestException);
      expect(() => validateCreateBoardBody({ title: 'a'.repeat(121) })).toThrow(
        BadRequestException
      );
    });

    it('rejects invalid defaultYear', () => {
      expect(() => validateCreateBoardBody({ title: 'Ok', defaultYear: '2026' })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', defaultYear: 2026.5 })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', defaultYear: 1999 })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', defaultYear: 2101 })).toThrow(
        BadRequestException
      );
    });

    it('rejects invalid pins including whitespace, control chars, short, long, non-string', () => {
      expect(() => validateCreateBoardBody({ title: 'Ok', pin: 1234 })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', pin: '123' })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', pin: '' })).toThrow(BadRequestException);
      expect(() => validateCreateBoardBody({ title: 'Ok', pin: 'a'.repeat(33) })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', pin: '12 34' })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', pin: '12\x0034' })).toThrow(
        BadRequestException
      );
      expect(() => validateCreateBoardBody({ title: 'Ok', pin: '12\x7f34' })).toThrow(
        BadRequestException
      );
    });

    it('rejects prototype pollution, non-plain objects, circular refs, and oversized settings', () => {
      const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
      expect(() => validateCreateBoardBody({ title: 'Ok', settings: protoPayload })).toThrow(
        BadRequestException
      );
      expect(() =>
        validateCreateBoardBody({ title: 'Ok', settings: { nested: { constructor: {} } } })
      ).toThrow(BadRequestException);
      expect(() =>
        validateCreateBoardBody({ title: 'Ok', settings: { arr: [{ prototype: 'x' }] } })
      ).toThrow(BadRequestException);
      expect(() => validateCreateBoardBody({ title: 'Ok', settings: 'not-object' })).toThrow(
        BadRequestException
      );
      expect(() =>
        validateCreateBoardBody({ title: 'Ok', settings: { date: new Date() } })
      ).toThrow(BadRequestException);

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(() => validateCreateBoardBody({ title: 'Ok', settings: circular })).toThrow(
        BadRequestException
      );

      expect(() => validateCreateBoardBody({ title: 'Ok', settings: { big: BigInt(1) } })).toThrow(
        BadRequestException
      );

      const shared = { flag: true };
      expect(
        validateCreateBoardBody({ title: 'Ok', settings: { a: shared, b: shared } }).settings
      ).toEqual({ a: { flag: true }, b: { flag: true } });

      expect(() =>
        validateCreateBoardBody({ title: 'Ok', settings: { blob: 'x'.repeat(4096) } })
      ).toThrow(BadRequestException);
    });

    it('rejects non-boolean seedExamples', () => {
      expect(() => validateCreateBoardBody({ title: 'Ok', seedExamples: 'true' })).toThrow(
        BadRequestException
      );
    });
  });

  describe('validateUpdateBoardBody', () => {
    it('accepts individual or combined valid fields', () => {
      expect(validateUpdateBoardBody({ title: 'Updated' })).toEqual({ title: 'Updated' });
      expect(validateUpdateBoardBody({ defaultYear: 2027 })).toEqual({ defaultYear: 2027 });
      expect(validateUpdateBoardBody({ pin: null })).toEqual({ pin: null });
      expect(validateUpdateBoardBody({ pin: '9999' })).toEqual({ pin: '9999' });
      expect(validateUpdateBoardBody({ settings: { compact: true } })).toEqual({
        settings: { compact: true },
      });
    });

    it('rejects non-object or empty updates', () => {
      expect(() => validateUpdateBoardBody(null)).toThrow(BadRequestException);
      expect(() => validateUpdateBoardBody({})).toThrow(BadRequestException);
      expect(() => validateUpdateBoardBody({ title: undefined, pin: undefined })).toThrow(
        BadRequestException
      );
    });
  });

  describe('validateVerifyPinInput', () => {
    it('prefers body pin over header pin', () => {
      expect(validateVerifyPinInput({ pin: ' 1111 ' }, '2222')).toEqual({ pin: '1111' });
    });

    it('falls back to header pin when body pin is omitted, null, or blank', () => {
      expect(validateVerifyPinInput(undefined, ' 2222 ')).toEqual({ pin: '2222' });
      expect(validateVerifyPinInput(null, '2222')).toEqual({ pin: '2222' });
      expect(validateVerifyPinInput({ pin: null }, '2222')).toEqual({ pin: '2222' });
      expect(validateVerifyPinInput({ pin: '   ' }, '2222')).toEqual({ pin: '2222' });
      expect(validateVerifyPinInput({}, '')).toEqual({ pin: undefined });
    });

    it('throws BadRequestException for non-object body or non-string body.pin', () => {
      expect(() => validateVerifyPinInput('bad', '2222')).toThrow(BadRequestException);
      expect(() => validateVerifyPinInput({ pin: 1234 }, '2222')).toThrow(BadRequestException);
    });
  });

  describe('validateUpsertEntryBody', () => {
    it('accepts valid minimal entry and omits unset optional keys', () => {
      const result = validateUpsertEntryBody({
        year: 2026,
        weekNumber: 53,
        scope: WeekmapScope.WEEK,
        title: '  New Year Trip  ',
      });

      expect(result).toEqual({
        year: 2026,
        weekNumber: 53,
        scope: WeekmapScope.WEEK,
        title: 'New Year Trip',
      });
      expect('location' in result).toBe(false);
      expect('notes' in result).toBe(false);
      expect('category' in result).toBe(false);
      expect('color' in result).toBe(false);
      expect('status' in result).toBe(false);
    });

    it('normalizes optional fields and converts empty strings to null', () => {
      const result = validateUpsertEntryBody({
        year: 2025,
        weekNumber: 52,
        scope: WeekmapScope.WEEKEND,
        title: 'Swim',
        location: '  Pool  ',
        notes: '',
        category: '  My_Tag-1 ',
        color: '  #AA11FF  ',
        status: WeekmapStatus.DONE,
      });

      expect(result).toEqual({
        year: 2025,
        weekNumber: 52,
        scope: WeekmapScope.WEEKEND,
        title: 'Swim',
        location: 'Pool',
        notes: null,
        category: 'my_tag-1',
        color: '#aa11ff',
        status: WeekmapStatus.DONE,
      });
    });

    it('accepts named allowlist colors and explicit nulls', () => {
      const result = validateUpsertEntryBody({
        year: 2025,
        weekNumber: 1,
        scope: WeekmapScope.WEEK,
        title: 'Plan',
        location: null,
        notes: null,
        category: '',
        color: 'Emerald',
      });

      expect(result).toEqual({
        year: 2025,
        weekNumber: 1,
        scope: WeekmapScope.WEEK,
        title: 'Plan',
        location: null,
        notes: null,
        category: null,
        color: 'emerald',
      });

      const nullColor = validateUpsertEntryBody({
        year: 2025,
        weekNumber: 1,
        scope: WeekmapScope.WEEK,
        title: 'Plan',
        color: '',
      });
      expect(nullColor.color).toBeNull();

      const explicitNullColor = validateUpsertEntryBody({
        year: 2025,
        weekNumber: 1,
        scope: WeekmapScope.WEEK,
        title: 'Plan',
        color: null,
        category: null,
      });
      expect(explicitNullColor.color).toBeNull();
      expect(explicitNullColor.category).toBeNull();
    });

    it('rejects week 53 in a 52-week year (2025) and invalid week numbers', () => {
      expect(() =>
        validateUpsertEntryBody({
          year: 2025,
          weekNumber: 53,
          scope: WeekmapScope.WEEK,
          title: 'Too late',
        })
      ).toThrow(BadRequestException);

      expect(() =>
        validateUpsertEntryBody({
          year: 2025,
          weekNumber: 0,
          scope: WeekmapScope.WEEK,
          title: 'Zero',
        })
      ).toThrow(BadRequestException);

      expect(() =>
        validateUpsertEntryBody({
          year: 2025,
          weekNumber: '12',
          scope: WeekmapScope.WEEK,
          title: 'String week',
        })
      ).toThrow(BadRequestException);
    });

    it('rejects invalid body, scope, status, title, text fields, category, and color', () => {
      const base = { year: 2025, weekNumber: 10, scope: WeekmapScope.WEEK, title: 'Valid' };

      expect(() => validateUpsertEntryBody(null)).toThrow(BadRequestException);
      expect(() => validateUpsertEntryBody({ ...base, scope: 'MONTH' })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, status: 'ARCHIVED' })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, title: 'x'.repeat(201) })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, location: 123 })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, location: 'x'.repeat(121) })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, notes: 'x'.repeat(4001) })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, category: 123 })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, category: '-invalid' })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, color: 123 })).toThrow(BadRequestException);
      expect(() => validateUpsertEntryBody({ ...base, color: 'magenta' })).toThrow(
        BadRequestException
      );
      expect(() => validateUpsertEntryBody({ ...base, color: '#12345' })).toThrow(
        BadRequestException
      );
    });
  });
});
