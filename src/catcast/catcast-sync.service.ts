import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../models/prisma/prisma.service';
import { RedisReader } from '../common/helpers/redisReader';
import { CATCAST_SYNC_CONSTANTS } from './catcast-sync.constants';
import { CatcastSyncContext, hashSyncToken } from './catcast-sync.guard';
import { formatDeviceLocation, RequestDeviceMetadata } from './catcast-device-meta.util';
import {
  InitProfileDto,
  PairAcceptDto,
  PairConfirmDto,
  PairInitDto,
  SyncFavoriteItemDto,
  SyncHistoryItemDto,
  SyncPushDto,
} from './dto/catcast-sync.dto';

export interface DeviceSummary {
  deviceId: string;
  deviceName: string | null;
  customName: string | null;
  platform: string;
  model: string | null;
  os: string | null;
  browser: string | null;
  city: string | null;
  country: string | null;
  location: string | null;
  label: string;
}

export interface PairSession {
  status: 'pending' | 'pending_accept' | 'confirmed' | 'rejected';
  code: string;
  pairSecret: string;
  hostProfileId: string;
  hostDeviceId: string;
  hostDeviceSummary: DeviceSummary;
  joinerDeviceId?: string;
  joinerDeviceSummary?: DeviceSummary;
  syncToken?: string;
  expiresAt: string;
}

export interface DevicePairedNotification {
  profileId: string;
  initiatorDevice: DeviceSummary;
  targetDevice: DeviceSummary;
}

export function buildDeviceLabel(device: {
  deviceName?: string | null;
  customName?: string | null;
  model?: string | null;
  platform: string;
  os?: string | null;
  browser?: string | null;
}): string {
  const main = device.customName || device.deviceName || device.model || device.platform;
  const details = [device.os, device.browser].filter(Boolean).join(', ');
  return details ? `${main} (${details})` : main;
}

export function buildDeviceSummary(device: {
  deviceId: string;
  deviceName?: string | null;
  customName?: string | null;
  platform: string;
  model?: string | null;
  os?: string | null;
  browser?: string | null;
  city?: string | null;
  country?: string | null;
}): DeviceSummary {
  const city = device.city ?? null;
  const country = device.country ?? null;
  return {
    deviceId: device.deviceId,
    deviceName: device.deviceName ?? null,
    customName: device.customName ?? null,
    platform: device.platform,
    model: device.model ?? null,
    os: device.os ?? null,
    browser: device.browser ?? null,
    city,
    country,
    location: formatDeviceLocation(city, country),
    label: buildDeviceLabel(device),
  };
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

@Injectable()
export class CatcastSyncService {
  private readonly logger = new Logger(CatcastSyncService.name);
  private devicePairedNotifier?: (notification: DevicePairedNotification) => Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redisReader?: RedisReader
  ) {}

  setDevicePairedNotifier(
    notifier: (notification: DevicePairedNotification) => Promise<void>
  ): void {
    this.devicePairedNotifier = notifier;
  }

  private async enforceRateLimit(
    action: string,
    subject: string,
    config: { limit: number; windowSeconds: number }
  ): Promise<void> {
    const redis = this.redisReader?.redis;
    if (!redis) return;

    const key = CATCAST_SYNC_CONSTANTS.REDIS_KEYS.rateLimit(action, subject);
    try {
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, config.windowSeconds);
      }
      if (count > config.limit) {
        throw new HttpException(
          {
            error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.RATE_LIMIT,
            message: 'Too many requests. Please try again later.',
          },
          HttpStatus.TOO_MANY_REQUESTS
        );
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(`Rate limit check failed for ${action}: ${(err as Error).message}`);
    }
  }

  private generatePairCode(): string {
    const pool = CATCAST_SYNC_CONSTANTS.PAIR_CODE_ALPHABET.split('');
    const len = CATCAST_SYNC_CONSTANTS.PAIR_CODE_LENGTH;
    for (let i = 0; i < len; i++) {
      const swapIdx = randomInt(i, pool.length);
      [pool[i], pool[swapIdx]] = [pool[swapIdx], pool[i]];
    }
    return pool.slice(0, len).join('');
  }

  private isValidPairCode(code: string): boolean {
    return (
      code.length === CATCAST_SYNC_CONSTANTS.PAIR_CODE_LENGTH &&
      /^[A-O]+$/.test(code) &&
      new Set(code).size === CATCAST_SYNC_CONSTANTS.PAIR_CODE_LENGTH
    );
  }

  private generateToken(): string {
    return randomBytes(32).toString('hex');
  }

  private async getAllowedDeviceOrThrow(deviceId: string) {
    const cleanId = deviceId?.trim();
    if (!cleanId) {
      throw new BadRequestException('deviceId is required');
    }

    const device = await this.prisma.catcastDevice.findUnique({
      where: { deviceId: cleanId },
    });

    if (!device || !device.isAllowed) {
      throw new UnauthorizedException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.DEVICE_NOT_ALLOWED,
        message: 'Device access is not allowed',
      });
    }

    return device;
  }

  private buildMetadataUpdate(
    current: {
      city?: string | null;
      country?: string | null;
      browser?: string | null;
      os?: string | null;
      model?: string | null;
    },
    meta?: RequestDeviceMetadata
  ): Record<string, string> {
    if (!meta) return {};
    const updates: Record<string, string> = {};
    if (meta.city && meta.city !== current.city) updates.city = meta.city;
    if (meta.country && meta.country !== current.country) updates.country = meta.country;
    if (meta.browser && meta.browser !== current.browser) updates.browser = meta.browser;
    if (meta.os && meta.os !== current.os) updates.os = meta.os;
    if (meta.model && meta.model !== current.model) updates.model = meta.model;
    return updates;
  }

  private syncDeviceMetadataInBackground(
    ctx: CatcastSyncContext,
    meta?: RequestDeviceMetadata
  ): void {
    const updates = this.buildMetadataUpdate(ctx, meta);
    if (Object.keys(updates).length === 0) return;
    this.prisma.catcastDevice
      .update({
        where: { deviceId: ctx.deviceId },
        data: updates,
      })
      .catch(err => {
        this.logger.warn(`Failed to update metadata for ${ctx.deviceId}: ${err.message}`);
      });
  }

  async initProfile(dto: InitProfileDto, clientIp: string, meta?: RequestDeviceMetadata) {
    await this.enforceRateLimit(
      'profile_init',
      `${clientIp}:${dto.deviceId}`,
      CATCAST_SYNC_CONSTANTS.RATE_LIMITS.PROFILE_INIT
    );

    const device = await this.getAllowedDeviceOrThrow(dto.deviceId);
    const syncToken = this.generateToken();
    const syncTokenHash = hashSyncToken(syncToken);
    const deviceName = dto.deviceName?.trim().slice(0, 120) || device.deviceName;
    const browser = dto.browser?.trim().slice(0, 80) || meta?.browser || device.browser;
    const os = meta?.os || device.os;
    const model = meta?.model || device.model;
    const city = meta?.city || device.city;
    const country = meta?.country || device.country;

    if (device.profileId) {
      await this.prisma.catcastDevice.update({
        where: { id: device.id },
        data: {
          syncTokenHash,
          deviceName,
          browser,
          os,
          model,
          city,
          country,
          syncLastSeenAt: new Date(),
        },
      });
      return {
        profileId: device.profileId,
        syncToken,
        serverTs: Date.now(),
      };
    }

    const profile = await this.prisma.$transaction(async tx => {
      const created = await tx.catcastProfile.create({ data: {} });
      await tx.catcastDevice.update({
        where: { id: device.id },
        data: {
          profileId: created.id,
          syncTokenHash,
          deviceName,
          browser,
          os,
          model,
          city,
          country,
          syncLastSeenAt: new Date(),
        },
      });
      return created;
    });

    return {
      profileId: profile.id,
      syncToken,
      serverTs: Date.now(),
    };
  }

  async pairInit(ctx: CatcastSyncContext, dto: PairInitDto, meta?: RequestDeviceMetadata) {
    await this.enforceRateLimit(
      'pair_init',
      ctx.deviceId,
      CATCAST_SYNC_CONSTANTS.RATE_LIMITS.PAIR_INIT
    );

    if (!this.redisReader) {
      throw new Error('Redis service unavailable');
    }

    const deviceName = dto.deviceName?.trim().slice(0, 120) || ctx.deviceName;
    const browser = dto.browser?.trim().slice(0, 80) || meta?.browser || ctx.browser;
    const os = dto.os?.trim().slice(0, 128) || meta?.os || ctx.os;
    const platform = dto.platform?.trim().slice(0, 32) || ctx.platform;
    const model = meta?.model || ctx.model;
    const city = meta?.city || ctx.city;
    const country = meta?.country || ctx.country;

    if (
      deviceName !== ctx.deviceName ||
      browser !== ctx.browser ||
      os !== ctx.os ||
      model !== ctx.model ||
      city !== ctx.city ||
      country !== ctx.country
    ) {
      this.prisma.catcastDevice
        .update({
          where: { deviceId: ctx.deviceId },
          data: { deviceName, browser, os, model, city, country },
        })
        .catch(err => {
          this.logger.warn(`Failed to update host metadata for ${ctx.deviceId}: ${err.message}`);
        });
    }

    let code = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = this.generatePairCode();
      const existing = await this.redisReader.read(
        CATCAST_SYNC_CONSTANTS.REDIS_KEYS.pairSession(candidate)
      );
      if (!existing) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      throw new Error('Failed to generate unique pairing code');
    }

    const pairSecret = this.generateToken();
    const expiresAt = new Date(
      Date.now() + CATCAST_SYNC_CONSTANTS.PAIR_TTL_SECONDS * 1000
    ).toISOString();

    const session: PairSession = {
      status: 'pending',
      code,
      pairSecret,
      hostProfileId: ctx.profileId,
      hostDeviceId: ctx.deviceId,
      hostDeviceSummary: buildDeviceSummary({
        deviceId: ctx.deviceId,
        deviceName,
        customName: ctx.customName,
        platform,
        model,
        os,
        browser,
        city,
        country,
      }),
      expiresAt,
    };

    await this.redisReader.write(
      CATCAST_SYNC_CONSTANTS.REDIS_KEYS.pairSession(code),
      session,
      CATCAST_SYNC_CONSTANTS.PAIR_TTL_SECONDS
    );

    return { code, pairSecret, expiresAt };
  }

  async pairConfirm(dto: PairConfirmDto, clientIp: string, meta?: RequestDeviceMetadata) {
    const deviceId = typeof dto?.deviceId === 'string' ? dto.deviceId.trim() : '';
    const code = typeof dto?.code === 'string' ? dto.code.trim().toUpperCase() : '';

    await this.enforceRateLimit(
      'pair_confirm',
      `${clientIp}:${deviceId || 'unknown'}`,
      CATCAST_SYNC_CONSTANTS.RATE_LIMITS.PAIR_CONFIRM
    );

    if (!this.redisReader) {
      throw new Error('Redis service unavailable');
    }

    if (!deviceId) {
      throw new BadRequestException('deviceId is required');
    }

    const attemptsKey = CATCAST_SYNC_CONSTANTS.REDIS_KEYS.pairAttempts(`${clientIp}:${deviceId}`);
    const redis = this.redisReader.redis;

    if (redis) {
      const attempts = Number((await redis.get(attemptsKey)) || 0);
      if (attempts >= CATCAST_SYNC_CONSTANTS.PAIR_MAX_FAILED_ATTEMPTS) {
        throw new HttpException(
          {
            error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_TOO_MANY_ATTEMPTS,
            message: 'Забагато невдалих спроб. Спробуйте за кілька хвилин.',
          },
          HttpStatus.TOO_MANY_REQUESTS
        );
      }
    }

    if (!this.isValidPairCode(code)) {
      throw new BadRequestException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Pairing code must consist of 4 unique characters from A-O',
      });
    }

    const sessionKey = CATCAST_SYNC_CONSTANTS.REDIS_KEYS.pairSession(code);
    const session = (await this.redisReader.read(sessionKey)) as PairSession | null;

    if (!session) {
      if (redis) {
        const nextAttempts = await redis.incr(attemptsKey);
        if (nextAttempts === 1) {
          await redis.expire(attemptsKey, CATCAST_SYNC_CONSTANTS.PAIR_TTL_SECONDS);
        }
      }
      throw new NotFoundException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_EXPIRED,
        message: 'Pairing code not found or expired',
      });
    }

    const joinerDevice = await this.getAllowedDeviceOrThrow(deviceId);
    if (session.hostDeviceId === joinerDevice.deviceId) {
      throw new BadRequestException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Cannot pair a device with itself',
      });
    }

    if (session.status !== 'pending') {
      if (session.status === 'pending_accept' && session.joinerDeviceId === joinerDevice.deviceId) {
        return {
          status: 'pending_accept' as const,
          pairSecret: session.pairSecret,
          targetDevice: session.hostDeviceSummary,
        };
      }
      throw new BadRequestException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Pairing code is already being processed',
      });
    }

    const deviceName = dto.deviceName?.trim().slice(0, 120) || joinerDevice.deviceName;
    const browser = dto.browser?.trim().slice(0, 80) || meta?.browser || joinerDevice.browser;
    const os = dto.os?.trim().slice(0, 128) || meta?.os || joinerDevice.os;
    const platform = dto.platform?.trim().slice(0, 32) || joinerDevice.platform;
    const model = meta?.model || joinerDevice.model;
    const city = meta?.city || joinerDevice.city;
    const country = meta?.country || joinerDevice.country;

    if (
      deviceName !== joinerDevice.deviceName ||
      browser !== joinerDevice.browser ||
      os !== joinerDevice.os ||
      model !== joinerDevice.model ||
      city !== joinerDevice.city ||
      country !== joinerDevice.country
    ) {
      await this.prisma.catcastDevice.update({
        where: { id: joinerDevice.id },
        data: { deviceName, browser, os, model, city, country },
      });
    }

    const joinerDeviceSummary = buildDeviceSummary({
      ...joinerDevice,
      deviceName,
      platform,
      model,
      os,
      browser,
      city,
      country,
    });

    const updatedSession: PairSession = {
      ...session,
      status: 'pending_accept',
      joinerDeviceId: joinerDevice.deviceId,
      joinerDeviceSummary,
    };

    const remainingSeconds = Math.max(
      30,
      Math.ceil((new Date(session.expiresAt).getTime() - Date.now()) / 1000)
    );
    await this.redisReader.write(sessionKey, updatedSession, remainingSeconds);

    return {
      status: 'pending_accept' as const,
      pairSecret: session.pairSecret,
      targetDevice: session.hostDeviceSummary,
    };
  }

  async pairStatus(codeRaw: string, pairSecretRaw: string, clientIp: string, role?: string) {
    await this.enforceRateLimit(
      'pair_status',
      clientIp,
      CATCAST_SYNC_CONSTANTS.RATE_LIMITS.PAIR_STATUS
    );

    if (!this.redisReader) {
      throw new Error('Redis service unavailable');
    }

    const code = codeRaw?.trim().toUpperCase();
    if (!code || !pairSecretRaw) {
      throw new BadRequestException('code and pairSecret are required');
    }

    const sessionKey = CATCAST_SYNC_CONSTANTS.REDIS_KEYS.pairSession(code);
    const session = (await this.redisReader.read(sessionKey)) as PairSession | null;

    if (!session) {
      return { status: 'expired' as const };
    }

    if (!safeEqual(pairSecretRaw, session.pairSecret)) {
      throw new UnauthorizedException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Invalid pairSecret',
      });
    }

    if (session.status === 'pending') {
      return {
        status: 'pending' as const,
        expiresAt: session.expiresAt,
      };
    }

    if (session.status === 'pending_accept') {
      return {
        status: 'pending_accept' as const,
        peerDevice: session.joinerDeviceSummary,
        targetDevice: session.hostDeviceSummary,
        expiresAt: session.expiresAt,
      };
    }

    if (session.status === 'rejected') {
      if (role !== 'host') {
        await this.redisReader.delete(sessionKey);
      }
      return { status: 'rejected' as const };
    }

    // Confirmed: Host A gets status without consuming Joiner B's one-time syncToken
    if (role === 'host') {
      return {
        status: 'confirmed' as const,
        profileId: session.hostProfileId,
      };
    }

    // Joiner B: deliver syncToken once and delete the session
    await this.redisReader.delete(sessionKey);
    return {
      status: 'confirmed' as const,
      syncToken: session.syncToken,
      profileId: session.hostProfileId,
    };
  }

  async pairAccept(ctx: CatcastSyncContext, dto: PairAcceptDto, meta?: RequestDeviceMetadata) {
    this.syncDeviceMetadataInBackground(ctx, meta);
    await this.enforceRateLimit(
      'pair_accept',
      ctx.deviceId,
      CATCAST_SYNC_CONSTANTS.RATE_LIMITS.PAIR_ACCEPT
    );

    if (!this.redisReader) {
      throw new Error('Redis service unavailable');
    }

    const code = typeof dto?.code === 'string' ? dto.code.trim().toUpperCase() : '';
    if (!code) {
      throw new BadRequestException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Pairing code is required',
      });
    }
    const sessionKey = CATCAST_SYNC_CONSTANTS.REDIS_KEYS.pairSession(code);
    const session = (await this.redisReader.read(sessionKey)) as PairSession | null;

    if (!session) {
      throw new NotFoundException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_EXPIRED,
        message: 'Pairing code not found or expired',
      });
    }

    if (session.hostDeviceId !== ctx.deviceId || session.hostProfileId !== ctx.profileId) {
      throw new UnauthorizedException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Only the host device can accept or reject this pairing session',
      });
    }

    if (dto.pairSecret && !safeEqual(dto.pairSecret, session.pairSecret)) {
      throw new UnauthorizedException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Invalid pairSecret',
      });
    }

    if (session.status === 'confirmed') {
      return { status: 'confirmed' as const };
    }

    if (session.status !== 'pending_accept' || !session.joinerDeviceId) {
      throw new BadRequestException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.PAIR_CODE_INVALID,
        message: 'Pairing session is not pending acceptance',
      });
    }

    if (!dto.accept) {
      const rejectedSession: PairSession = { ...session, status: 'rejected' };
      await this.redisReader.write(sessionKey, rejectedSession, 60);
      return { status: 'rejected' as const };
    }

    const joinerDevice = await this.getAllowedDeviceOrThrow(session.joinerDeviceId);
    const syncToken = this.generateToken();
    const syncTokenHash = hashSyncToken(syncToken);
    const targetProfileId = session.hostProfileId;
    const sourceProfileId = joinerDevice.profileId;

    await this.prisma.$transaction(
      async tx => {
        if (sourceProfileId && sourceProfileId !== targetProfileId) {
          await this.mergeProfilesInTx(tx, targetProfileId, sourceProfileId);
        }

        await tx.catcastDevice.update({
          where: { id: joinerDevice.id },
          data: {
            profileId: targetProfileId,
            syncTokenHash,
            syncLastSeenAt: new Date(),
          },
        });
      },
      { maxWait: 5000, timeout: 15000 }
    );

    const confirmedSession: PairSession = {
      ...session,
      status: 'confirmed',
      syncToken,
    };
    await this.redisReader.write(
      sessionKey,
      confirmedSession,
      CATCAST_SYNC_CONSTANTS.PAIR_CONFIRMED_TTL_SECONDS
    );

    if (this.devicePairedNotifier && session.joinerDeviceSummary) {
      this.devicePairedNotifier({
        profileId: targetProfileId,
        initiatorDevice: session.hostDeviceSummary,
        targetDevice: session.joinerDeviceSummary,
      }).catch(err => {
        this.logger.warn(`Failed to send Telegram pairing notification: ${err.message}`);
      });
    }

    return { status: 'confirmed' as const };
  }

  /**
   * Merges all devices and sync data from sourceProfileId into targetProfileId,
   * so pairing is symmetric regardless of which device generated or entered the code.
   */
  private async mergeProfilesInTx(
    tx: any,
    targetProfileId: string,
    sourceProfileId: string
  ): Promise<void> {
    const [firstId, secondId] = [targetProfileId, sourceProfileId].sort();
    await tx.$queryRaw`SELECT id FROM "CatcastProfile" WHERE id IN (${firstId}, ${secondId}) ORDER BY id FOR UPDATE`;

    const [targetProfile, sourceProfile] = await Promise.all([
      tx.catcastProfile.findUnique({ where: { id: targetProfileId } }),
      tx.catcastProfile.findUnique({ where: { id: sourceProfileId } }),
    ]);

    if (!targetProfile || !sourceProfile) return;

    const serverNow = Date.now();
    const clampTs = (ts: number) =>
      Math.min(
        Math.max(0, Math.trunc(ts)),
        serverNow + CATCAST_SYNC_CONSTANTS.CLOCK_SKEW_MAX_FUTURE_MS
      );

    // 1. Merge historyClearedTs
    const targetCleared = Number(targetProfile.historyClearedTs);
    const sourceCleared = Number(sourceProfile.historyClearedTs);
    const effectiveClearedTs = Math.max(targetCleared, sourceCleared);

    if (effectiveClearedTs > targetCleared) {
      await tx.catcastProfile.update({
        where: { id: targetProfileId },
        data: { historyClearedTs: BigInt(effectiveClearedTs) },
      });
      await tx.catcastSyncHistory.deleteMany({
        where: { profileId: targetProfileId, ts: { lte: BigInt(effectiveClearedTs) } },
      });
    }

    // 2. Merge history items from source profile
    const sourceHistory = await tx.catcastSyncHistory.findMany({
      where: { profileId: sourceProfileId },
    });
    if (sourceHistory.length > 0) {
      const historyDtos: SyncHistoryItemDto[] = sourceHistory.map((h: any) => ({
        mediaKey: h.mediaKey,
        url: h.url,
        canonicalId: h.canonicalId,
        title: h.title,
        orig: h.orig,
        poster: h.poster,
        season: h.season,
        episode: h.episode,
        episodeName: h.episodeName,
        currentTime: h.currentTime,
        duration: h.duration,
        completed: h.completed,
        watchedEpisodes:
          h.watchedEpisodes && typeof h.watchedEpisodes === 'object'
            ? (h.watchedEpisodes as Record<string, number>)
            : {},
        voice: h.voice,
        providers: Array.isArray(h.providers) ? h.providers : undefined,
        year: h.year ?? null,
        type: h.type ?? null,
        imdb: h.imdb ?? null,
        ts: Number(h.ts),
        deletedAt: h.deletedAt !== null && h.deletedAt !== undefined ? Number(h.deletedAt) : null,
      }));
      await this.mergeHistoryBatch(
        tx,
        targetProfileId,
        historyDtos,
        effectiveClearedTs,
        serverNow,
        clampTs
      );
    }

    // 3. Merge favorites from source profile
    const sourceFavorites = await tx.catcastSyncFavorite.findMany({
      where: { profileId: sourceProfileId },
    });
    if (sourceFavorites.length > 0) {
      const favoriteDtos: SyncFavoriteItemDto[] = sourceFavorites.map((f: any) => ({
        mediaKey: f.mediaKey,
        url: f.url,
        canonicalId: f.canonicalId,
        title: f.title,
        orig: f.orig,
        poster: f.poster,
        providers: Array.isArray(f.providers) ? f.providers : undefined,
        year: f.year ?? null,
        type: f.type ?? null,
        imdb: f.imdb ?? null,
        ts: Number(f.ts),
        deletedAt: f.deletedAt !== null ? Number(f.deletedAt) : null,
      }));
      await this.mergeFavoritesBatch(tx, targetProfileId, favoriteDtos, serverNow, clampTs);
    }

    // 4. Merge searchHistory & settings
    const profileMergeUpdates: Record<string, any> = {};
    if (Number(sourceProfile.searchUpdatedAt) > Number(targetProfile.searchUpdatedAt)) {
      profileMergeUpdates.searchQueries = sourceProfile.searchQueries;
      profileMergeUpdates.searchUpdatedAt = sourceProfile.searchUpdatedAt;
    }
    if (Number(sourceProfile.settingsUpdatedAt) > Number(targetProfile.settingsUpdatedAt)) {
      profileMergeUpdates.settings = sourceProfile.settings;
      profileMergeUpdates.settingsUpdatedAt = sourceProfile.settingsUpdatedAt;
    }
    if (Object.keys(profileMergeUpdates).length > 0) {
      await tx.catcastProfile.update({
        where: { id: targetProfileId },
        data: profileMergeUpdates,
      });
    }

    // 5. Move all other devices from sourceProfileId to targetProfileId (preserving their syncTokens)
    await tx.catcastDevice.updateMany({
      where: { profileId: sourceProfileId },
      data: { profileId: targetProfileId },
    });

    // 6. Remove now-empty source profile
    await tx.catcastProfile.delete({ where: { id: sourceProfileId } });
  }

  async listDevices(ctx: CatcastSyncContext) {
    const devices = await this.prisma.catcastDevice.findMany({
      where: { profileId: ctx.profileId, isAllowed: true },
      orderBy: { syncLastSeenAt: 'desc' },
    });

    return {
      profileId: ctx.profileId,
      devices: devices.map(d => ({
        ...buildDeviceSummary(d),
        syncLastSeenAt: d.syncLastSeenAt?.toISOString() ?? null,
        isCurrent: d.deviceId === ctx.deviceId,
      })),
    };
  }

  async removeDevice(
    ctx: CatcastSyncContext,
    targetDeviceId: string,
    mode: 'unlink' | 'revoke' = 'unlink'
  ) {
    const cleanId = targetDeviceId?.trim();
    if (!cleanId) {
      throw new BadRequestException('deviceId is required');
    }

    if (mode === 'revoke' && cleanId === ctx.deviceId) {
      throw new BadRequestException({
        error: CATCAST_SYNC_CONSTANTS.ERROR_CODES.CANNOT_REVOKE_CURRENT_DEVICE,
        message: 'Cannot revoke access of the currently active device',
      });
    }

    const device = await this.prisma.catcastDevice.findFirst({
      where: { deviceId: cleanId, profileId: ctx.profileId },
    });

    if (!device) {
      throw new NotFoundException(`Device "${cleanId}" not found in this profile`);
    }

    await this.prisma.catcastDevice.update({
      where: { id: device.id },
      data: {
        profileId: null,
        syncTokenHash: null,
        ...(mode === 'revoke' ? { isAllowed: false } : {}),
      },
    });

    return {
      success: true,
      deviceId: cleanId,
      mode,
    };
  }

  private sanitizeWatchedEpisodes(
    raw: Record<string, number> | undefined,
    clampTs: (ts: number) => number
  ): Record<string, number> {
    if (!raw || typeof raw !== 'object') return {};
    const entries = Object.entries(raw)
      .filter(
        ([key, val]) =>
          typeof key === 'string' && key.length <= 32 && typeof val === 'number' && val >= 0
      )
      .map(([key, val]) => [key, clampTs(Math.trunc(val))] as const);

    if (entries.length > CATCAST_SYNC_CONSTANTS.WATCHED_EPISODES_MAX_KEYS) {
      entries.sort((a, b) => b[1] - a[1]);
      entries.length = CATCAST_SYNC_CONSTANTS.WATCHED_EPISODES_MAX_KEYS;
    }

    return Object.fromEntries(entries);
  }

  private mergeWatchedEpisodes(
    existingRaw: unknown,
    incoming: Record<string, number>
  ): { merged: Record<string, number>; changed: boolean } {
    const existing =
      existingRaw && typeof existingRaw === 'object' ? (existingRaw as Record<string, number>) : {};
    const merged: Record<string, number> = { ...existing };
    let changed = false;

    for (const [epKey, incTs] of Object.entries(incoming)) {
      const prevTs = merged[epKey];
      if (prevTs === undefined || incTs > prevTs) {
        merged[epKey] = incTs;
        changed = true;
      }
    }

    return { merged, changed };
  }

  private hashObject(obj: unknown): string {
    return createHash('sha256').update(JSON.stringify(obj)).digest('hex');
  }

  private parseOptionalInt(value: unknown, min = 0, max = 100000): number | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) {
      const n = Math.trunc(value);
      return n >= min && n <= max ? n : null;
    }
    if (typeof value === 'string') {
      const match = value.match(/\d+/);
      if (match) {
        const n = Number(match[0]);
        if (Number.isFinite(n) && n >= min && n <= max) return n;
      }
      return null;
    }
    throw new BadRequestException('Invalid integer field in sync payload');
  }

  private parseNonNegativeInt(value: unknown, fallback = 0): number {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.max(0, Math.trunc(value));
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return Math.max(0, Math.trunc(parsed));
    }
    throw new BadRequestException('Invalid numeric field in sync payload');
  }

  private clampStr(value: unknown, maxLen: number): string | undefined {
    if (value === undefined || value === null) return undefined;
    return String(value).slice(0, maxLen);
  }

  private sanitizeMetaScalar(value: unknown, maxLen: number): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === 'number') {
      return Number.isFinite(value) ? String(value).slice(0, maxLen) : null;
    }
    if (typeof value === 'string') {
      return value.trim().slice(0, maxLen) || null;
    }
    return undefined;
  }

  private sanitizeProviders(
    raw: unknown
  ): Array<{ id: string; url: string; title?: string }> | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (!Array.isArray(raw)) return undefined;

    const result: Array<{ id: string; url: string; title?: string }> = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim().slice(0, 64) : '';
      const url = typeof rec.url === 'string' ? rec.url.trim().slice(0, 512) : '';
      if (!id || !url) continue;
      const title =
        typeof rec.title === 'string' && rec.title.trim()
          ? rec.title.trim().slice(0, 128)
          : undefined;
      result.push(title ? { id, url, title } : { id, url });
      if (result.length >= 30) break;
    }
    return result;
  }

  private toNullableJsonInput(
    val: Array<{ id: string; url: string; title?: string }> | null | undefined
  ): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
    if (val === undefined) return undefined;
    if (val === null) return Prisma.DbNull;
    return val as unknown as Prisma.InputJsonValue;
  }

  private sanitizeSettingsData(raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const result: Record<string, unknown> = {};
    let count = 0;
    for (const [rawKey, val] of Object.entries(raw as Record<string, unknown>)) {
      const key = rawKey.trim().slice(0, 64);
      if (!key) continue;
      if (typeof val === 'boolean' || val === null) {
        result[key] = val;
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        result[key] = val;
      } else if (typeof val === 'string') {
        result[key] = val.slice(0, 512);
      } else {
        continue;
      }
      count++;
      if (count >= 100) break;
    }
    return result;
  }

  async push(ctx: CatcastSyncContext, dto: SyncPushDto, meta?: RequestDeviceMetadata) {
    this.syncDeviceMetadataInBackground(ctx, meta);
    if (dto.history && dto.history.length > CATCAST_SYNC_CONSTANTS.HISTORY_LIMIT) {
      throw new BadRequestException(
        `history exceeds maximum of ${CATCAST_SYNC_CONSTANTS.HISTORY_LIMIT} items`
      );
    }
    if (dto.favorites && dto.favorites.length > CATCAST_SYNC_CONSTANTS.FAVORITES_LIMIT) {
      throw new BadRequestException(
        `favorites exceeds maximum of ${CATCAST_SYNC_CONSTANTS.FAVORITES_LIMIT} items`
      );
    }

    await this.enforceRateLimit('push', ctx.profileId, CATCAST_SYNC_CONSTANTS.RATE_LIMITS.PUSH);

    return this.prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "CatcastProfile" WHERE id = ${ctx.profileId} FOR UPDATE`;

        const profile = await tx.catcastProfile.findUnique({
          where: { id: ctx.profileId },
        });

        if (!profile) {
          throw new NotFoundException('Sync profile not found');
        }

        const serverNow = Date.now();
        const clampTs = (ts: number) =>
          Math.min(
            Math.max(0, Math.trunc(ts)),
            serverNow + CATCAST_SYNC_CONSTANTS.CLOCK_SKEW_MAX_FUTURE_MS
          );

        let effectiveClearedTs = Number(profile.historyClearedTs);
        if (dto.historyClearedTs !== undefined) {
          const clampedCleared = clampTs(dto.historyClearedTs);
          if (clampedCleared > effectiveClearedTs) {
            effectiveClearedTs = clampedCleared;
            await tx.catcastProfile.update({
              where: { id: ctx.profileId },
              data: { historyClearedTs: BigInt(effectiveClearedTs) },
            });
            await tx.catcastSyncHistory.deleteMany({
              where: {
                profileId: ctx.profileId,
                ts: { lte: BigInt(effectiveClearedTs) },
              },
            });
          }
        }

        if (dto.history && dto.history.length > 0) {
          await this.mergeHistoryBatch(
            tx,
            ctx.profileId,
            dto.history,
            effectiveClearedTs,
            serverNow,
            clampTs
          );
        }

        if (dto.favorites && dto.favorites.length > 0) {
          await this.mergeFavoritesBatch(tx, ctx.profileId, dto.favorites, serverNow, clampTs);
        }

        if (dto.searchHistory) {
          const incomingUpdatedAt = clampTs(dto.searchHistory.updatedAt);
          if (incomingUpdatedAt > Number(profile.searchUpdatedAt)) {
            const cleanQueries = dto.searchHistory.queries
              .map(q => q.trim())
              .filter(q => q.length >= CATCAST_SYNC_CONSTANTS.SEARCH_QUERY_MIN_LENGTH)
              .slice(0, CATCAST_SYNC_CONSTANTS.SEARCH_QUERIES_LIMIT);

            await tx.catcastProfile.update({
              where: { id: ctx.profileId },
              data: {
                searchQueries: cleanQueries,
                searchUpdatedAt: BigInt(incomingUpdatedAt),
              },
            });
          }
        }

        if (
          dto.settings &&
          dto.settings.data &&
          typeof dto.settings.data === 'object' &&
          !Array.isArray(dto.settings.data)
        ) {
          const incomingSettingsTs = clampTs(this.parseNonNegativeInt(dto.settings.updatedAt, 0));
          if (incomingSettingsTs > Number(profile.settingsUpdatedAt)) {
            const cleanSettings = this.sanitizeSettingsData(dto.settings.data);
            await tx.catcastProfile.update({
              where: { id: ctx.profileId },
              data: {
                settings: cleanSettings as Prisma.InputJsonValue,
                settingsUpdatedAt: BigInt(incomingSettingsTs),
              },
            });
          }
        }

        return { serverTs: serverNow };
      },
      { maxWait: 5000, timeout: 15000 }
    );
  }

  private async mergeHistoryBatch(
    tx: any,
    profileId: string,
    items: SyncHistoryItemDto[],
    effectiveClearedTs: number,
    serverNow: number,
    clampTs: (ts: number) => number
  ): Promise<void> {
    const validItems = items
      .filter(item => item && typeof item.mediaKey === 'string' && item.mediaKey.trim() !== '')
      .map(item => {
        const clampedTs = clampTs(this.parseNonNegativeInt(item.ts, 0));
        const rawDeletedAt =
          item.deletedAt !== undefined && item.deletedAt !== null
            ? this.parseNonNegativeInt(item.deletedAt, 0)
            : 0;
        const clampedDeletedAt = rawDeletedAt > 0 ? clampTs(rawDeletedAt) : null;
        return {
          ...item,
          mediaKey: item.mediaKey.trim().slice(0, 256),
          url: this.clampStr(item.url, 512),
          canonicalId: this.clampStr(item.canonicalId, 128),
          title: this.clampStr(item.title, 512),
          orig: this.clampStr(item.orig, 512),
          poster: this.clampStr(item.poster, 1024),
          season: this.parseOptionalInt(item.season, 0, 10000),
          episode: this.parseOptionalInt(item.episode, 0, 100000),
          episodeName: this.clampStr(item.episodeName, 256),
          currentTime:
            item.currentTime !== undefined
              ? this.parseNonNegativeInt(item.currentTime, 0)
              : undefined,
          duration:
            item.duration !== undefined ? this.parseNonNegativeInt(item.duration, 0) : undefined,
          completed: item.completed !== undefined ? Boolean(item.completed) : undefined,
          voice: this.clampStr(item.voice, 256),
          providers: this.sanitizeProviders(item.providers),
          year: this.sanitizeMetaScalar(item.year, 16),
          type: this.sanitizeMetaScalar(item.type, 32),
          imdb: this.sanitizeMetaScalar(item.imdb, 32),
          clampedTs,
          clampedDeletedAt,
          sanitizedWatched: this.sanitizeWatchedEpisodes(item.watchedEpisodes, clampTs),
        };
      })
      .filter(item => Math.max(item.clampedTs, item.clampedDeletedAt ?? 0) > effectiveClearedTs);

    if (validItems.length === 0) return;

    const mediaKeys = validItems.map(i => i.mediaKey);
    const existingRows = await tx.catcastSyncHistory.findMany({
      where: { profileId, mediaKey: { in: mediaKeys } },
    });
    const existingMap = new Map<string, any>(existingRows.map((r: any) => [r.mediaKey, r]));
    const toCreate = new Map<string, any>();
    const toUpdate = new Map<number, any>();

    for (const item of validItems) {
      const incomingIsDelete =
        item.clampedDeletedAt !== null && item.clampedDeletedAt >= item.clampedTs;
      const incomingActionTs = Math.max(item.clampedTs, item.clampedDeletedAt ?? 0);

      const existing = existingMap.get(item.mediaKey);
      if (!existing) {
        const pendingCreate = toCreate.get(item.mediaKey);
        if (!pendingCreate) {
          toCreate.set(item.mediaKey, {
            profileId,
            mediaKey: item.mediaKey,
            url: item.url ?? '',
            canonicalId: item.canonicalId ?? '',
            title: item.title ?? '',
            orig: item.orig ?? '',
            poster: item.poster ?? '',
            season: item.season ?? null,
            episode: item.episode ?? null,
            episodeName: item.episodeName ?? '',
            currentTime: item.currentTime ?? 0,
            duration: item.duration ?? 0,
            completed: item.completed ?? false,
            watchedEpisodes: item.sanitizedWatched,
            voice: item.voice ?? '',
            ...(item.providers !== undefined
              ? { providers: this.toNullableJsonInput(item.providers) }
              : {}),
            year: item.year ?? null,
            type: item.type ?? null,
            imdb: item.imdb ?? null,
            ts: BigInt(item.clampedTs),
            deletedAt: incomingIsDelete ? BigInt(item.clampedDeletedAt!) : null,
            updatedOnServerAt: BigInt(serverNow),
          });
        } else {
          const { merged } = this.mergeWatchedEpisodes(
            pendingCreate.watchedEpisodes,
            item.sanitizedWatched
          );
          const pendingActionTs = Math.max(
            Number(pendingCreate.ts),
            pendingCreate.deletedAt ? Number(pendingCreate.deletedAt) : 0
          );
          if (incomingActionTs > pendingActionTs) {
            toCreate.set(item.mediaKey, {
              ...pendingCreate,
              url: item.url ?? pendingCreate.url,
              canonicalId: item.canonicalId ?? pendingCreate.canonicalId,
              title: item.title ?? pendingCreate.title,
              orig: item.orig ?? pendingCreate.orig,
              poster: item.poster ?? pendingCreate.poster,
              season: item.season !== undefined ? item.season : pendingCreate.season,
              episode: item.episode !== undefined ? item.episode : pendingCreate.episode,
              episodeName: item.episodeName ?? pendingCreate.episodeName,
              currentTime: item.currentTime ?? pendingCreate.currentTime,
              duration: item.duration ?? pendingCreate.duration,
              completed: item.completed ?? pendingCreate.completed,
              voice: item.voice ?? pendingCreate.voice,
              ...(item.providers !== undefined
                ? { providers: this.toNullableJsonInput(item.providers) }
                : {}),
              year: item.year !== undefined ? item.year : pendingCreate.year,
              type: item.type !== undefined ? item.type : pendingCreate.type,
              imdb: item.imdb !== undefined ? item.imdb : pendingCreate.imdb,
              ts: BigInt(
                incomingIsDelete
                  ? Math.max(item.clampedTs, Number(pendingCreate.ts))
                  : item.clampedTs
              ),
              deletedAt: incomingIsDelete ? BigInt(item.clampedDeletedAt!) : null,
              watchedEpisodes: merged,
            });
          } else if (!pendingCreate.deletedAt) {
            pendingCreate.watchedEpisodes = merged;
          }
        }
        continue;
      }

      const existingTs = Number(existing.ts);
      const existingDeletedAt =
        existing.deletedAt !== null && existing.deletedAt !== undefined
          ? Number(existing.deletedAt)
          : null;

      const isDelete =
        incomingIsDelete &&
        item.clampedDeletedAt! >= existingTs &&
        (existingDeletedAt === null || item.clampedDeletedAt! > existingDeletedAt);
      const isRewatchAfterDelete =
        existingDeletedAt !== null && !incomingIsDelete && item.clampedTs > existingDeletedAt;
      const isNormalUpdate =
        existingDeletedAt === null && !incomingIsDelete && item.clampedTs > existingTs;
      const isNewer = isDelete || isRewatchAfterDelete || isNormalUpdate;

      const { merged: mergedWatched, changed: watchedChanged } = this.mergeWatchedEpisodes(
        existing.watchedEpisodes,
        item.sanitizedWatched
      );

      // Do not revive or mutate a deleted entry with stale episode-map merges
      if (!isNewer && (existingDeletedAt !== null || !watchedChanged)) {
        continue;
      }

      const nextDeletedAt = isDelete ? BigInt(item.clampedDeletedAt!) : null;
      const nextData = isNewer
        ? {
            url: item.url ?? existing.url,
            canonicalId: item.canonicalId ?? existing.canonicalId,
            title: item.title ?? existing.title,
            orig: item.orig ?? existing.orig,
            poster: item.poster ?? existing.poster,
            season: item.season !== undefined ? item.season : existing.season,
            episode: item.episode !== undefined ? item.episode : existing.episode,
            episodeName: item.episodeName ?? existing.episodeName,
            currentTime: item.currentTime ?? existing.currentTime,
            duration: item.duration ?? existing.duration,
            completed: item.completed ?? existing.completed,
            voice: item.voice ?? existing.voice,
            ...(item.providers !== undefined
              ? { providers: this.toNullableJsonInput(item.providers) }
              : {}),
            year: item.year !== undefined ? item.year : existing.year,
            type: item.type !== undefined ? item.type : existing.type,
            imdb: item.imdb !== undefined ? item.imdb : existing.imdb,
            ts: BigInt(isDelete ? Math.max(item.clampedTs, existingTs) : item.clampedTs),
            deletedAt: nextDeletedAt,
            watchedEpisodes: mergedWatched,
          }
        : {
            watchedEpisodes: mergedWatched,
          };

      // Idempotency check: only bump updatedOnServerAt if something actually changed
      const prevComparable = {
        url: existing.url,
        canonicalId: existing.canonicalId,
        title: existing.title,
        orig: existing.orig,
        poster: existing.poster,
        season: existing.season,
        episode: existing.episode,
        episodeName: existing.episodeName,
        currentTime: existing.currentTime,
        duration: existing.duration,
        completed: existing.completed,
        voice: existing.voice,
        providers: existing.providers ?? null,
        year: existing.year ?? null,
        type: existing.type ?? null,
        imdb: existing.imdb ?? null,
        ts: existingTs,
        deletedAt: existingDeletedAt,
        watchedEpisodes: existing.watchedEpisodes,
      };
      const nextComparable = {
        ...prevComparable,
        ...nextData,
        providers: item.providers !== undefined ? item.providers : (existing.providers ?? null),
        ts: isNewer
          ? isDelete
            ? Math.max(item.clampedTs, existingTs)
            : item.clampedTs
          : existingTs,
        deletedAt: isNewer
          ? nextDeletedAt !== null
            ? Number(nextDeletedAt)
            : null
          : existingDeletedAt,
      };

      if (this.hashObject(prevComparable) === this.hashObject(nextComparable)) {
        continue;
      }

      const updatePayload = {
        ...nextData,
        updatedOnServerAt: BigInt(serverNow),
      };
      existingMap.set(item.mediaKey, { ...existing, ...updatePayload });
      toUpdate.set(existing.id, updatePayload);
    }

    if (toCreate.size > 0) {
      await tx.catcastSyncHistory.createMany({
        data: Array.from(toCreate.values()),
        skipDuplicates: true,
      });
    }

    if (toUpdate.size > 0) {
      await Promise.all(
        Array.from(toUpdate.entries()).map(([id, data]) =>
          tx.catcastSyncHistory.update({ where: { id }, data })
        )
      );
    }

    // Trim active history to max 200 newest items
    const overflow = await tx.catcastSyncHistory.findMany({
      where: { profileId, deletedAt: null },
      orderBy: [{ ts: 'desc' }, { id: 'desc' }],
      skip: CATCAST_SYNC_CONSTANTS.HISTORY_LIMIT,
      select: { id: true },
    });

    if (overflow.length > 0) {
      await tx.catcastSyncHistory.deleteMany({
        where: { id: { in: overflow.map((o: any) => o.id) } },
      });
    }
  }

  private async mergeFavoritesBatch(
    tx: any,
    profileId: string,
    items: SyncFavoriteItemDto[],
    serverNow: number,
    clampTs: (ts: number) => number
  ): Promise<void> {
    const mediaKeys = items.map(i => i.mediaKey);
    const existingRows = await tx.catcastSyncFavorite.findMany({
      where: { profileId, mediaKey: { in: mediaKeys } },
    });
    const existingMap = new Map<string, any>(existingRows.map((r: any) => [r.mediaKey, r]));
    const toCreate = new Map<string, any>();
    const toUpdate = new Map<number, any>();

    for (const item of items) {
      const clampedTs = clampTs(item.ts);
      const clampedDeletedAt =
        item.deletedAt !== undefined && item.deletedAt !== null ? clampTs(item.deletedAt) : null;
      const incomingActionTs = Math.max(clampedTs, clampedDeletedAt ?? 0);
      const providers = this.sanitizeProviders(item.providers);
      const year = this.sanitizeMetaScalar(item.year, 16);
      const type = this.sanitizeMetaScalar(item.type, 32);
      const imdb = this.sanitizeMetaScalar(item.imdb, 32);

      const existing = existingMap.get(item.mediaKey);
      if (!existing) {
        const pendingCreate = toCreate.get(item.mediaKey);
        const pendingActionTs = pendingCreate
          ? Math.max(
              Number(pendingCreate.ts),
              pendingCreate.deletedAt ? Number(pendingCreate.deletedAt) : 0
            )
          : -1;
        if (incomingActionTs > pendingActionTs) {
          toCreate.set(item.mediaKey, {
            profileId,
            mediaKey: item.mediaKey,
            url: item.url ?? '',
            canonicalId: item.canonicalId ?? '',
            title: item.title ?? '',
            orig: item.orig ?? '',
            poster: item.poster ?? '',
            ...(providers !== undefined ? { providers: this.toNullableJsonInput(providers) } : {}),
            year: year ?? null,
            type: type ?? null,
            imdb: imdb ?? null,
            ts: BigInt(clampedTs),
            deletedAt: clampedDeletedAt !== null ? BigInt(clampedDeletedAt) : null,
            updatedOnServerAt: BigInt(serverNow),
          });
        }
        continue;
      }

      const existingActionTs = Math.max(
        Number(existing.ts),
        existing.deletedAt ? Number(existing.deletedAt) : 0
      );

      if (incomingActionTs <= existingActionTs) {
        continue;
      }

      const updatePayload = {
        url: item.url ?? existing.url,
        canonicalId: item.canonicalId ?? existing.canonicalId,
        title: item.title ?? existing.title,
        orig: item.orig ?? existing.orig,
        poster: item.poster ?? existing.poster,
        ...(providers !== undefined ? { providers: this.toNullableJsonInput(providers) } : {}),
        year: year !== undefined ? year : existing.year,
        type: type !== undefined ? type : existing.type,
        imdb: imdb !== undefined ? imdb : existing.imdb,
        ts: BigInt(clampedTs),
        deletedAt: clampedDeletedAt !== null ? BigInt(clampedDeletedAt) : null,
        updatedOnServerAt: BigInt(serverNow),
      };
      existingMap.set(item.mediaKey, { ...existing, ...updatePayload });
      toUpdate.set(existing.id, updatePayload);
    }

    if (toCreate.size > 0) {
      await tx.catcastSyncFavorite.createMany({
        data: Array.from(toCreate.values()),
        skipDuplicates: true,
      });
    }

    if (toUpdate.size > 0) {
      await Promise.all(
        Array.from(toUpdate.entries()).map(([id, data]) =>
          tx.catcastSyncFavorite.update({ where: { id }, data })
        )
      );
    }

    // Trim active favorites to max 500 newest
    const overflow = await tx.catcastSyncFavorite.findMany({
      where: { profileId, deletedAt: null },
      orderBy: [{ ts: 'desc' }, { id: 'desc' }],
      skip: CATCAST_SYNC_CONSTANTS.FAVORITES_LIMIT,
      select: { id: true },
    });

    if (overflow.length > 0) {
      await tx.catcastSyncFavorite.deleteMany({
        where: { id: { in: overflow.map((o: any) => o.id) } },
      });
    }
  }

  async pull(ctx: CatcastSyncContext, sinceRaw?: string, meta?: RequestDeviceMetadata) {
    this.syncDeviceMetadataInBackground(ctx, meta);
    const sinceNum = sinceRaw ? Number(sinceRaw) : 0;
    const since = Number.isFinite(sinceNum) && sinceNum > 0 ? Math.trunc(sinceNum) : 0;

    const [profile, historyRows, favoriteRows] = await Promise.all([
      this.prisma.catcastProfile.findUnique({
        where: { id: ctx.profileId },
      }),
      this.prisma.catcastSyncHistory.findMany({
        where: {
          profileId: ctx.profileId,
          ...(since > 0 ? { updatedOnServerAt: { gt: BigInt(since) } } : { deletedAt: null }),
        },
        orderBy: { ts: 'desc' },
      }),
      this.prisma.catcastSyncFavorite.findMany({
        where: {
          profileId: ctx.profileId,
          ...(since > 0 ? { updatedOnServerAt: { gt: BigInt(since) } } : { deletedAt: null }),
        },
        orderBy: { ts: 'desc' },
      }),
    ]);

    if (!profile) {
      throw new NotFoundException('Sync profile not found');
    }

    let maxUpdated = since;
    for (const h of historyRows) {
      const u = Number(h.updatedOnServerAt);
      if (u > maxUpdated) maxUpdated = u;
    }
    for (const f of favoriteRows) {
      const u = Number(f.updatedOnServerAt);
      if (u > maxUpdated) maxUpdated = u;
    }

    const searchUpdatedAt = Number(profile.searchUpdatedAt);
    const includeSearch = since === 0 || searchUpdatedAt > since;

    const settingsUpdatedAt = Number(profile.settingsUpdatedAt ?? 0);
    const includeSettings = since === 0 || settingsUpdatedAt > since;
    if (settingsUpdatedAt > maxUpdated) maxUpdated = settingsUpdatedAt;

    return {
      serverTs: maxUpdated,
      historyClearedTs: Number(profile.historyClearedTs),
      history: historyRows.map(h => ({
        mediaKey: h.mediaKey,
        url: h.url,
        canonicalId: h.canonicalId,
        title: h.title,
        orig: h.orig,
        poster: h.poster,
        season: h.season,
        episode: h.episode,
        episodeName: h.episodeName,
        currentTime: h.currentTime,
        duration: h.duration,
        completed: h.completed,
        watchedEpisodes: h.watchedEpisodes,
        voice: h.voice,
        providers: h.providers ?? null,
        year: h.year ?? null,
        type: h.type ?? null,
        imdb: h.imdb ?? null,
        ts: Number(h.ts),
        deletedAt: h.deletedAt !== null && h.deletedAt !== undefined ? Number(h.deletedAt) : null,
      })),
      favorites: favoriteRows.map(f => ({
        mediaKey: f.mediaKey,
        url: f.url,
        canonicalId: f.canonicalId,
        title: f.title,
        orig: f.orig,
        poster: f.poster,
        providers: f.providers ?? null,
        year: f.year ?? null,
        type: f.type ?? null,
        imdb: f.imdb ?? null,
        ts: Number(f.ts),
        deletedAt: f.deletedAt !== null ? Number(f.deletedAt) : null,
      })),
      ...(includeSearch
        ? {
            searchHistory: {
              queries: Array.isArray(profile.searchQueries) ? profile.searchQueries : [],
              updatedAt: searchUpdatedAt,
            },
          }
        : {}),
      ...(includeSettings
        ? {
            settings: {
              data:
                profile.settings &&
                typeof profile.settings === 'object' &&
                !Array.isArray(profile.settings)
                  ? profile.settings
                  : {},
              updatedAt: settingsUpdatedAt,
            },
          }
        : {}),
    };
  }

  async cleanupExpiredData() {
    const now = Date.now();
    const tombstoneCutoff = BigInt(
      now - CATCAST_SYNC_CONSTANTS.TOMBSTONE_RETENTION_DAYS * 24 * 60 * 60 * 1000
    );
    const orphanCutoff = new Date(
      now - CATCAST_SYNC_CONSTANTS.ORPHAN_PROFILE_RETENTION_DAYS * 24 * 60 * 60 * 1000
    );

    const [deletedFavoriteTombstones, deletedHistoryTombstones] = await Promise.all([
      this.prisma.catcastSyncFavorite.deleteMany({
        where: {
          deletedAt: { not: null, lt: tombstoneCutoff },
        },
      }),
      this.prisma.catcastSyncHistory.deleteMany({
        where: {
          deletedAt: { not: null, lt: tombstoneCutoff },
        },
      }),
    ]);

    const deletedOrphanProfiles = await this.prisma.catcastProfile.deleteMany({
      where: {
        devices: { none: {} },
        updatedAt: { lt: orphanCutoff },
      },
    });

    return {
      deletedTombstones: deletedFavoriteTombstones.count + deletedHistoryTombstones.count,
      deletedOrphanProfiles: deletedOrphanProfiles.count,
    };
  }
}
