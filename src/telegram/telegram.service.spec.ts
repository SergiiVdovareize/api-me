import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { TelegramService } from './telegram.service';
import { LlmService } from '../llm/llm.service';
import { TranscriptionService } from './services/transcription.service';
import { TelegramProjectBoardService } from './services/telegram-project-board.service';
import { TelegramUpdate } from './interfaces/telegram.interface';
import { RedisReader } from '../common/helpers/redisReader';
import { BlobService } from '../blob/blob.service';
import { CatcastService } from '../catcast/catcast.service';

describe('TelegramService', () => {
  let service: TelegramService;
  let configService: jest.Mocked<Partial<ConfigService>>;
  let llmService: jest.Mocked<Partial<LlmService>>;
  let transcriptionService: jest.Mocked<Partial<TranscriptionService>>;
  let projectBoardService: jest.Mocked<Partial<TelegramProjectBoardService>>;
  let mockRedisReader: jest.Mocked<Partial<RedisReader>>;
  let mockBlobService: jest.Mocked<Partial<BlobService>>;
  let mockCatcastService: jest.Mocked<Partial<CatcastService>>;

  beforeEach(async () => {
    configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'TELEGRAM_BOT_TOKEN') return 'mock_bot_token';
        if (key === 'TELEGRAM_AUTHORIZED_USER_IDS') return '12345,67890';
        if (key === 'TELEGRAM_AUTHORIZED_USERNAMES') return 'admin_user';
        return undefined;
      }),
    };

    mockRedisReader = {
      read: jest.fn().mockResolvedValue(null),
      write: jest.fn().mockResolvedValue('OK'),
      delete: jest.fn().mockResolvedValue(1),
    };

    llmService = {
      callAndParseJSON: jest.fn().mockResolvedValue({
        title: 'feat(core): implement feature',
        body: '## Overview\nTest overview\n\n## Objectives\n- Test item',
      }),
    };

    transcriptionService = {
      transcribeAudio: jest.fn().mockResolvedValue('Dictated voice task content'),
    };

    projectBoardService = {
      createDraftItem: jest.fn().mockResolvedValue({
        itemId: 'PVTI_mock_item_id',
        draftIssueId: 'DI_mock_draft_id',
        url: 'https://github.com/users/SergiiVdovareize/projects/4?pane=issue&itemId=123456',
      }),
      updateDraftItem: jest.fn().mockResolvedValue(undefined),
    };

    mockBlobService = {
      upload: jest.fn().mockResolvedValue('https://blob.vercel-storage.com/tasks/test-photo.jpg'),
    };

    mockCatcastService = {
      setDeviceRequestNotifier: jest.fn(),
      approveDeviceRequest: jest.fn().mockResolvedValue({
        success: true,
        alreadyProcessed: false,
        request: { id: 'req_1', status: 'approved' },
      }),
      denyDeviceRequest: jest.fn().mockResolvedValue({
        success: true,
        alreadyProcessed: false,
        request: { id: 'req_1', status: 'denied' },
      }),
      listAllowedDevices: jest.fn().mockResolvedValue([
        {
          id: 1,
          deviceId: 'android_9774d56d',
          platform: 'android_tv',
          model: 'MIBOX4',
          isAllowed: true,
          createdAt: new Date(),
        },
      ]),
      revokeDeviceAccess: jest.fn().mockResolvedValue({
        id: 1,
        deviceId: 'android_9774d56d',
        isAllowed: false,
      }),
      renameDevice: jest.fn().mockResolvedValue({
        id: 1,
        deviceId: 'android_9774d56d',
        customName: 'Living Room TV',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TelegramService,
        { provide: ConfigService, useValue: configService },
        { provide: LlmService, useValue: llmService },
        { provide: TranscriptionService, useValue: transcriptionService },
        { provide: TelegramProjectBoardService, useValue: projectBoardService },
        { provide: RedisReader, useValue: mockRedisReader },
        { provide: BlobService, useValue: mockBlobService },
        { provide: CatcastService, useValue: mockCatcastService },
      ],
    }).compile();

    service = module.get<TelegramService>(TelegramService);

    // Mock fetch for sendMessage, getFile, and downloadFile
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({ ok: true, result: {} }),
      text: jest.fn().mockResolvedValue('ok'),
      arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(8)),
    } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('isAuthorized', () => {
    it('should authorize user matching ID in whitelist', () => {
      expect(service.isAuthorized(12345, 'other_username')).toBe(true);
      expect(service.isAuthorized(67890)).toBe(true);
    });

    it('should authorize user matching username in whitelist', () => {
      expect(service.isAuthorized(99999, 'admin_user')).toBe(true);
      expect(service.isAuthorized(99999, '@admin_user')).toBe(true);
    });

    it('should reject unauthorized user', () => {
      expect(service.isAuthorized(99999, 'random_person')).toBe(false);
    });

    it('should authorize user matching BOARD_TELEGRAM_AUTHORIZED_USERNAMES', () => {
      (configService.get as jest.Mock).mockImplementation((key: string) => {
        if (key === 'BOARD_TELEGRAM_AUTHORIZED_USERNAMES') return 'board_owner';
        return undefined;
      });
      expect(service.isAuthorized(88888, 'board_owner')).toBe(true);
    });
  });

  describe('handleIncomingUpdate', () => {
    it('should reject and reply with access denied for unauthorized user', async () => {
      const update: TelegramUpdate = {
        update_id: 1,
        message: {
          message_id: 1,
          date: 1720000000,
          chat: { id: 99999, type: 'private' },
          from: { id: 99999, is_bot: false, first_name: 'Hacker', username: 'intruder' },
          text: 'make a task',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(result.createdTasks).toHaveLength(0);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('Access Denied'),
        })
      );
    });

    it('should answer /start or /help with welcome message', async () => {
      const update: TelegramUpdate = {
        update_id: 2,
        message: {
          message_id: 2,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii', username: 'admin_user' },
          text: '/start',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(result.createdTasks).toHaveLength(0);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('AI Tasks Bot'),
        })
      );
    });

    it('should prompt user when /task command is received', async () => {
      const update: TelegramUpdate = {
        update_id: 21,
        message: {
          message_id: 21,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii', username: 'admin_user' },
          text: '/task',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(result.createdTasks).toHaveLength(0);
      expect(await service.isAwaitingTask(12345)).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining(
            'Записуйте голосове, фото з підписом або пишіть текст задачі'
          ),
        })
      );
    });

    it('should cancel awaiting state when /cancel is received', async () => {
      await service.setAwaitingTask(12345);
      expect(await service.isAwaitingTask(12345)).toBe(true);

      const update: TelegramUpdate = {
        update_id: 22,
        message: {
          message_id: 22,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: '/cancel',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(await service.isAwaitingTask(12345)).toBe(false);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('Створення задачі скасовано'),
        })
      );
    });

    it('should prompt to use /task if message is sent without prior /task invocation', async () => {
      const update: TelegramUpdate = {
        update_id: 23,
        message: {
          message_id: 23,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: 'Random message without /task',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(result.createdTasks).toHaveLength(0);
      expect(projectBoardService.createDraftItem).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('спочатку виберіть команду /task у меню'),
        })
      );
    });

    it('should process text task and reply with only title and direct task link after /task', async () => {
      await service.setAwaitingTask(12345);

      const update: TelegramUpdate = {
        update_id: 3,
        message: {
          message_id: 3,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: 'Add dark mode to navigation header',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(result.createdTasks).toHaveLength(1);
      expect(result.createdTasks[0].title).toBe('feat(core): implement feature');
      expect(projectBoardService.createDraftItem).toHaveBeenCalledWith(
        'feat(core): implement feature',
        expect.any(String)
      );

      // Verify concise confirmation message: title and direct task link
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('feat(core): implement feature'),
        })
      );
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining(
            'https://github.com/users/SergiiVdovareize/projects/4?pane=issue&itemId=123456'
          ),
        })
      );
      // Ensure description is omitted
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('📋 *Description:*'),
        })
      );
      // Awaiting mode stays active (+5 min) and user is prompted for next task without main menu
      expect(await service.isAwaitingTask(12345)).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('Можете одразу надсилати наступну задачу'),
        })
      );
    });

    it('should allow creating consecutive tasks without repeating /task', async () => {
      await service.setAwaitingTask(12345);

      const first = await service.handleIncomingUpdate({
        update_id: 240,
        message: {
          message_id: 240,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: 'First task',
        },
      });
      expect(first.createdTasks).toHaveLength(1);
      expect(await service.isAwaitingTask(12345)).toBe(true);

      const second = await service.handleIncomingUpdate({
        update_id: 241,
        message: {
          message_id: 241,
          date: 1720000005,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: 'Second task',
        },
      });
      expect(second.createdTasks).toHaveLength(1);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledTimes(2);
    });

    it('should process voice memo, transcribe, structure, and create draft item after /task', async () => {
      await service.setAwaitingTask(12345);

      // Mock getFile and download
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            ok: true,
            result: { file_path: 'voice/file_123.oga' },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        })
        // sendMessage confirmation
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true }),
        });

      const update: TelegramUpdate = {
        update_id: 4,
        message: {
          message_id: 4,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          voice: {
            file_id: 'voice_file_id_999',
            file_unique_id: 'unique_999',
            duration: 12,
            mime_type: 'audio/ogg',
          },
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(transcriptionService.transcribeAudio).toHaveBeenCalled();
      expect(llmService.callAndParseJSON).toHaveBeenCalled();
      expect(projectBoardService.createDraftItem).toHaveBeenCalled();
      expect(result.createdTasks).toHaveLength(1);
    });

    it('should return 0 processed tasks when update has no message', async () => {
      const result = await service.handleIncomingUpdate({ update_id: 100 });
      expect(result.processed).toBe(0);
      expect(result.createdTasks).toHaveLength(0);
    });

    it('should process edited_message', async () => {
      await service.setAwaitingTask(12345);
      const update: TelegramUpdate = {
        update_id: 101,
        edited_message: {
          message_id: 5,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: 'Edited task text',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(result.createdTasks).toHaveLength(1);
    });

    it('should support /task@botname command syntax', async () => {
      const update: TelegramUpdate = {
        update_id: 102,
        message: {
          message_id: 6,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: '/task@my_tasks_bot',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(await service.isAwaitingTask(12345)).toBe(true);
    });

    it('should warn when text or voice content is empty', async () => {
      await service.setAwaitingTask(12345);
      const update: TelegramUpdate = {
        update_id: 103,
        message: {
          message_id: 7,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: '',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(result.createdTasks).toHaveLength(0);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('Не вдалося розпізнати текст'),
        })
      );
    });

    it('should process audio message (message.audio)', async () => {
      await service.setAwaitingTask(12345);

      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            ok: true,
            result: { file_path: 'audio/music.mp3' },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true }),
        });

      const update: TelegramUpdate = {
        update_id: 104,
        message: {
          message_id: 8,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          audio: {
            file_id: 'audio_file_123',
            file_unique_id: 'u_123',
            duration: 5,
            mime_type: 'audio/mp3',
          },
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(transcriptionService.transcribeAudio).toHaveBeenCalledWith(
        expect.any(Buffer),
        'audio/mp3'
      );
    });

    it('should process photo with caption and attach image to task body', async () => {
      await service.setAwaitingTask(12345);

      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            ok: true,
            result: { file_path: 'photos/file_large.jpg' },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(32)),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true }),
        });

      const update: TelegramUpdate = {
        update_id: 105,
        message: {
          message_id: 9,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          caption: 'Дослідити цей сервіс для завантаження медіа',
          photo: [
            { file_id: 'thumb_id', file_unique_id: 'u_1', width: 90, height: 90 },
            { file_id: 'large_photo_id', file_unique_id: 'u_2', width: 1280, height: 1280 },
          ],
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(mockBlobService.upload).toHaveBeenCalledWith(
        expect.stringContaining('tasks/telegram-photo-'),
        expect.any(Buffer),
        'image/jpeg'
      );
      expect(projectBoardService.createDraftItem).toHaveBeenCalledWith(
        'feat(core): implement feature',
        expect.stringContaining(
          '![Прикріплене зображення](https://blob.vercel-storage.com/tasks/test-photo.jpg)'
        )
      );
    });

    it('should process message with caption only (e.g. video or document with caption)', async () => {
      await service.setAwaitingTask(12345);

      const update: TelegramUpdate = {
        update_id: 106,
        message: {
          message_id: 10,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          caption: 'Оновити залежності в репозиторії',
        },
      };

      const result = await service.handleIncomingUpdate(update);
      expect(result.processed).toBe(1);
      expect(llmService.callAndParseJSON).toHaveBeenCalled();
      expect(projectBoardService.createDraftItem).toHaveBeenCalled();
    });

    it('should fallback to firstLine formatting when structureTaskWithLlm throws', async () => {
      llmService.callAndParseJSON!.mockRejectedValueOnce(new Error('AI parsing failed'));
      const fallback = await service.structureTaskWithLlm(
        'Fix navigation bar\nDetailed bug report here'
      );
      expect(fallback.title).toBe('Fix navigation bar');
      expect(fallback.body).toContain('Fix navigation bar');
    });

    it('should read from redisReader in isAwaitingTask when memory is empty', async () => {
      mockRedisReader.read!.mockResolvedValueOnce('1');
      const isAwaiting = await service.isAwaitingTask(98765);
      expect(isAwaiting).toBe(true);
      expect(mockRedisReader.read).toHaveBeenCalledWith('telegram:awaiting_task:98765');
    });

    it('should register bot commands and handle errors gracefully', async () => {
      await service.onModuleInit();
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/setMyCommands'),
        expect.any(Object)
      );

      // Handle fetch rejection
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network error'));
      await expect(service.registerBotCommands()).resolves.not.toThrow();
    });

    it('should handle downloadFile failure branches', async () => {
      // 1. Missing bot token
      (configService.get as jest.Mock).mockReturnValue(undefined);
      const mockBuf = await service.downloadFile('file_1');
      expect(mockBuf.toString()).toBe('mock-audio-buffer');

      // Restore token
      (configService.get as jest.Mock).mockReturnValue('mock_bot_token');

      // 2. getFile non-ok response
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: jest.fn().mockResolvedValue('Not found'),
      });
      await expect(service.downloadFile('file_1')).rejects.toThrow(
        'Telegram getFile failed: HTTP 404'
      );

      // 3. getFile response missing file_path
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({ ok: true, result: {} }),
      });
      await expect(service.downloadFile('file_1')).rejects.toThrow('did not contain file_path');

      // 4. CDN download failure
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { file_path: 'a/b.oga' } }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
        });
      await expect(service.downloadFile('file_1')).rejects.toThrow(
        'Failed to download audio from Telegram CDN'
      );
    });

    it('should handle sendMessage failure branches', async () => {
      // 1. Missing bot token
      (configService.get as jest.Mock).mockReturnValue(undefined);
      await expect(service.sendMessage(12345, 'text')).resolves.not.toThrow();

      // Restore token
      (configService.get as jest.Mock).mockReturnValue('mock_bot_token');

      // 2. HTTP non-ok response
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: jest.fn().mockResolvedValue('Chat not found'),
      });
      await expect(service.sendMessage(12345, 'text')).resolves.not.toThrow();

      // 3. Fetch error
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Fetch network error'));
      await expect(service.sendMessage(12345, 'text')).resolves.not.toThrow();
    });

    describe('CatCast commands', () => {
      it('should answer /catcast with help menu', async () => {
        const update: TelegramUpdate = {
          update_id: 201,
          message: {
            message_id: 201,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/catcast',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Управління доступом CatCast'),
          })
        );
      });
    });

    describe('Interactive Menu & Callback Queries', () => {
      it('should send main menu when /menu is received', async () => {
        const update: TelegramUpdate = {
          update_id: 300,
          message: {
            message_id: 300,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/menu',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Головне меню'),
          })
        );
      });

      it('should reject callback query for unauthorized user', async () => {
        const update: TelegramUpdate = {
          update_id: 301,
          callback_query: {
            id: 'cb_999',
            from: { id: 99999, is_bot: false, first_name: 'Intruder' },
            message: {
              message_id: 50,
              date: 1720000000,
              chat: { id: 99999, type: 'private' },
            },
            data: 'menu_main',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({
            body: expect.stringContaining('Немає доступу'),
          })
        );
      });

      it('should switch to CatCast submenu on menu_catcast callback', async () => {
        const update: TelegramUpdate = {
          update_id: 302,
          callback_query: {
            id: 'cb_1',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: {
              message_id: 51,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
            },
            data: 'menu_catcast',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/editMessageText'),
          expect.objectContaining({
            body: expect.stringContaining('Управління доступом CatCast'),
          })
        );
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.any(Object)
        );
      });

      it('should handle catcast_help callback', async () => {
        const update: TelegramUpdate = {
          update_id: 303,
          callback_query: {
            id: 'cb_2',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: {
              message_id: 52,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
            },
            data: 'catcast_help',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/editMessageText'),
          expect.objectContaining({
            body: expect.stringContaining('Команди доступу CatCast'),
          })
        );
      });

      it('should handle action_task_create callback to set awaiting task state', async () => {
        const update: TelegramUpdate = {
          update_id: 304,
          callback_query: {
            id: 'cb_3',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: {
              message_id: 53,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
            },
            data: 'action_task_create',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        const awaiting = await service.isAwaitingTask(12345);
        expect(awaiting).toBe(true);
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Записуйте голосове'),
          })
        );
      });

      it('should handle action_task_cancel callback to clear awaiting task state', async () => {
        await service.setAwaitingTask(12345);

        const update: TelegramUpdate = {
          update_id: 305,
          callback_query: {
            id: 'cb_4',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: {
              message_id: 54,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
            },
            data: 'action_task_cancel',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        const awaiting = await service.isAwaitingTask(12345);
        expect(awaiting).toBe(false);
      });

      it('should handle catcast_dev_approve callback query', async () => {
        const update: TelegramUpdate = {
          update_id: 306,
          callback_query: {
            id: 'cb_app',
            from: { id: 12345, is_bot: false, first_name: 'Sergii', username: 'admin_user' },
            message: {
              message_id: 60,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
              text: '📺 Нова заявка на доступ до CatCast',
            },
            data: 'catcast_dev_approve:req_123',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(mockCatcastService.approveDeviceRequest).toHaveBeenCalledWith(
          'req_123',
          '@admin_user'
        );
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({
            body: expect.stringContaining('Доступ надано'),
          })
        );
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/editMessageText'),
          expect.objectContaining({
            body: expect.stringContaining('Дозволено:'),
          })
        );
      });

      it('should handle catcast_dev_deny callback query', async () => {
        const update: TelegramUpdate = {
          update_id: 307,
          callback_query: {
            id: 'cb_deny',
            from: { id: 12345, is_bot: false, first_name: 'Sergii', username: 'admin_user' },
            message: {
              message_id: 61,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
              text: '📺 Нова заявка на доступ до CatCast',
            },
            data: 'catcast_dev_deny:req_123',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(mockCatcastService.denyDeviceRequest).toHaveBeenCalledWith('req_123', '@admin_user');
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({
            body: expect.stringContaining('Заявку відхилено'),
          })
        );
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/editMessageText'),
          expect.objectContaining({
            body: expect.stringContaining('Відхилено:'),
          })
        );
      });

      it('should handle catcast_devices_list callback query', async () => {
        const update: TelegramUpdate = {
          update_id: 308,
          callback_query: {
            id: 'cb_dev_list',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: {
              message_id: 62,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
            },
            data: 'catcast_devices_list',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(mockCatcastService.listAllowedDevices).toHaveBeenCalled();
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/editMessageText'),
          expect.objectContaining({
            body: expect.stringContaining('Дозволені пристрої CatCast'),
          })
        );
      });

      it('should handle catcast_dev_revoke callback query', async () => {
        const update: TelegramUpdate = {
          update_id: 309,
          callback_query: {
            id: 'cb_revoke',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: {
              message_id: 63,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
            },
            data: 'catcast_dev_revoke:1',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(mockCatcastService.revokeDeviceAccess).toHaveBeenCalledWith('1');
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({
            body: expect.stringContaining('Доступ відкликано'),
          })
        );
      });

      it('should handle /catcast_devices command', async () => {
        const update: TelegramUpdate = {
          update_id: 310,
          message: {
            message_id: 310,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/catcast_devices',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(mockCatcastService.listAllowedDevices).toHaveBeenCalled();
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Дозволені пристрої CatCast'),
          })
        );
      });

      it('should handle /catcast_revoke_[ID] command', async () => {
        const update: TelegramUpdate = {
          update_id: 311,
          message: {
            message_id: 311,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/catcast_revoke_1',
          },
        };

        const result = await service.handleIncomingUpdate(update);
        expect(result.processed).toBe(1);
        expect(mockCatcastService.revokeDeviceAccess).toHaveBeenCalledWith('1');
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Доступ для пристрою відкликано'),
          })
        );
      });

      it('should notify admin on notifyNewDeviceRequest', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            ok: true,
            result: { message_id: 888, chat: { id: 1252877 } },
          }),
        });

        const res = await service.notifyNewDeviceRequest({
          id: 'req_test',
          deviceId: 'android_dev_test',
          platform: 'android_tv',
          model: 'MIBOX4',
          os: '9',
          code: '4K7M',
          createdAt: new Date(),
        });
        expect(res).toEqual({ messageId: 888, chatId: '1252877' });

        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Код: 4K7M'),
          })
        );
      });

      it('should handle alreadyProcessed and error branches in approve/deny/revoke callbacks', async () => {
        // 1. approve alreadyProcessed
        mockCatcastService.approveDeviceRequest!.mockResolvedValueOnce({
          success: true,
          alreadyProcessed: true,
          request: { id: 'req_123', status: 'approved' } as any,
        });
        await service.handleIncomingUpdate({
          update_id: 312,
          callback_query: {
            id: 'cb_app_dup',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 70, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_dev_approve:req_123',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({ body: expect.stringContaining('вже було оброблено') })
        );

        // 2. approve error
        mockCatcastService.approveDeviceRequest!.mockRejectedValueOnce(new Error('Approve error'));
        await service.handleIncomingUpdate({
          update_id: 313,
          callback_query: {
            id: 'cb_app_err',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 71, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_dev_approve:req_123',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({ body: expect.stringContaining('Approve error') })
        );

        // 3. deny alreadyProcessed
        mockCatcastService.denyDeviceRequest!.mockResolvedValueOnce({
          success: true,
          alreadyProcessed: true,
          request: { id: 'req_123', status: 'denied' } as any,
        });
        await service.handleIncomingUpdate({
          update_id: 314,
          callback_query: {
            id: 'cb_deny_dup',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 72, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_dev_deny:req_123',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({ body: expect.stringContaining('вже було оброблено') })
        );

        // 4. deny error
        mockCatcastService.denyDeviceRequest!.mockRejectedValueOnce(new Error('Deny error'));
        await service.handleIncomingUpdate({
          update_id: 315,
          callback_query: {
            id: 'cb_deny_err',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 73, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_dev_deny:req_123',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({ body: expect.stringContaining('Deny error') })
        );

        // 5. revoke error
        mockCatcastService.revokeDeviceAccess!.mockRejectedValueOnce(new Error('Revoke error'));
        await service.handleIncomingUpdate({
          update_id: 316,
          callback_query: {
            id: 'cb_rev_err',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 74, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_dev_revoke:1',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/answerCallbackQuery'),
          expect.objectContaining({ body: expect.stringContaining('Revoke error') })
        );
      });

      it('should handle empty devices list and error handling in list/revoke commands', async () => {
        // 1. renderCatcastDeviceList with empty list and rich device metadata
        const emptyRender = service.renderCatcastDeviceList([]);
        expect(emptyRender.text).toContain('Наразі немає жодного дозволеного пристрою');

        const richRender = service.renderCatcastDeviceList([
          {
            id: 1,
            deviceId: 'dev_mac_123',
            deviceName: null,
            model: 'Apple Mac',
            os: 'macOS',
            browser: 'Chrome',
            platform: 'desktop_web',
            city: 'Lviv',
            country: 'UA',
            syncLastSeenAt: new Date('2026-12-01T00:24:00+02:00'),
            createdAt: new Date('2026-11-28T10:00:00Z'),
          },
          {
            id: 2,
            deviceId: 'dev_tv_456',
            deviceName: null,
            model: 'Samsung TV (UE50CU8000UXUA)',
            os: 'Tizen',
            browser: null,
            platform: 'tizen_tv',
            city: null,
            country: null,
            syncLastSeenAt: null,
            createdAt: new Date('2026-11-28T10:00:00Z'),
          },
        ]);
        expect(richRender.text).toContain('Apple Mac • macOS • Chrome');
        expect(richRender.text).toContain('desktop_web');
        expect(richRender.text).toContain('Lviv, UA');
        expect(richRender.text).toContain('Samsung TV (UE50CU8000UXUA) • Tizen');
        expect(richRender.text).toContain('tizen_tv');

        // 2. catcast_devices_list error
        mockCatcastService.listAllowedDevices!.mockRejectedValueOnce(new Error('List error'));
        await service.handleIncomingUpdate({
          update_id: 317,
          callback_query: {
            id: 'cb_list_err',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 75, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_devices_list',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({ body: expect.stringContaining('List error') })
        );

        // 3. /catcast_devices command error
        mockCatcastService.listAllowedDevices!.mockRejectedValueOnce(new Error('Command error'));
        await service.handleIncomingUpdate({
          update_id: 318,
          message: {
            message_id: 318,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/catcast_devices',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({ body: expect.stringContaining('Command error') })
        );

        // 4. /catcast_revoke without identifier
        await service.handleIncomingUpdate({
          update_id: 319,
          message: {
            message_id: 319,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/catcast_revoke',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({ body: expect.stringContaining('Вкажіть ID або Device ID') })
        );

        // 5. /catcast_revoke error
        mockCatcastService.revokeDeviceAccess!.mockRejectedValueOnce(new Error('Revoke cmd error'));
        await service.handleIncomingUpdate({
          update_id: 320,
          message: {
            message_id: 320,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/catcast_revoke_99',
          },
        });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({ body: expect.stringContaining('Revoke cmd error') })
        );
      });

      it('should prompt for device name after approving a new device and save it on text reply', async () => {
        mockCatcastService.approveDeviceRequest!.mockResolvedValueOnce({
          success: true,
          alreadyProcessed: false,
          request: { id: 'req_new', status: 'approved' },
          device: { id: 42, model: 'Pixel 9 Pro', platform: 'mobile_web' },
        } as any);
        mockCatcastService.renameDevice!.mockResolvedValueOnce({
          id: 42,
          deviceId: 'dev_42',
          customName: 'Мій Pixel',
        } as any);

        await service.handleIncomingUpdate({
          update_id: 321,
          callback_query: {
            id: 'cb_approve_new',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: {
              message_id: 80,
              date: 1720000000,
              chat: { id: 12345, type: 'private' },
              text: 'New device',
            },
            data: 'catcast_dev_approve:req_new',
          },
        });

        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('catcast_dev_rename_skip'),
          })
        );

        await service.handleIncomingUpdate({
          update_id: 322,
          message: {
            message_id: 322,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: 'Мій Pixel',
          },
        });

        expect(mockCatcastService.renameDevice).toHaveBeenCalledWith(42, 'Мій Pixel');
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Імʼя пристрою збережено'),
          })
        );
      });

      it('should skip device naming when catcast_dev_rename_skip is clicked', async () => {
        await service.setAwaitingDeviceRename(12345, 42);
        await service.handleIncomingUpdate({
          update_id: 323,
          callback_query: {
            id: 'cb_skip_rename',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 81, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_dev_rename_skip',
          },
        });

        expect(await service.getAwaitingDeviceRename(12345)).toBeNull();
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/editMessageText'),
          expect.objectContaining({
            body: expect.stringContaining('Імʼя пристрою не змінено'),
          })
        );
      });

      it('should render custom name as separate title and keep technical name', () => {
        const rendered = service.renderCatcastDeviceList([
          {
            id: 1,
            deviceId: 'web_ea5f5e0000000000000059b340',
            platform: 'tizen_tv',
            deviceName: 'Samsung TV (UE50CU8000UXUA)',
            customName: 'ТВ Кухня',
            os: 'Tizen',
            createdAt: new Date(),
          },
        ]);
        expect(rendered.text).toContain('<b>1. ТВ Кухня</b>');
        expect(rendered.text).toContain('Samsung TV (UE50CU8000UXUA) • Tizen');
      });

      it('should include rename button in device list and prompt on catcast_dev_rename:<id>', async () => {
        const rendered = service.renderCatcastDeviceList([
          {
            id: 1,
            deviceId: 'android_9774d56d',
            platform: 'android_tv',
            model: 'MIBOX4',
            createdAt: new Date(),
          },
        ]);
        expect(rendered.markup.inline_keyboard[0][0]).toEqual({
          text: '✏️ Імʼя #1',
          callback_data: 'catcast_dev_rename:1',
        });

        await service.handleIncomingUpdate({
          update_id: 324,
          callback_query: {
            id: 'cb_rename_1',
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            message: { message_id: 82, date: 1720000000, chat: { id: 12345, type: 'private' } },
            data: 'catcast_dev_rename:1',
          },
        });

        expect(await service.getAwaitingDeviceRename(12345)).toEqual({ deviceId: '1' });
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Введіть імʼя для'),
          })
        );
      });

      it('should cancel awaiting device rename on /cancel', async () => {
        await service.setAwaitingDeviceRename(12345, 1);
        await service.handleIncomingUpdate({
          update_id: 325,
          message: {
            message_id: 325,
            date: 1720000000,
            chat: { id: 12345, type: 'private' },
            from: { id: 12345, is_bot: false, first_name: 'Sergii' },
            text: '/cancel',
          },
        });

        expect(await service.getAwaitingDeviceRename(12345)).toBeNull();
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/sendMessage'),
          expect.objectContaining({
            body: expect.stringContaining('Введення імені пристрою скасовано'),
          })
        );
      });
    });
  });

  describe('structureTaskWithLlm (Issue #52)', () => {
    it('should instruct LLM to preserve language and forbid Conventional Commits and templates', async () => {
      llmService.callAndParseJSON!.mockResolvedValueOnce({
        title: '  Додати темну тему  ',
        body: '  Потрібно додати темну тему в налаштування профілю.  ',
      });

      const result = await service.structureTaskWithLlm(
        'потрібно додати темну тему в налаштування профілю'
      );

      expect(result).toEqual({
        title: 'Додати темну тему',
        body: 'Потрібно додати темну тему в налаштування профілю.',
      });

      const [systemPrompt, , options] = (llmService.callAndParseJSON as jest.Mock).mock.calls[0];
      expect(systemPrompt).toContain('EXACT SAME LANGUAGE');
      expect(systemPrompt).toContain('FORBIDDEN: Do NOT use Conventional Commits');
      expect(systemPrompt).toContain('FORBIDDEN: Do NOT use template sections');
      expect(options.temperature).toBeLessThanOrEqual(0.2);
    });

    it('should fallback without template header or bot footer when LLM returns empty or whitespace fields', async () => {
      llmService.callAndParseJSON!.mockResolvedValueOnce({
        title: '   ',
        body: 'Some body',
      });

      const result = await service.structureTaskWithLlm(
        '  Перший рядок задачі\nДругий рядок з деталями  '
      );

      expect(result.title).toBe('Перший рядок задачі');
      expect(result.body).toBe('Перший рядок задачі\nДругий рядок з деталями');
      expect(result.body).not.toContain('## Суть ідеї');
      expect(result.body).not.toContain('Task dictated via Telegram bot');
    });

    it('should fallback to "Нова задача" when dictation is empty/whitespace', async () => {
      llmService.callAndParseJSON!.mockResolvedValueOnce({
        title: 123,
        body: null,
      });

      const result = await service.structureTaskWithLlm('   ');
      expect(result).toEqual({ title: 'Нова задача', body: '' });
    });
  });

  describe('Multi-photo media group & dedup (Issue #51)', () => {
    const mockPhotoFetch = (filePath: string, messageId = 500) => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { file_path: filePath } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            ok: true,
            result: { message_id: messageId, chat: { id: 12345 } },
          }),
        });
    };

    it('should return { messageId, chatId } on sendMessage plain-text fallback', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: jest.fn().mockResolvedValue("Bad Request: can't parse entities"),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            ok: true,
            result: { message_id: 777, chat: { id: 12345 } },
          }),
        });

      const res = await service.sendMessage(12345, 'Broken *markdown');
      expect(res).toEqual({ messageId: 777, chatId: 12345 });
    });

    it('should deduplicate repeated message_id before downloading or uploading photo', async () => {
      await service.setAwaitingTask(12345);
      mockPhotoFetch('photos/p1.jpg', 901);

      const update: TelegramUpdate = {
        update_id: 501,
        message: {
          message_id: 4001,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          caption: 'Одноразове фото',
          photo: [{ file_id: 'f1', file_unique_id: 'u1', width: 800, height: 600 }],
        },
      };

      const first = await service.handleIncomingUpdate(update);
      expect(first.createdTasks).toHaveLength(1);
      expect(mockBlobService.upload).toHaveBeenCalledTimes(1);

      // Webhook retry with exact same message_id
      const second = await service.handleIncomingUpdate(update);
      expect(second.createdTasks).toHaveLength(0);
      expect(mockBlobService.upload).toHaveBeenCalledTimes(1);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledTimes(1);
    });

    it('should treat invalid media_group_id as a single message', async () => {
      await service.setAwaitingTask(12345);
      mockPhotoFetch('photos/invalid_mg.jpg', 902);

      const update: TelegramUpdate = {
        update_id: 502,
        message: {
          message_id: 4002,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'bad:group/../id',
          caption: 'Тест невалідної групи',
          photo: [{ file_id: 'f_inv', file_unique_id: 'u_inv', width: 800, height: 600 }],
        },
      };

      const res = await service.handleIncomingUpdate(update);
      expect(res.createdTasks).toHaveLength(1);
      expect(projectBoardService.updateDraftItem).not.toHaveBeenCalled();
    });

    it('should aggregate multiple photos in a media_group_id into a single draft task', async () => {
      await service.setAwaitingTask(12345);
      (mockBlobService.upload as jest.Mock)
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/photo-1.jpg')
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/photo-2.jpg');

      mockPhotoFetch('photos/p1.jpg', 801);

      const msg1: TelegramUpdate = {
        update_id: 510,
        message: {
          message_id: 101,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_12345',
          caption: 'Перевірити верстку на двох екранах',
          photo: [{ file_id: 'f1', file_unique_id: 'u1', width: 800, height: 600 }],
        },
      };

      const res1 = await service.handleIncomingUpdate(msg1);
      expect(res1.createdTasks).toHaveLength(1);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledTimes(1);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledWith(
        'feat(core): implement feature',
        expect.stringContaining(
          '![Прикріплене зображення](https://blob.vercel-storage.com/tasks/photo-1.jpg)'
        )
      );

      // 2nd photo in same media group (no caption)
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { file_path: 'photos/p2.jpg' } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        });

      const msg2: TelegramUpdate = {
        update_id: 511,
        message: {
          message_id: 102,
          date: 1720000001,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_12345',
          photo: [{ file_id: 'f2', file_unique_id: 'u2', width: 800, height: 600 }],
        },
      };

      const res2 = await service.handleIncomingUpdate(msg2);
      expect(res2.createdTasks).toHaveLength(0);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledTimes(1);
      expect(projectBoardService.updateDraftItem).toHaveBeenCalledTimes(1);
      const [draftId, , updatedBody] = (projectBoardService.updateDraftItem as jest.Mock).mock
        .calls[0];
      expect(draftId).toBe('DI_mock_draft_id');
      expect(updatedBody).toContain('### 🖼️ Прикріплені зображення');
      expect(updatedBody).toContain(
        '![Зображення 1](https://blob.vercel-storage.com/tasks/photo-1.jpg)'
      );
      expect(updatedBody).toContain(
        '![Зображення 2](https://blob.vercel-storage.com/tasks/photo-2.jpg)'
      );
    });

    it('should update title, body, and confirmation message when caption arrives on 2nd photo', async () => {
      await service.setAwaitingTask(12345);
      (mockBlobService.upload as jest.Mock)
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/photo-a.jpg')
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/photo-b.jpg');

      (llmService.callAndParseJSON as jest.Mock)
        .mockResolvedValueOnce({ title: 'Фото задача', body: 'Задача зі знімком екрана' })
        .mockResolvedValueOnce({
          title: 'Оновлена назва з підпису',
          body: 'Реальний текст задачі',
        });

      mockPhotoFetch('photos/pa.jpg', 850);

      await service.handleIncomingUpdate({
        update_id: 520,
        message: {
          message_id: 201,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_late_caption',
          photo: [{ file_id: 'fa', file_unique_id: 'ua', width: 800, height: 600 }],
        },
      });

      // 2nd photo brings the caption
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { file_path: 'photos/pb.jpg' } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true }),
        });

      await service.handleIncomingUpdate({
        update_id: 521,
        message: {
          message_id: 202,
          date: 1720000001,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_late_caption',
          caption: 'Реальний текст задачі',
          photo: [{ file_id: 'fb', file_unique_id: 'ub', width: 800, height: 600 }],
        },
      });

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/editMessageText'),
        expect.objectContaining({
          body: expect.stringContaining('"parse_mode":"Markdown"'),
        })
      );
      expect(projectBoardService.updateDraftItem).toHaveBeenCalledWith(
        'DI_mock_draft_id',
        'Оновлена назва з підпису',
        expect.stringContaining('Реальний текст задачі')
      );
    });

    it('should use Redis commands (SET NX, RPUSH, LRANGE, EVAL) when redisReader.redis is available', async () => {
      const store = new Map<string, any>();
      const lists = new Map<string, string[]>();

      const mockRedisClient = {
        set: jest.fn().mockImplementation(async (key: string, val: any, opts?: any) => {
          if (opts?.nx && store.has(key)) return null;
          store.set(key, val);
          return 'OK';
        }),
        get: jest.fn().mockImplementation(async (key: string) => store.get(key) ?? null),
        rpush: jest.fn().mockImplementation(async (key: string, val: string) => {
          const list = lists.get(key) || [];
          list.push(val);
          lists.set(key, list);
          return list.length;
        }),
        lrange: jest.fn().mockImplementation(async (key: string) => lists.get(key) || []),
        expire: jest.fn().mockResolvedValue(1),
        eval: jest
          .fn()
          .mockImplementation(async (_script: string, keys: string[], args: string[]) => {
            if (store.get(keys[0]) === args[0]) {
              store.delete(keys[0]);
              return 1;
            }
            return 0;
          }),
      };

      (mockRedisReader as any).redis = mockRedisClient;
      await service.setAwaitingTask(12345);
      mockPhotoFetch('photos/redis1.jpg', 950);

      const res = await service.handleIncomingUpdate({
        update_id: 530,
        message: {
          message_id: 301,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_redis_1',
          caption: 'Redis тест',
          photo: [{ file_id: 'fr1', file_unique_id: 'ur1', width: 800, height: 600 }],
        },
      });

      expect(res.createdTasks).toHaveLength(1);
      expect(mockRedisClient.set).toHaveBeenCalledWith('telegram:msg:seen:12345:301', '1', {
        nx: true,
        ex: 120,
      });
      expect(mockRedisClient.set).toHaveBeenCalledWith('telegram:mg:active:12345:mg_redis_1', '1', {
        ex: 120,
      });
      expect(mockRedisClient.rpush).toHaveBeenCalledWith(
        'telegram:mg:photos:12345:mg_redis_1',
        expect.any(String)
      );
      expect(mockRedisClient.eval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('del', KEYS[1])"),
        ['telegram:mg:lock:12345:mg_redis_1'],
        [expect.any(String)]
      );
    });

    it('should return gracefully without creating duplicate task on media group lock timeout', async () => {
      const mockRedisClient = {
        set: jest.fn().mockImplementation(async (key: string, _val: any, opts?: any) => {
          if (key.startsWith('telegram:mg:lock:') && opts?.nx) {
            return null; // Simulate lock always held by another worker
          }
          return 'OK';
        }),
        get: jest.fn().mockResolvedValue(null),
        rpush: jest.fn().mockResolvedValue(1),
        lrange: jest.fn().mockResolvedValue([]),
        expire: jest.fn().mockResolvedValue(1),
        eval: jest.fn().mockResolvedValue(0),
      };

      (mockRedisReader as any).redis = mockRedisClient;
      await service.setAwaitingTask(12345);

      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { file_path: 'photos/lock.jpg' } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { message_id: 999 } }),
        });

      let fakeNow = Date.now();
      const realNow = Date.now;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
        fakeNow += 30_000; // Advance past 26s lock timeout on first retry check
        return fakeNow;
      });

      const res = await service.handleIncomingUpdate({
        update_id: 540,
        message: {
          message_id: 401,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_lock_timeout',
          caption: 'Lock timeout тест',
          photo: [{ file_id: 'fl1', file_unique_id: 'ul1', width: 800, height: 600 }],
        },
      });

      nowSpy.mockRestore();
      expect(res.processed).toBe(1);
      expect(res.createdTasks).toHaveLength(0);
      expect(projectBoardService.createDraftItem).not.toHaveBeenCalled();
      expect(realNow()).toBeLessThan(fakeNow + 300_000);
      expect(await service.isAwaitingTask(12345)).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('тайм-аут'),
        })
      );
    });

    it('should prune expired entries from in-memory fallback maps on write when threshold is reached', async () => {
      const seenMap = (service as any).inMemorySeenMessages as Map<string, number>;
      const past = Date.now() - 1000;
      for (let i = 0; i < 100; i++) {
        seenMap.set(`telegram:msg:seen:12345:${i}`, past);
      }
      expect(seenMap.size).toBe(100);

      await service.setAwaitingTask(12345);
      await service.handleIncomingUpdate({
        update_id: 550,
        message: {
          message_id: 9999,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          text: 'Тест очищення памʼяті',
        },
      });

      expect(seenMap.size).toBe(1);
      expect(seenMap.has('telegram:msg:seen:12345:9999')).toBe(true);
    });

    it('should not block a subsequent edited_message after /task when initial message was rejected outside /task mode', async () => {
      // 1. User sends a photo without /task -> rejected, should NOT reserve message_id
      const rejected = await service.handleIncomingUpdate({
        update_id: 560,
        message: {
          message_id: 5001,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          caption: 'Фото без /task',
          photo: [{ file_id: 'f_rej', file_unique_id: 'u_rej', width: 800, height: 600 }],
        },
      });
      expect(rejected.createdTasks).toHaveLength(0);
      expect(mockBlobService.upload).not.toHaveBeenCalled();

      // 2. User runs /task, then edits the earlier message
      await service.setAwaitingTask(12345);
      mockPhotoFetch('photos/edited.jpg', 960);

      const edited = await service.handleIncomingUpdate({
        update_id: 561,
        edited_message: {
          message_id: 5001,
          date: 1720000001,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          caption: 'Відредаговане фото після /task',
          photo: [{ file_id: 'f_rej', file_unique_id: 'u_rej', width: 800, height: 600 }],
        },
      });
      expect(edited.createdTasks).toHaveLength(1);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledTimes(1);
    });

    it('should route grouped audio/voice message (media_group_id without photo) through Whisper transcription and create a task', async () => {
      await service.setAwaitingTask(12345);
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { file_path: 'voice/v1.ogg' } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { message_id: 961 } }),
        });

      const res = await service.handleIncomingUpdate({
        update_id: 570,
        message: {
          message_id: 5101,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_audio_group',
          voice: { file_id: 'v_group_1', file_unique_id: 'vu_1', duration: 4 },
        },
      });

      expect(res.createdTasks).toHaveLength(1);
      expect(transcriptionService.transcribeAudio).toHaveBeenCalledTimes(1);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledTimes(1);
    });

    it('should fall back gracefully to in-memory and create task when Redis throws in tryAcquireSeenMessage', async () => {
      const mockRedisClient = {
        set: jest.fn().mockRejectedValue(new Error('Upstash ECONNRESET')),
        get: jest.fn().mockRejectedValue(new Error('Upstash ECONNRESET')),
        rpush: jest.fn().mockRejectedValue(new Error('Upstash ECONNRESET')),
        lrange: jest.fn().mockRejectedValue(new Error('Upstash ECONNRESET')),
        expire: jest.fn().mockRejectedValue(new Error('Upstash ECONNRESET')),
        eval: jest.fn().mockRejectedValue(new Error('Upstash ECONNRESET')),
      };
      (mockRedisReader as any).redis = mockRedisClient;

      await service.setAwaitingTask(12345);
      mockPhotoFetch('photos/redis_err.jpg', 962);

      const res = await service.handleIncomingUpdate({
        update_id: 580,
        message: {
          message_id: 5201,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_redis_err',
          caption: 'Задача при збої Redis',
          photo: [{ file_id: 'f_re', file_unique_id: 'u_re', width: 800, height: 600 }],
        },
      });

      expect(res.createdTasks).toHaveLength(1);
      expect(projectBoardService.createDraftItem).toHaveBeenCalledTimes(1);
    });

    it('should preserve all previous photos when photo list expired and photoEntries are only in taskState', async () => {
      await service.setAwaitingTask(12345);
      (mockBlobService.upload as jest.Mock)
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/p1-keep.jpg')
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/p2-keep.jpg');

      mockPhotoFetch('photos/p1_keep.jpg', 970);

      await service.handleIncomingUpdate({
        update_id: 590,
        message: {
          message_id: 5301,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_expired_list',
          caption: 'Перше фото',
          photo: [{ file_id: 'fp1', file_unique_id: 'up1', width: 800, height: 600 }],
        },
      });

      // Simulate expired photo list while taskState still exists in memory
      const photosMap = (service as any).inMemoryMediaGroupPhotos as Map<string, any>;
      photosMap.clear();

      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest
            .fn()
            .mockResolvedValue({ ok: true, result: { file_path: 'photos/p2_keep.jpg' } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        });

      await service.handleIncomingUpdate({
        update_id: 591,
        message: {
          message_id: 5302,
          date: 1720000001,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_expired_list',
          photo: [{ file_id: 'fp2', file_unique_id: 'up2', width: 800, height: 600 }],
        },
      });

      expect(projectBoardService.updateDraftItem).toHaveBeenCalledTimes(1);
      const [, , updatedBody] = (projectBoardService.updateDraftItem as jest.Mock).mock.calls[0];
      expect(updatedBody).toContain('https://blob.vercel-storage.com/tasks/p1-keep.jpg');
      expect(updatedBody).toContain('https://blob.vercel-storage.com/tasks/p2-keep.jpg');
    });

    it('should merge distinct captions across photos in the same media group and update draft & confirmation', async () => {
      await service.setAwaitingTask(12345);
      (mockBlobService.upload as jest.Mock)
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/cap1.jpg')
        .mockResolvedValueOnce('https://blob.vercel-storage.com/tasks/cap2.jpg');

      (llmService.callAndParseJSON as jest.Mock)
        .mockResolvedValueOnce({ title: 'Перша назва', body: 'Перший опис' })
        .mockResolvedValueOnce({
          title: 'Обʼєднана назва',
          body: 'Перший підпис\nДругий підпис',
        });

      mockPhotoFetch('photos/cap1.jpg', 980);

      await service.handleIncomingUpdate({
        update_id: 600,
        message: {
          message_id: 5401,
          date: 1720000000,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_multi_caption',
          caption: 'Перший підпис',
          photo: [{ file_id: 'fc1', file_unique_id: 'uc1', width: 800, height: 600 }],
        },
      });

      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true, result: { file_path: 'photos/cap2.jpg' } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(16)),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({ ok: true }),
        });

      await service.handleIncomingUpdate({
        update_id: 601,
        message: {
          message_id: 5402,
          date: 1720000001,
          chat: { id: 12345, type: 'private' },
          from: { id: 12345, is_bot: false, first_name: 'Sergii' },
          media_group_id: 'mg_multi_caption',
          caption: 'Другий підпис',
          photo: [{ file_id: 'fc2', file_unique_id: 'uc2', width: 800, height: 600 }],
        },
      });

      expect(llmService.callAndParseJSON).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        expect.stringContaining('Перший підпис\nДругий підпис'),
        expect.any(Object)
      );
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/editMessageText'),
        expect.any(Object)
      );
      expect(projectBoardService.updateDraftItem).toHaveBeenCalledWith(
        'DI_mock_draft_id',
        'Обʼєднана назва',
        expect.stringContaining('Перший підпис\nДругий підпис')
      );
    });
  });
});
