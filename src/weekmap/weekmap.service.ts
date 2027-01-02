import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, WeekmapBoard, WeekmapEntry, WeekmapScope, WeekmapStatus } from '@prisma/client';
import { PrismaService } from '../models/prisma/prisma.service';
import { generateBoardKey, hashPin, verifyPin } from './utils/weekmap-pin.util';
import {
  getIsoWeeksInYear,
  validateBoardKey,
  validateCreateBoardBody,
  validateEntryId,
  validateUpdateBoardBody,
  validateUpsertEntryBody,
  validateVerifyPinInput,
  validateYearParam,
} from './utils/weekmap-validation.util';

const MAX_KEY_GENERATION_ATTEMPTS = 10;

const EXAMPLE_ENTRIES: ReadonlyArray<{
  weekNumber: number;
  scope: WeekmapScope;
  title: string;
  category: string;
  location: string;
  status: WeekmapStatus;
  notes: string;
}> = [
  {
    weekNumber: 4,
    scope: WeekmapScope.WEEKEND,
    title: 'Басейн і сауна',
    category: 'pool',
    location: 'Міський басейн',
    status: WeekmapStatus.DONE,
    notes: 'Абонемент на ранок суботи',
  },
  {
    weekNumber: 11,
    scope: WeekmapScope.WEEKEND,
    title: 'Поїздка вихідного дня',
    category: 'trip',
    location: 'Львів',
    status: WeekmapStatus.PLANNED,
    notes: 'Прогулянка центром і кава',
  },
  {
    weekNumber: 19,
    scope: WeekmapScope.WEEK,
    title: 'Похід у Карпати',
    category: 'hike',
    location: 'Чорногірський хребет',
    status: WeekmapStatus.PLANNED,
    notes: 'Перевірити спальники та дощовики',
  },
  {
    weekNumber: 26,
    scope: WeekmapScope.WEEKEND,
    title: 'Велопрогулянка та пікнік',
    category: 'sport',
    location: 'Лісовий парк',
    status: WeekmapStatus.IDEA,
    notes: 'Взяти термос і плед',
  },
  {
    weekNumber: 32,
    scope: WeekmapScope.WEEK,
    title: 'Сімейна відпустка',
    category: 'family',
    location: 'Закарпаття',
    status: WeekmapStatus.IDEA,
    notes: 'Будиночок біля річки',
  },
  {
    weekNumber: 40,
    scope: WeekmapScope.WEEKEND,
    title: 'Концерт або фестиваль',
    category: 'event',
    location: 'Центр міста',
    status: WeekmapStatus.IDEA,
    notes: 'Перевірити афішу за місяць',
  },
];

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'P2002'
  );
}

function toBoardResponse(board: WeekmapBoard) {
  return {
    key: board.key,
    title: board.title,
    defaultYear: board.defaultYear,
    hasPin: board.pinHash !== null,
    settings: board.settings,
    createdAt: board.createdAt.toISOString(),
    updatedAt: board.updatedAt.toISOString(),
  };
}

function toEntryResponse(entry: WeekmapEntry) {
  return {
    id: entry.id,
    year: entry.year,
    weekNumber: entry.weekNumber,
    scope: entry.scope,
    title: entry.title,
    location: entry.location,
    notes: entry.notes,
    category: entry.category,
    color: entry.color,
    status: entry.status,
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
  };
}

@Injectable()
export class WeekmapService {
  constructor(private readonly prisma: PrismaService) {}

  private async findBoardOrThrow(key: string): Promise<WeekmapBoard> {
    const board = await this.prisma.weekmapBoard.findUnique({ where: { key } });
    if (!board) {
      throw new NotFoundException('Weekmap board not found');
    }
    return board;
  }

  private ensurePinAccess(board: WeekmapBoard, pinHeader?: string): void {
    if (!board.pinHash) {
      return;
    }

    const trimmedPin = typeof pinHeader === 'string' ? pinHeader.trim() : '';
    if (!trimmedPin) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Board is protected by PIN code',
        isPinRequired: true,
      });
    }

    if (!verifyPin(trimmedPin, board.pinHash)) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Invalid PIN code',
        isPinRequired: true,
      });
    }
  }

  async createBoard(body: unknown) {
    const input = validateCreateBoardBody(body);
    const pinHash = input.pin === null ? null : hashPin(input.pin);

    for (let attempt = 0; attempt < MAX_KEY_GENERATION_ATTEMPTS; attempt++) {
      const key = generateBoardKey();
      try {
        if (input.seedExamples) {
          const { board, entries } = await this.prisma.$transaction(async tx => {
            const createdBoard = await tx.weekmapBoard.create({
              data: {
                key,
                title: input.title,
                defaultYear: input.defaultYear,
                pinHash,
                settings: input.settings,
              },
            });

            await tx.weekmapEntry.createMany({
              data: EXAMPLE_ENTRIES.map(example => ({
                boardId: createdBoard.id,
                year: input.defaultYear,
                weekNumber: example.weekNumber,
                scope: example.scope,
                title: example.title,
                category: example.category,
                location: example.location,
                status: example.status,
                notes: example.notes,
              })),
            });

            const seededEntries = await tx.weekmapEntry.findMany({
              where: { boardId: createdBoard.id },
              orderBy: [{ weekNumber: 'asc' }, { scope: 'asc' }],
            });

            return { board: createdBoard, entries: seededEntries };
          });

          return {
            board: toBoardResponse(board),
            entries: entries.map(toEntryResponse),
          };
        }

        const board = await this.prisma.weekmapBoard.create({
          data: {
            key,
            title: input.title,
            defaultYear: input.defaultYear,
            pinHash,
            settings: input.settings,
          },
        });

        return {
          board: toBoardResponse(board),
          entries: [],
        };
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          continue;
        }
        throw error;
      }
    }

    throw new ConflictException('Could not generate a unique board key');
  }

  async getBoard(rawKey: string, rawYear?: unknown, pinHeader?: string) {
    const key = validateBoardKey(rawKey);
    const parsedYear = validateYearParam(rawYear);
    const board = await this.findBoardOrThrow(key);
    this.ensurePinAccess(board, pinHeader);

    const year = parsedYear ?? board.defaultYear;
    const entries = await this.prisma.weekmapEntry.findMany({
      where: { boardId: board.id, year },
      orderBy: [{ weekNumber: 'asc' }, { scope: 'asc' }],
    });

    return {
      board: toBoardResponse(board),
      year,
      weeksInYear: getIsoWeeksInYear(year),
      entries: entries.map(toEntryResponse),
    };
  }

  async updateBoard(rawKey: string, body: unknown, pinHeader?: string) {
    const key = validateBoardKey(rawKey);
    const input = validateUpdateBoardBody(body);
    const board = await this.findBoardOrThrow(key);
    this.ensurePinAccess(board, pinHeader);

    const data: Prisma.WeekmapBoardUpdateInput = {};
    if (input.title !== undefined) {
      data.title = input.title;
    }
    if (input.defaultYear !== undefined) {
      data.defaultYear = input.defaultYear;
    }
    if (input.settings !== undefined) {
      data.settings = input.settings;
    }
    if (input.pin !== undefined) {
      data.pinHash = input.pin === null ? null : hashPin(input.pin);
    }

    const updated = await this.prisma.weekmapBoard.update({
      where: { id: board.id },
      data,
    });

    return { board: toBoardResponse(updated) };
  }

  async verifyBoardPin(rawKey: string, body: unknown, pinHeader?: string) {
    const key = validateBoardKey(rawKey);
    const { pin } = validateVerifyPinInput(body, pinHeader);
    const board = await this.findBoardOrThrow(key);

    if (!board.pinHash) {
      return { valid: true, hasPin: false };
    }

    if (!pin || !verifyPin(pin, board.pinHash)) {
      throw new UnauthorizedException({
        statusCode: 401,
        message: 'Invalid PIN code',
        isPinRequired: true,
      });
    }

    return { valid: true, hasPin: true };
  }

  async upsertEntry(rawKey: string, body: unknown, pinHeader?: string) {
    const key = validateBoardKey(rawKey);
    const input = validateUpsertEntryBody(body);
    const board = await this.findBoardOrThrow(key);
    this.ensurePinAccess(board, pinHeader);

    const updateData: Prisma.WeekmapEntryUpdateInput = {
      title: input.title,
    };

    if ('location' in input) {
      updateData.location = input.location;
    }
    if ('notes' in input) {
      updateData.notes = input.notes;
    }
    if ('category' in input) {
      updateData.category = input.category;
    }
    if ('color' in input) {
      updateData.color = input.color;
    }
    if ('status' in input) {
      updateData.status = input.status;
    }

    const entry = await this.prisma.weekmapEntry.upsert({
      where: {
        boardId_year_weekNumber_scope: {
          boardId: board.id,
          year: input.year,
          weekNumber: input.weekNumber,
          scope: input.scope,
        },
      },
      create: {
        boardId: board.id,
        year: input.year,
        weekNumber: input.weekNumber,
        scope: input.scope,
        title: input.title,
        location: input.location ?? null,
        notes: input.notes ?? null,
        category: input.category ?? null,
        color: input.color ?? null,
        status: input.status ?? WeekmapStatus.PLANNED,
      },
      update: updateData,
    });

    return { entry: toEntryResponse(entry) };
  }

  async deleteEntry(rawKey: string, rawEntryId: string, pinHeader?: string) {
    const key = validateBoardKey(rawKey);
    const entryId = validateEntryId(rawEntryId);
    const board = await this.findBoardOrThrow(key);
    this.ensurePinAccess(board, pinHeader);

    const result = await this.prisma.weekmapEntry.deleteMany({
      where: {
        id: entryId,
        boardId: board.id,
      },
    });

    if (result.count === 0) {
      throw new NotFoundException('Weekmap entry not found');
    }

    return {
      success: true,
      deletedId: entryId,
    };
  }
}
