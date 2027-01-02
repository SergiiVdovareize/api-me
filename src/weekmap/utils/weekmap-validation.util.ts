import { BadRequestException } from '@nestjs/common';
import { Prisma, WeekmapScope, WeekmapStatus } from '@prisma/client';

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const MAX_BOARD_TITLE_LENGTH = 120;
const MAX_ENTRY_TITLE_LENGTH = 200;
const MAX_LOCATION_LENGTH = 120;
const MAX_NOTES_LENGTH = 4000;
const MAX_SETTINGS_BYTES = 4096;

const BOARD_KEY_REGEX = /^[a-z0-9]{8,16}$/;
const ENTRY_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const YEAR_PARAM_REGEX = /^\d{4}$/;
const PIN_REGEX = /^\S{4,32}$/;
const CATEGORY_REGEX = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const HEX_COLOR_REGEX = /^#[0-9a-f]{6}$/;

const ALLOWED_COLOR_NAMES = new Set([
  'slate',
  'blue',
  'emerald',
  'amber',
  'rose',
  'violet',
  'cyan',
  'orange',
]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_SCOPES = new Set<string>(Object.values(WeekmapScope));
const VALID_STATUSES = new Set<string>(Object.values(WeekmapStatus));

interface CreateBoardInput {
  title: string;
  defaultYear: number;
  pin: string | null;
  settings: Prisma.InputJsonObject;
  seedExamples: boolean;
}

interface UpdateBoardInput {
  title?: string;
  defaultYear?: number;
  pin?: string | null;
  settings?: Prisma.InputJsonObject;
}

interface UpsertEntryInput {
  year: number;
  weekNumber: number;
  scope: WeekmapScope;
  title: string;
  location?: string | null;
  notes?: string | null;
  category?: string | null;
  color?: string | null;
  status?: WeekmapStatus;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertSafeJsonValue(value: unknown, seen: WeakSet<object> = new WeakSet()): void {
  if (value === null || typeof value !== 'object') {
    return;
  }

  if (seen.has(value)) {
    throw new BadRequestException('settings must be valid JSON');
  }

  if (Array.isArray(value)) {
    seen.add(value);
    for (const item of value) {
      assertSafeJsonValue(item, seen);
    }
    seen.delete(value);
    return;
  }

  if (!isPlainObject(value)) {
    throw new BadRequestException('settings must contain only plain JSON values');
  }

  seen.add(value);
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new BadRequestException(`settings contains forbidden key "${key}"`);
    }
    assertSafeJsonValue(value[key], seen);
  }
  seen.delete(value);
}

function validateYearValue(value: unknown, fieldName: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_YEAR ||
    value > MAX_YEAR
  ) {
    throw new BadRequestException(
      `${fieldName} must be an integer between ${MIN_YEAR} and ${MAX_YEAR}`
    );
  }
  return value;
}

function validateRequiredTitle(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new BadRequestException('title must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new BadRequestException(`title must be between 1 and ${maxLength} characters`);
  }
  return trimmed;
}

function validatePinValue(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BadRequestException('pin must be a string');
  }
  const trimmed = value.trim();
  if (!PIN_REGEX.test(trimmed) || hasAsciiControlChars(trimmed)) {
    throw new BadRequestException(
      'pin must be 4 to 32 non-whitespace characters without control characters'
    );
  }
  return trimmed;
}

function validateSettingsObject(value: unknown): Prisma.InputJsonObject {
  if (!isPlainObject(value)) {
    throw new BadRequestException('settings must be a plain object');
  }

  assertSafeJsonValue(value);

  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new BadRequestException('settings must be valid JSON');
  }

  if (Buffer.byteLength(serialized, 'utf8') > MAX_SETTINGS_BYTES) {
    throw new BadRequestException(`settings must not exceed ${MAX_SETTINGS_BYTES} bytes`);
  }

  return JSON.parse(serialized) as Prisma.InputJsonObject;
}

function validateNullableText(value: unknown, fieldName: string, maxLength: number): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new BadRequestException(`${fieldName} must be a string or null`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > maxLength) {
    throw new BadRequestException(`${fieldName} must not exceed ${maxLength} characters`);
  }
  return trimmed;
}

function validateNullableCategory(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new BadRequestException('category must be a string or null');
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  if (!CATEGORY_REGEX.test(normalized)) {
    throw new BadRequestException('category must match /^[a-z0-9][a-z0-9_-]{0,39}$/');
  }
  return normalized;
}

function validateNullableColor(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new BadRequestException('color must be a string or null');
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  if (!HEX_COLOR_REGEX.test(normalized) && !ALLOWED_COLOR_NAMES.has(normalized)) {
    throw new BadRequestException('color must be a #rrggbb hex value or an allowed color name');
  }
  return normalized;
}

export function getIsoWeeksInYear(year: number): 52 | 53 {
  const jan1Day = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  const dec31Day = new Date(Date.UTC(year, 11, 31)).getUTCDay();
  return jan1Day === 4 || dec31Day === 4 ? 53 : 52;
}

export function getCurrentIsoWeekYear(now: Date = new Date()): number {
  const utcDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const isoDay = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - isoDay);
  return utcDate.getUTCFullYear();
}

export function validateBoardKey(key: unknown): string {
  if (typeof key !== 'string') {
    throw new BadRequestException('Invalid board key');
  }
  const normalized = key.trim().toLowerCase();
  if (!BOARD_KEY_REGEX.test(normalized)) {
    throw new BadRequestException('Invalid board key');
  }
  return normalized;
}

export function validateEntryId(id: unknown): string {
  if (typeof id !== 'string') {
    throw new BadRequestException('Invalid entry id');
  }
  const trimmed = id.trim();
  if (!ENTRY_ID_REGEX.test(trimmed)) {
    throw new BadRequestException('Invalid entry id');
  }
  return trimmed;
}

export function validateYearParam(year: unknown): number | undefined {
  if (year === undefined || year === null || year === '') {
    return undefined;
  }
  if (typeof year !== 'string') {
    throw new BadRequestException(`year must be an integer between ${MIN_YEAR} and ${MAX_YEAR}`);
  }
  const trimmed = year.trim();
  if (!YEAR_PARAM_REGEX.test(trimmed)) {
    throw new BadRequestException(`year must be an integer between ${MIN_YEAR} and ${MAX_YEAR}`);
  }
  return validateYearValue(Number(trimmed), 'year');
}

export function validateCreateBoardBody(body: unknown): CreateBoardInput {
  if (!isPlainObject(body)) {
    throw new BadRequestException('Request body must be an object');
  }

  const title = validateRequiredTitle(body.title, MAX_BOARD_TITLE_LENGTH);
  const defaultYear =
    body.defaultYear === undefined
      ? getCurrentIsoWeekYear()
      : validateYearValue(body.defaultYear, 'defaultYear');
  const pin = body.pin === undefined || body.pin === null ? null : validatePinValue(body.pin);
  const settings = body.settings === undefined ? {} : validateSettingsObject(body.settings);

  let seedExamples = false;
  if (body.seedExamples !== undefined) {
    if (typeof body.seedExamples !== 'boolean') {
      throw new BadRequestException('seedExamples must be a boolean');
    }
    seedExamples = body.seedExamples;
  }

  return {
    title,
    defaultYear,
    pin,
    settings,
    seedExamples,
  };
}

export function validateUpdateBoardBody(body: unknown): UpdateBoardInput {
  if (!isPlainObject(body)) {
    throw new BadRequestException('Request body must be an object');
  }

  const result: UpdateBoardInput = {};
  let hasChanges = false;

  if (hasOwn(body, 'title') && body.title !== undefined) {
    result.title = validateRequiredTitle(body.title, MAX_BOARD_TITLE_LENGTH);
    hasChanges = true;
  }

  if (hasOwn(body, 'defaultYear') && body.defaultYear !== undefined) {
    result.defaultYear = validateYearValue(body.defaultYear, 'defaultYear');
    hasChanges = true;
  }

  if (hasOwn(body, 'pin') && body.pin !== undefined) {
    result.pin = body.pin === null ? null : validatePinValue(body.pin);
    hasChanges = true;
  }

  if (hasOwn(body, 'settings') && body.settings !== undefined) {
    result.settings = validateSettingsObject(body.settings);
    hasChanges = true;
  }

  if (!hasChanges) {
    throw new BadRequestException('At least one field must be provided for update');
  }

  return result;
}

export function validateVerifyPinInput(
  body: unknown,
  headerPin?: string
): { pin: string | undefined } {
  if (body !== undefined && body !== null && !isPlainObject(body)) {
    throw new BadRequestException('Request body must be an object');
  }

  let bodyPin: string | undefined;
  if (isPlainObject(body) && hasOwn(body, 'pin') && body.pin !== undefined && body.pin !== null) {
    if (typeof body.pin !== 'string') {
      throw new BadRequestException('pin must be a string');
    }
    const trimmed = body.pin.trim();
    bodyPin = trimmed.length > 0 ? trimmed : undefined;
  }

  const normalizedHeader =
    typeof headerPin === 'string' && headerPin.trim().length > 0 ? headerPin.trim() : undefined;

  return { pin: bodyPin ?? normalizedHeader };
}

export function validateUpsertEntryBody(body: unknown): UpsertEntryInput {
  if (!isPlainObject(body)) {
    throw new BadRequestException('Request body must be an object');
  }

  const year = validateYearValue(body.year, 'year');
  const maxWeek = getIsoWeeksInYear(year);

  if (
    typeof body.weekNumber !== 'number' ||
    !Number.isInteger(body.weekNumber) ||
    body.weekNumber < 1 ||
    body.weekNumber > maxWeek
  ) {
    throw new BadRequestException(`weekNumber must be an integer between 1 and ${maxWeek}`);
  }

  if (typeof body.scope !== 'string' || !VALID_SCOPES.has(body.scope)) {
    throw new BadRequestException('scope must be either WEEK or WEEKEND');
  }

  const title = validateRequiredTitle(body.title, MAX_ENTRY_TITLE_LENGTH);

  const result: UpsertEntryInput = {
    year,
    weekNumber: body.weekNumber,
    scope: body.scope as WeekmapScope,
    title,
  };

  if (hasOwn(body, 'location') && body.location !== undefined) {
    result.location = validateNullableText(body.location, 'location', MAX_LOCATION_LENGTH);
  }

  if (hasOwn(body, 'notes') && body.notes !== undefined) {
    result.notes = validateNullableText(body.notes, 'notes', MAX_NOTES_LENGTH);
  }

  if (hasOwn(body, 'category') && body.category !== undefined) {
    result.category = validateNullableCategory(body.category);
  }

  if (hasOwn(body, 'color') && body.color !== undefined) {
    result.color = validateNullableColor(body.color);
  }

  if (hasOwn(body, 'status') && body.status !== undefined) {
    if (typeof body.status !== 'string' || !VALID_STATUSES.has(body.status)) {
      throw new BadRequestException('status must be IDEA, PLANNED, or DONE');
    }
    result.status = body.status as WeekmapStatus;
  }

  return result;
}
