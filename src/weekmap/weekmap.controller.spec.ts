import { Test, TestingModule } from '@nestjs/testing';
import { WeekmapController } from './weekmap.controller';
import { WeekmapService } from './weekmap.service';

describe('WeekmapController', () => {
  let controller: WeekmapController;
  let service: {
    createBoard: jest.Mock;
    getBoard: jest.Mock;
    updateBoard: jest.Mock;
    verifyBoardPin: jest.Mock;
    upsertEntry: jest.Mock;
    deleteEntry: jest.Mock;
  };

  beforeEach(async () => {
    service = {
      createBoard: jest.fn(),
      getBoard: jest.fn(),
      updateBoard: jest.fn(),
      verifyBoardPin: jest.fn(),
      upsertEntry: jest.fn(),
      deleteEntry: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [WeekmapController],
      providers: [{ provide: WeekmapService, useValue: service }],
    }).compile();

    controller = module.get<WeekmapController>(WeekmapController);
  });

  it('delegates createBoard to WeekmapService', async () => {
    const body = { title: 'My Year' };
    service.createBoard.mockResolvedValue({ board: { key: 'abcd1234ef56' }, entries: [] });

    await expect(controller.createBoard(body)).resolves.toEqual({
      board: { key: 'abcd1234ef56' },
      entries: [],
    });
    expect(service.createBoard).toHaveBeenCalledWith(body);
  });

  it('delegates getBoard with key, year, and x-board-pin header', async () => {
    service.getBoard.mockResolvedValue({ year: 2026, weeksInYear: 53, entries: [] });

    await expect(controller.getBoard('abcd1234ef56', '2026', '1234')).resolves.toEqual({
      year: 2026,
      weeksInYear: 53,
      entries: [],
    });
    expect(service.getBoard).toHaveBeenCalledWith('abcd1234ef56', '2026', '1234');
  });

  it('delegates updateBoard with key, body, and x-board-pin header', async () => {
    const body = { title: 'Updated' };
    service.updateBoard.mockResolvedValue({ board: { key: 'abcd1234ef56', title: 'Updated' } });

    await expect(controller.updateBoard('abcd1234ef56', body, '1234')).resolves.toEqual({
      board: { key: 'abcd1234ef56', title: 'Updated' },
    });
    expect(service.updateBoard).toHaveBeenCalledWith('abcd1234ef56', body, '1234');
  });

  it('delegates verifyBoardPin with key, body, and x-board-pin header', async () => {
    const body = { pin: '1234' };
    service.verifyBoardPin.mockResolvedValue({ valid: true, hasPin: true });

    await expect(controller.verifyBoardPin('abcd1234ef56', body, '5678')).resolves.toEqual({
      valid: true,
      hasPin: true,
    });
    expect(service.verifyBoardPin).toHaveBeenCalledWith('abcd1234ef56', body, '5678');
  });

  it('delegates upsertEntry with key, body, and x-board-pin header', async () => {
    const body = { year: 2026, weekNumber: 1, scope: 'WEEK', title: 'Kickoff' };
    service.upsertEntry.mockResolvedValue({ entry: { id: 'e1' } });

    await expect(controller.upsertEntry('abcd1234ef56', body, '1234')).resolves.toEqual({
      entry: { id: 'e1' },
    });
    expect(service.upsertEntry).toHaveBeenCalledWith('abcd1234ef56', body, '1234');
  });

  it('delegates deleteEntry with key, entryId, and x-board-pin header', async () => {
    service.deleteEntry.mockResolvedValue({ success: true, deletedId: 'e1' });

    await expect(controller.deleteEntry('abcd1234ef56', 'e1', '1234')).resolves.toEqual({
      success: true,
      deletedId: 'e1',
    });
    expect(service.deleteEntry).toHaveBeenCalledWith('abcd1234ef56', 'e1', '1234');
  });
});
