import { ConflictException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { WeekmapBoard, WeekmapEntry, WeekmapScope, WeekmapStatus } from '@prisma/client';
import { PrismaService } from '../models/prisma/prisma.service';
import { hashPin, verifyPin } from './utils/weekmap-pin.util';
import { WeekmapService } from './weekmap.service';

describe('WeekmapService', () => {
  let service: WeekmapService;
  let prisma: {
    $transaction: jest.Mock;
    weekmapBoard: {
      create: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
    };
    weekmapEntry: {
      createMany: jest.Mock;
      findMany: jest.Mock;
      upsert: jest.Mock;
      deleteMany: jest.Mock;
    };
  };

  const now = new Date('2026-01-02T12:00:00.000Z');

  const makeBoard = (overrides: Partial<WeekmapBoard> = {}): WeekmapBoard => ({
    id: 'board_internal_id',
    key: 'abcd1234ef56',
    title: 'My 2026 Plan',
    pinHash: null,
    defaultYear: 2026,
    settings: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });

  const makeEntry = (overrides: Partial<WeekmapEntry> = {}): WeekmapEntry => ({
    id: 'entry_1',
    boardId: 'board_internal_id',
    year: 2026,
    weekNumber: 4,
    scope: WeekmapScope.WEEKEND,
    title: 'Pool & Sauna',
    location: 'City Pool',
    notes: 'Morning pass',
    category: 'pool',
    color: 'blue',
    status: WeekmapStatus.DONE,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn(),
      weekmapBoard: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      weekmapEntry: {
        createMany: jest.fn(),
        findMany: jest.fn(),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [WeekmapService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get<WeekmapService>(WeekmapService);
  });

  describe('createBoard', () => {
    it('creates a public board without exposing id or pinHash', async () => {
      const created = makeBoard();
      prisma.weekmapBoard.create.mockResolvedValue(created);

      const result = await service.createBoard({
        title: 'My 2026 Plan',
        defaultYear: 2026,
      });

      expect(prisma.weekmapBoard.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          key: expect.stringMatching(/^[a-z0-9]{12}$/),
          title: 'My 2026 Plan',
          defaultYear: 2026,
          pinHash: null,
          settings: {},
        }),
      });
      expect(result).toEqual({
        board: {
          key: 'abcd1234ef56',
          title: 'My 2026 Plan',
          defaultYear: 2026,
          hasPin: false,
          settings: {},
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
        entries: [],
      });
      expect('id' in result.board).toBe(false);
      expect('pinHash' in result.board).toBe(false);
    });

    it('hashes PIN when creating a protected board', async () => {
      prisma.weekmapBoard.create.mockImplementation(async ({ data }) =>
        makeBoard({ key: data.key, pinHash: data.pinHash })
      );

      const result = await service.createBoard({
        title: 'Private',
        defaultYear: 2026,
        pin: '4321',
      });

      const savedPinHash = prisma.weekmapBoard.create.mock.calls[0][0].data.pinHash;
      expect(verifyPin('4321', savedPinHash)).toBe(true);
      expect(result.board.hasPin).toBe(true);
      expect('pinHash' in result.board).toBe(false);
    });

    it('seeds 6 Ukrainian examples inside a transaction when seedExamples is true', async () => {
      const txBoardCreate = jest.fn().mockResolvedValue(makeBoard());
      const txEntryCreateMany = jest.fn().mockResolvedValue({ count: 6 });
      const seededRows = [
        makeEntry({
          id: 'e1',
          weekNumber: 4,
          scope: WeekmapScope.WEEKEND,
          title: 'Басейн і сауна',
        }),
        makeEntry({
          id: 'e2',
          weekNumber: 11,
          scope: WeekmapScope.WEEKEND,
          title: 'Поїздка вихідного дня',
        }),
      ];
      const txEntryFindMany = jest.fn().mockResolvedValue(seededRows);

      prisma.$transaction.mockImplementation(async callback =>
        callback({
          weekmapBoard: { create: txBoardCreate },
          weekmapEntry: { createMany: txEntryCreateMany, findMany: txEntryFindMany },
        })
      );

      const result = await service.createBoard({
        title: 'Seeded',
        defaultYear: 2026,
        seedExamples: true,
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const createManyArgs = txEntryCreateMany.mock.calls[0][0];
      expect(createManyArgs.data).toHaveLength(6);
      expect(createManyArgs.data.map(e => e.weekNumber)).toEqual([4, 11, 19, 26, 32, 40]);
      expect(createManyArgs.data[0].title).toBe('Басейн і сауна');
      expect(createManyArgs.data[5].title).toBe('Концерт або фестиваль');
      expect(txEntryFindMany).toHaveBeenCalledWith({
        where: { boardId: 'board_internal_id' },
        orderBy: [{ weekNumber: 'asc' }, { scope: 'asc' }],
      });
      expect(result.entries).toHaveLength(2);
    });

    it('retries on P2002 key collision and succeeds on subsequent attempt', async () => {
      prisma.weekmapBoard.create
        .mockRejectedValueOnce({ code: 'P2002' })
        .mockResolvedValueOnce(makeBoard({ key: 'unique123456' }));

      const result = await service.createBoard({ title: 'Retry Board', defaultYear: 2026 });
      expect(prisma.weekmapBoard.create).toHaveBeenCalledTimes(2);
      expect(result.board.key).toBe('unique123456');
    });

    it('throws ConflictException after exhausting 10 key collision retries', async () => {
      prisma.weekmapBoard.create.mockRejectedValue({ code: 'P2002' });

      await expect(service.createBoard({ title: 'Unlucky' })).rejects.toThrow(ConflictException);
      expect(prisma.weekmapBoard.create).toHaveBeenCalledTimes(10);
    });

    it('rethrows non-P2002 database errors', async () => {
      prisma.weekmapBoard.create.mockRejectedValue(new Error('DB down'));

      await expect(service.createBoard({ title: 'Err' })).rejects.toThrow('DB down');
    });
  });

  describe('getBoard', () => {
    it('returns board, requested year, weeksInYear, and entries', async () => {
      const board = makeBoard({ defaultYear: 2025 });
      prisma.weekmapBoard.findUnique.mockResolvedValue(board);
      prisma.weekmapEntry.findMany.mockResolvedValue([makeEntry({ year: 2026 })]);

      const result = await service.getBoard('ABCD1234EF56', '2026');

      expect(prisma.weekmapBoard.findUnique).toHaveBeenCalledWith({
        where: { key: 'abcd1234ef56' },
      });
      expect(prisma.weekmapEntry.findMany).toHaveBeenCalledWith({
        where: { boardId: 'board_internal_id', year: 2026 },
        orderBy: [{ weekNumber: 'asc' }, { scope: 'asc' }],
      });
      expect(result.year).toBe(2026);
      expect(result.weeksInYear).toBe(53);
      expect(result.entries).toHaveLength(1);
    });

    it('uses board.defaultYear when year query param is omitted', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard({ defaultYear: 2025 }));
      prisma.weekmapEntry.findMany.mockResolvedValue([]);

      const result = await service.getBoard('abcd1234ef56');

      expect(result.year).toBe(2025);
      expect(result.weeksInYear).toBe(52);
    });

    it('throws NotFoundException when board does not exist', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(null);

      await expect(service.getBoard('abcd1234ef56')).rejects.toThrow(NotFoundException);
    });

    it('requires PIN before returning board details or querying entries', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard({ pinHash: hashPin('5678') }));

      await expect(service.getBoard('abcd1234ef56')).rejects.toMatchObject({
        response: {
          statusCode: 401,
          message: 'Board is protected by PIN code',
          isPinRequired: true,
        },
      });
      expect(prisma.weekmapEntry.findMany).not.toHaveBeenCalled();

      await expect(service.getBoard('abcd1234ef56', undefined, 'wrong')).rejects.toThrow(
        UnauthorizedException
      );
      expect(prisma.weekmapEntry.findMany).not.toHaveBeenCalled();

      prisma.weekmapEntry.findMany.mockResolvedValue([]);
      const unlocked = await service.getBoard('abcd1234ef56', undefined, '5678');
      expect(unlocked.board.hasPin).toBe(true);
      expect('pinHash' in unlocked.board).toBe(false);
    });
  });

  describe('updateBoard', () => {
    it('updates provided fields and keeps omitted fields untouched', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard({ pinHash: hashPin('1111') }));
      prisma.weekmapBoard.update.mockResolvedValue(
        makeBoard({ title: 'Renamed', defaultYear: 2027, settings: { view: 'compact' } })
      );

      const result = await service.updateBoard(
        'abcd1234ef56',
        { title: 'Renamed', defaultYear: 2027, settings: { view: 'compact' } },
        '1111'
      );

      expect(prisma.weekmapBoard.update).toHaveBeenCalledWith({
        where: { id: 'board_internal_id' },
        data: { title: 'Renamed', defaultYear: 2027, settings: { view: 'compact' } },
      });
      expect(result.board.title).toBe('Renamed');
    });

    it('rotates PIN when string is provided and clears PIN when null is provided', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard({ pinHash: hashPin('1111') }));
      prisma.weekmapBoard.update.mockImplementation(async ({ data }) =>
        makeBoard({ pinHash: data.pinHash })
      );

      const rotated = await service.updateBoard('abcd1234ef56', { pin: '2222' }, '1111');
      const rotatedHash = prisma.weekmapBoard.update.mock.calls[0][0].data.pinHash;
      expect(verifyPin('2222', rotatedHash)).toBe(true);
      expect(rotated.board.hasPin).toBe(true);

      const cleared = await service.updateBoard('abcd1234ef56', { pin: null }, '1111');
      expect(prisma.weekmapBoard.update.mock.calls[1][0].data).toEqual({ pinHash: null });
      expect(cleared.board.hasPin).toBe(false);
    });
  });

  describe('verifyBoardPin', () => {
    it('returns { valid: true, hasPin: false } for unprotected boards', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard({ pinHash: null }));

      await expect(service.verifyBoardPin('abcd1234ef56', {})).resolves.toEqual({
        valid: true,
        hasPin: false,
      });
    });

    it('verifies PIN from body (precedence over header) or header', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard({ pinHash: hashPin('4321') }));

      await expect(
        service.verifyBoardPin('abcd1234ef56', { pin: '4321' }, 'wrong')
      ).resolves.toEqual({
        valid: true,
        hasPin: true,
      });

      await expect(service.verifyBoardPin('abcd1234ef56', {}, '4321')).resolves.toEqual({
        valid: true,
        hasPin: true,
      });

      await expect(
        service.verifyBoardPin('abcd1234ef56', { pin: 'wrong' }, '4321')
      ).rejects.toThrow(UnauthorizedException);

      await expect(service.verifyBoardPin('abcd1234ef56', {})).rejects.toThrow(
        UnauthorizedException
      );
    });
  });

  describe('upsertEntry', () => {
    it('preserves omitted optional fields on update and applies defaults on create', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard());
      prisma.weekmapEntry.upsert.mockResolvedValue(makeEntry({ title: 'Updated Title' }));

      const result = await service.upsertEntry('abcd1234ef56', {
        year: 2026,
        weekNumber: 4,
        scope: WeekmapScope.WEEKEND,
        title: 'Updated Title',
      });

      expect(prisma.weekmapEntry.upsert).toHaveBeenCalledWith({
        where: {
          boardId_year_weekNumber_scope: {
            boardId: 'board_internal_id',
            year: 2026,
            weekNumber: 4,
            scope: WeekmapScope.WEEKEND,
          },
        },
        create: {
          boardId: 'board_internal_id',
          year: 2026,
          weekNumber: 4,
          scope: WeekmapScope.WEEKEND,
          title: 'Updated Title',
          location: null,
          notes: null,
          category: null,
          color: null,
          status: WeekmapStatus.PLANNED,
        },
        update: {
          title: 'Updated Title',
        },
      });
      expect(result.entry.title).toBe('Updated Title');
    });

    it('passes explicit null values and status on update to clear/change existing fields', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard());
      prisma.weekmapEntry.upsert.mockResolvedValue(
        makeEntry({ location: null, notes: null, category: null, color: null })
      );

      await service.upsertEntry('abcd1234ef56', {
        year: 2026,
        weekNumber: 4,
        scope: WeekmapScope.WEEKEND,
        title: 'Cleared',
        location: null,
        notes: '',
        category: null,
        color: null,
        status: WeekmapStatus.IDEA,
      });

      expect(prisma.weekmapEntry.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {
            title: 'Cleared',
            location: null,
            notes: null,
            category: null,
            color: null,
            status: WeekmapStatus.IDEA,
          },
        })
      );
    });
  });

  describe('deleteEntry', () => {
    it('deletes entry scoped to boardId for IDOR safety', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard());
      prisma.weekmapEntry.deleteMany.mockResolvedValue({ count: 1 });

      const result = await service.deleteEntry('abcd1234ef56', 'entry_1');

      expect(prisma.weekmapEntry.deleteMany).toHaveBeenCalledWith({
        where: { id: 'entry_1', boardId: 'board_internal_id' },
      });
      expect(result).toEqual({ success: true, deletedId: 'entry_1' });
    });

    it('throws NotFoundException when entry does not exist on the board', async () => {
      prisma.weekmapBoard.findUnique.mockResolvedValue(makeBoard());
      prisma.weekmapEntry.deleteMany.mockResolvedValue({ count: 0 });

      await expect(service.deleteEntry('abcd1234ef56', 'other_board_entry')).rejects.toThrow(
        NotFoundException
      );
    });
  });
});
