import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LlmService } from '../llm/llm.service';
import { TranscriptionService } from './services/transcription.service';
import { TelegramProjectBoardService } from './services/telegram-project-board.service';
import { RedisReader } from '../common/helpers/redisReader';
import { BlobService } from '../blob/blob.service';
import { CatcastService } from '../catcast/catcast.service';
import { CatcastSyncService, DevicePairedNotification } from '../catcast/catcast-sync.service';
import {
  StructuredTaskResult,
  TelegramCallbackQuery,
  TelegramFileResponse,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramProcessingResult,
  TelegramReplyKeyboardMarkup,
  TelegramUpdate,
} from './interfaces/telegram.interface';

function escapeHtml(text: string): string {
  return (text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const MEDIA_GROUP_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MEDIA_GROUP_TTL_SECONDS = 120;
const MEDIA_GROUP_LOCK_TTL_SECONDS = 35;
const MEDIA_GROUP_LOCK_MAX_WAIT_MS = 26000;
const IN_MEMORY_PRUNE_THRESHOLD = 100;

interface MediaGroupPhotoEntry {
  messageId: number;
  url: string;
}

interface MediaGroupTaskState {
  itemId: string;
  draftIssueId?: string;
  url: string;
  title: string;
  structuredBody: string;
  hasCaption: boolean;
  captions?: string[];
  photoEntries?: MediaGroupPhotoEntry[];
  confirmationMessageId?: number;
}

const KEYBOARDS = {
  mainMenu: {
    inline_keyboard: [
      [
        { text: '📋 Задачі (GitHub)', callback_data: 'menu_tasks' },
        { text: '🐱 Доступ CatCast', callback_data: 'menu_catcast' },
      ],
      [{ text: 'ℹ️ Довідка', callback_data: 'menu_help' }],
    ],
  },
  tasksMenu: {
    inline_keyboard: [
      [
        { text: '🎙️ Створити задачу', callback_data: 'action_task_create' },
        { text: '❌ Скасувати', callback_data: 'action_task_cancel' },
      ],
      [{ text: '⬅️ Головне меню', callback_data: 'menu_main' }],
    ],
  },
  catcastMenu: {
    inline_keyboard: [
      [{ text: '📱 Дозволені пристрої', callback_data: 'catcast_devices_list' }],
      [{ text: 'ℹ️ Довідка по командах', callback_data: 'catcast_help' }],
      [{ text: '⬅️ Головне меню', callback_data: 'menu_main' }],
    ],
  },
};

@Injectable()
export class TelegramService implements OnModuleInit {
  private readonly logger = new Logger(TelegramService.name);
  private readonly inMemoryAwaitingTask = new Map<number | string, number>();
  private readonly inMemoryAwaitingDeviceRename = new Map<
    number | string,
    { deviceId: string | number; expiresAt: number }
  >();
  private readonly inMemorySeenMessages = new Map<string, number>();
  private readonly inMemoryActiveMediaGroups = new Map<string, number>();
  private readonly inMemoryMediaGroupPhotos = new Map<
    string,
    { entries: MediaGroupPhotoEntry[]; expiresAt: number }
  >();
  private readonly inMemoryMediaGroupCaptions = new Map<
    string,
    { caption: string; expiresAt: number }
  >();
  private readonly inMemoryMediaGroupTasks = new Map<
    string,
    { state: MediaGroupTaskState; expiresAt: number }
  >();
  private readonly inMemoryMediaGroupLocks = new Map<
    string,
    { token: string; expiresAt: number }
  >();

  constructor(
    private readonly configService: ConfigService,
    private readonly llmService: LlmService,
    private readonly transcriptionService: TranscriptionService,
    private readonly projectBoardService: TelegramProjectBoardService,
    @Optional() private readonly redisReader?: RedisReader,
    @Optional() private readonly blobService?: BlobService,
    @Optional() private readonly catcastService?: CatcastService,
    @Optional() private readonly catcastSyncService?: CatcastSyncService
  ) {}

  async onModuleInit() {
    await this.registerBotCommands();
    if (this.catcastService) {
      this.catcastService.setDeviceRequestNotifier(async request => {
        return this.notifyNewDeviceRequest(request);
      });
    }
    if (this.catcastSyncService) {
      this.catcastSyncService.setDevicePairedNotifier(async notification => {
        await this.notifyDevicesPaired(notification);
      });
    }
  }

  /**
   * Registers bot commands with Telegram so they appear in the chat Menu button.
   */
  async registerBotCommands(): Promise<void> {
    const token = this.getBotToken();
    if (!token) return;

    try {
      await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          commands: [
            { command: 'menu', description: '📱 Головне меню' },
            { command: 'task', description: '➕ Створити нову задачу' },
            { command: 'catcast', description: '🐱 Доступ CatCast' },
            { command: 'catcast_devices', description: '📱 Дозволені пристрої' },
            { command: 'cancel', description: '❌ Скасувати дію' },
            { command: 'help', description: 'ℹ️ Довідка' },
          ],
        }),
      });
      this.logger.log('Telegram bot menu commands registered successfully.');
    } catch (err: any) {
      this.logger.warn(`Failed to set Telegram bot commands: ${err.message}`);
    }
  }

  /**
   * Checks whether a chat is currently in the "awaiting task dictation" state.
   */
  async isAwaitingTask(chatId: number | string): Promise<boolean> {
    const memExpiry = this.inMemoryAwaitingTask.get(chatId);
    if (memExpiry && memExpiry > Date.now()) {
      return true;
    }

    if (this.redisReader) {
      const val = await this.redisReader.read(`telegram:awaiting_task:${chatId}`);
      if (val) {
        return true;
      }
    }

    return false;
  }

  /**
   * Sets the "awaiting task dictation" state for a chat (default 5 minutes TTL).
   */
  async setAwaitingTask(chatId: number | string, ttlSeconds = 300): Promise<void> {
    this.inMemoryAwaitingTask.set(chatId, Date.now() + ttlSeconds * 1000);
    if (this.redisReader) {
      await this.redisReader.write(`telegram:awaiting_task:${chatId}`, '1', ttlSeconds);
    }
  }

  /**
   * Clears the "awaiting task dictation" state for a chat.
   */
  async clearAwaitingTask(chatId: number | string): Promise<void> {
    this.inMemoryAwaitingTask.delete(chatId);
    if (this.redisReader) {
      await this.redisReader.delete(`telegram:awaiting_task:${chatId}`);
    }
  }

  /**
   * Checks if a chat is currently awaiting a CatCast device name input.
   */
  async getAwaitingDeviceRename(
    chatId: number | string
  ): Promise<{ deviceId: string | number } | null> {
    const mem = this.inMemoryAwaitingDeviceRename.get(chatId);
    if (mem && mem.expiresAt > Date.now()) {
      return { deviceId: mem.deviceId };
    }
    if (mem) {
      this.inMemoryAwaitingDeviceRename.delete(chatId);
    }

    if (this.redisReader) {
      const val = await this.redisReader.read(`telegram:awaiting_rename:${chatId}`);
      if (val) {
        return { deviceId: /^\d+$/.test(val) ? Number(val) : val };
      }
    }

    return null;
  }

  /**
   * Sets the "awaiting device rename" state for a chat (default 5 minutes TTL).
   */
  async setAwaitingDeviceRename(
    chatId: number | string,
    deviceId: string | number,
    ttlSeconds = 300
  ): Promise<void> {
    this.inMemoryAwaitingDeviceRename.set(chatId, {
      deviceId,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    if (this.redisReader) {
      await this.redisReader.write(
        `telegram:awaiting_rename:${chatId}`,
        String(deviceId),
        ttlSeconds
      );
    }
  }

  /**
   * Clears the "awaiting device rename" state for a chat.
   */
  async clearAwaitingDeviceRename(chatId: number | string): Promise<void> {
    this.inMemoryAwaitingDeviceRename.delete(chatId);
    if (this.redisReader) {
      await this.redisReader.delete(`telegram:awaiting_rename:${chatId}`);
    }
  }

  private async promptForDeviceRename(
    chatId: number | string,
    deviceId: string | number,
    label?: string
  ): Promise<void> {
    await this.setAwaitingDeviceRename(chatId, deviceId);
    const deviceHint = label
      ? `<b>${escapeHtml(label)}</b>`
      : `пристрою #${escapeHtml(String(deviceId))}`;
    await this.sendMessage(
      chatId,
      `✏️ <b>Введіть імʼя для ${deviceHint}</b>\n\n<i>Надішліть нову назву текстовим повідомленням протягом 5 хвилин або натисніть «Пропустити».</i>`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '⏭️ Пропустити', callback_data: 'catcast_dev_rename_skip' }]],
        },
      }
    );
  }

  /**
   * Verifies if a sender ID or username is permitted to interact with the bot.
   */
  isAuthorized(senderId?: number, username?: string): boolean {
    const authorizedIdsStr =
      this.configService.get<string>('BOARD_TELEGRAM_AUTHORIZED_USER_IDS')?.trim() ||
      this.configService.get<string>('TELEGRAM_AUTHORIZED_USER_IDS')?.trim();
    const authorizedUsernamesStr =
      this.configService.get<string>('BOARD_TELEGRAM_AUTHORIZED_USERNAMES')?.trim() ||
      this.configService.get<string>('TELEGRAM_AUTHORIZED_USERNAMES')?.trim();

    if (!authorizedIdsStr && !authorizedUsernamesStr) {
      return true;
    }

    if (authorizedIdsStr && senderId !== undefined) {
      const allowedIds = authorizedIdsStr.split(',').map(id => id.trim());
      if (allowedIds.includes(senderId.toString())) {
        return true;
      }
    }

    if (authorizedUsernamesStr && username) {
      const allowedUsernames = authorizedUsernamesStr
        .split(',')
        .map(u => u.trim().toLowerCase().replace(/^@/, ''));
      if (allowedUsernames.includes(username.toLowerCase().replace(/^@/, ''))) {
        return true;
      }
    }

    return false;
  }

  /**
   * Main entry point for processing incoming Telegram updates from the webhook.
   */
  async handleIncomingUpdate(update: TelegramUpdate): Promise<TelegramProcessingResult> {
    // 0. Handle inline keyboard callback queries
    if (update.callback_query) {
      return this.handleCallbackQuery(update.callback_query);
    }

    const createdTasks: Array<{
      title: string;
      itemId: string;
      senderId: string;
      username?: string;
      url?: string;
    }> = [];
    const message = update.message || update.edited_message;

    if (!message) {
      return { processed: 0, createdTasks: [] };
    }

    const chatId = message.chat.id;
    const senderId = message.from?.id;
    const username = message.from?.username;
    const senderLabel = username ? `@${username}` : senderId?.toString() || 'Unknown';

    // 1. Authorization check
    if (!this.isAuthorized(senderId, username)) {
      this.logger.warn(
        `Unauthorized Telegram message from ${senderLabel} (ID: ${senderId}). Ignoring.`
      );
      await this.sendMessage(
        chatId,
        '⛔ *Access Denied*\n\nYour Telegram account is not authorized to create tasks on this project board.'
      );
      return { processed: 1, createdTasks: [] };
    }

    const textTrimmed = (message.text || message.caption)?.trim() || '';

    // 2. Command handling: /menu
    if (textTrimmed === '/menu') {
      await this.sendMessage(chatId, this.getMainMenuText(), {
        parse_mode: 'HTML',
        reply_markup: KEYBOARDS.mainMenu,
      });
      return { processed: 1, createdTasks: [] };
    }

    // 3. Command handling: /start, /help
    if (textTrimmed === '/start' || textTrimmed === '/help') {
      const helpMessage =
        `👋 *AI Tasks Bot*\n\n` +
        `*Задачі на GitHub:*\n` +
        `• /task — створити нову задачу (голосом, текстом чи з фото)\n` +
        `• /cancel — скасувати створення задачі\n\n` +
        `*CatCast:*\n` +
        `• /catcast — керування доступом пристроїв\n` +
        `• /catcast_devices — список дозволених пристроїв\n` +
        `• /menu — відкрити меню з кнопками\n\n` +
        `Для скасування скористайтесь /cancel.`;
      await this.sendMessage(chatId, helpMessage, {
        parse_mode: 'Markdown',
        reply_markup: KEYBOARDS.mainMenu,
      });
      return { processed: 1, createdTasks: [] };
    }

    // 4. Command handling: /cancel
    if (textTrimmed === '/cancel') {
      const hadRename = await this.getAwaitingDeviceRename(chatId);
      await this.clearAwaitingTask(chatId);
      await this.clearAwaitingDeviceRename(chatId);
      await this.sendMessage(
        chatId,
        hadRename ? '❌ *Введення імені пристрою скасовано.*' : '❌ *Створення задачі скасовано.*'
      );
      return { processed: 1, createdTasks: [] };
    }

    // 5. CatCast Device Access commands
    if (textTrimmed === '/catcast' || textTrimmed.startsWith('/catcast_help')) {
      await this.sendMessage(chatId, this.getCatcastMenuText(), {
        parse_mode: 'HTML',
        reply_markup: KEYBOARDS.catcastMenu,
      });
      return { processed: 1, createdTasks: [] };
    }

    if (textTrimmed === '/catcast_devices' || textTrimmed.startsWith('/catcast_devices@')) {
      if (!this.catcastService) {
        await this.sendMessage(chatId, '⚠️ Сервіс CatCast наразі недоступний.');
        return { processed: 1, createdTasks: [] };
      }

      try {
        const devices = await this.catcastService.listAllowedDevices();
        const rendered = this.renderCatcastDeviceList(devices);
        await this.sendMessage(chatId, rendered.text, {
          parse_mode: 'HTML',
          reply_markup: rendered.markup,
        });
      } catch (err: any) {
        await this.sendMessage(
          chatId,
          `❌ Помилка завантаження дозволених пристроїв: ${escapeHtml(err.message)}`,
          { parse_mode: 'HTML' }
        );
      }
      return { processed: 1, createdTasks: [] };
    }

    if (textTrimmed.startsWith('/catcast_revoke')) {
      if (!this.catcastService) {
        await this.sendMessage(chatId, '⚠️ Сервіс CatCast наразі недоступний.');
        return { processed: 1, createdTasks: [] };
      }

      const idOrDevice = textTrimmed
        .replace(/^\/catcast_revoke_(@\w+)?/i, '')
        .replace(/^\/catcast_revoke(@\w+)?/i, '')
        .replace(/^_/, '')
        .trim();

      if (!idOrDevice) {
        await this.sendMessage(
          chatId,
          'ℹ️ Вкажіть ID або Device ID для відкликання: <code>/catcast_revoke_[ID]</code>',
          { parse_mode: 'HTML' }
        );
        return { processed: 1, createdTasks: [] };
      }

      try {
        const res = await this.catcastService.revokeDeviceAccess(idOrDevice);
        await this.sendMessage(
          chatId,
          `🚫 <b>Доступ для пристрою відкликано!</b>\n\n` +
            `📱 <b>${escapeHtml(res.model || res.deviceId)}</b>\n` +
            `🔑 Device ID: <code>${res.deviceId}</code>\n\n` +
            `Цей пристрій більше не має доступу без ключа.`,
          { parse_mode: 'HTML' }
        );
      } catch (err: any) {
        await this.sendMessage(
          chatId,
          `❌ Не вдалося відкликати доступ: ${escapeHtml(err.message)}`,
          { parse_mode: 'HTML' }
        );
      }
      return { processed: 1, createdTasks: [] };
    }

    // 6. Command handling: /task (Variant A prompt initiation)
    if (textTrimmed === '/task' || textTrimmed.startsWith('/task@')) {
      await this.setAwaitingTask(chatId);
      await this.sendMessage(
        chatId,
        '🎙️ *Записуйте голосове, фото з підписом або пишіть текст задачі...*\n\n_(Очікую ваше повідомлення протягом 5 хвилин)_'
      );
      return { processed: 1, createdTasks: [] };
    }

    // 6.5. Awaiting CatCast device rename input
    const awaitingRename = await this.getAwaitingDeviceRename(chatId);
    if (awaitingRename) {
      if (!textTrimmed) {
        await this.sendMessage(
          chatId,
          '⚠️ Надішліть текстове повідомлення з іменем пристрою або натисніть /cancel.'
        );
        return { processed: 1, createdTasks: [] };
      }
      await this.clearAwaitingDeviceRename(chatId);
      if (!this.catcastService) {
        await this.sendMessage(chatId, '⚠️ CatCast недоступний.');
        return { processed: 1, createdTasks: [] };
      }
      try {
        const updated = await this.catcastService.renameDevice(
          awaitingRename.deviceId,
          textTrimmed
        );
        await this.sendMessage(
          chatId,
          `✅ <b>Імʼя пристрою збережено:</b> ${escapeHtml(updated.customName || textTrimmed)}`,
          {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [{ text: '📱 Список пристроїв', callback_data: 'catcast_devices_list' }],
              ],
            },
          }
        );
      } catch (err: any) {
        await this.sendMessage(chatId, `❌ Помилка перейменування: ${err.message}`);
      }
      return { processed: 1, createdTasks: [] };
    }

    const hasPhoto = Array.isArray(message.photo) && message.photo.length > 0;
    const rawMediaGroupId = message.media_group_id;
    const mediaGroupId =
      hasPhoto && rawMediaGroupId && MEDIA_GROUP_ID_REGEX.test(rawMediaGroupId)
        ? rawMediaGroupId
        : undefined;

    // 7. Verification of Variant A: is the user currently awaiting task input or continuing an active media group?
    const isAwaiting = await this.isAwaitingTask(chatId);
    const isActiveGroup = mediaGroupId
      ? await this.hasActiveMediaGroup(chatId, mediaGroupId)
      : false;
    if (!isAwaiting && !isActiveGroup) {
      await this.sendMessage(
        chatId,
        'ℹ️ Щоб створити задачу, спочатку виберіть команду /task у меню або скористайтесь /menu.'
      );
      return { processed: 1, createdTasks: [] };
    }

    // 7.5. Idempotency / dedup in task-creation flow (after admission check so rejected messages don't block edited_message)
    if (message.message_id !== undefined) {
      const acquired = await this.tryAcquireSeenMessage(chatId, message.message_id);
      if (!acquired) {
        this.logger.debug(
          `Duplicate Telegram message ${message.message_id} in chat ${chatId}. Skipping.`
        );
        return { processed: 1, createdTasks: [] };
      }
    }

    if (mediaGroupId) {
      await this.setActiveMediaGroup(chatId, mediaGroupId);
    }

    // Clear awaiting state since input is now received
    await this.clearAwaitingTask(chatId);

    // 8. Extract attached photo (if present) and upload to Blob
    let attachedImageUrl: string | null = null;
    if (hasPhoto) {
      const largestPhoto = message.photo![message.photo!.length - 1];
      if (largestPhoto?.file_id) {
        this.logger.log(
          `Received photo from ${senderLabel} (file ID: ${largestPhoto.file_id}). Downloading...`
        );
        try {
          const photoBuffer = await this.downloadFile(largestPhoto.file_id);
          if (this.blobService) {
            const filename = `tasks/telegram-photo-${Date.now()}-${Math.random().toString(36).substring(2, 8)}.jpg`;
            attachedImageUrl = await this.blobService.upload(filename, photoBuffer, 'image/jpeg');
            this.logger.log(`Photo uploaded to Blob: ${attachedImageUrl}`);
          }
        } catch (photoErr: any) {
          this.logger.warn(`Failed to process photo attachment: ${photoErr.message}`);
        }
      }
    }

    // 8.5. Media group aggregation flow (multi-photo album -> single GitHub draft task)
    if (mediaGroupId) {
      if (attachedImageUrl) {
        await this.appendMediaGroupPhoto(chatId, mediaGroupId, {
          messageId: message.message_id,
          url: attachedImageUrl,
        });
      }
      if (textTrimmed) {
        await this.writeMediaGroupCaption(chatId, mediaGroupId, textTrimmed);
      }

      const lockToken = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const lockAcquired = await this.acquireMediaGroupLock(chatId, mediaGroupId, lockToken);
      if (!lockAcquired) {
        this.logger.warn(
          `Timed out waiting for media group lock (${chatId}:${mediaGroupId}). Skipping to avoid duplicate task.`
        );
        await this.setAwaitingTask(chatId);
        await this.sendMessage(
          chatId,
          '⚠️ Не вдалося прикріпити фото через тайм-аут обробки альбому. Спробуйте надіслати його ще раз.'
        );
        return { processed: 1, createdTasks: [] };
      }

      try {
        const taskState = await this.readMediaGroupTaskState(chatId, mediaGroupId);
        const listPhotoEntries = await this.readMediaGroupPhotos(chatId, mediaGroupId);
        const mergedPhotoEntries: MediaGroupPhotoEntry[] = [
          ...(taskState?.photoEntries ?? []),
          ...listPhotoEntries,
          ...(attachedImageUrl && message.message_id !== undefined
            ? [{ messageId: message.message_id, url: attachedImageUrl }]
            : []),
        ];
        const dedupedPhotoEntries = this.dedupeAndSortPhotoEntries(mergedPhotoEntries);
        const urls = dedupedPhotoEntries.map(entry => entry.url);
        const imagesSection = this.formatImagesSection(urls);

        if (!taskState) {
          const caption =
            textTrimmed || (await this.readMediaGroupCaption(chatId, mediaGroupId)) || '';
          if (!caption && urls.length === 0) {
            await this.sendMessage(
              chatId,
              '⚠️ Не вдалося розпізнати текст, фото або аудіо. Спробуйте ще раз через /task.'
            );
            return { processed: 1, createdTasks: [] };
          }

          const rawContent = caption || 'Задача зі знімком екрана / фотографією';
          this.logger.log(
            `Structuring media-group task for ${senderLabel}: "${rawContent.slice(0, 80)}..."`
          );
          const structured = await this.structureTaskWithLlm(rawContent);
          const finalBody = structured.body + imagesSection;

          const created = await this.projectBoardService.createDraftItem(
            structured.title,
            finalBody
          );
          const confirmationText = this.buildTaskConfirmationText(structured.title, created.url);
          const sentMsg = await this.sendMessage(chatId, confirmationText, {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [[{ text: '❌ Завершити', callback_data: 'action_task_cancel' }]],
            },
          });

          const newState: MediaGroupTaskState = {
            itemId: created.itemId,
            draftIssueId: created.draftIssueId,
            url: created.url,
            title: structured.title,
            structuredBody: structured.body,
            hasCaption: Boolean(caption),
            captions: caption ? [caption] : [],
            photoEntries: dedupedPhotoEntries,
            confirmationMessageId: sentMsg?.messageId,
          };
          try {
            await this.writeMediaGroupTaskState(chatId, mediaGroupId, newState);
          } catch (stateErr: any) {
            this.logger.warn(
              `Failed to persist media group task state (${chatId}:${mediaGroupId}), falling back to in-memory: ${stateErr.message}`
            );
            this.writeInMemoryMediaGroupTaskState(chatId, mediaGroupId, newState);
          }
          await this.setAwaitingTask(chatId);

          createdTasks.push({
            title: structured.title,
            itemId: created.itemId,
            senderId: senderId?.toString() || '',
            username,
            url: created.url,
          });

          return { processed: 1, createdTasks };
        }

        // Subsequent photo/caption in an existing media group: update existing draft item
        let captionToRestructure: string | undefined;
        if (textTrimmed) {
          const existingCaptions = taskState.captions ?? [];
          if (!taskState.hasCaption) {
            taskState.captions = [textTrimmed];
            taskState.hasCaption = true;
            captionToRestructure = textTrimmed;
          } else if (!existingCaptions.includes(textTrimmed)) {
            taskState.captions = [...existingCaptions, textTrimmed];
            captionToRestructure = taskState.captions.join('\n');
          }
        }

        if (captionToRestructure) {
          const structured = await this.structureTaskWithLlm(captionToRestructure);
          taskState.title = structured.title;
          taskState.structuredBody = structured.body;

          if (taskState.confirmationMessageId) {
            const updatedConfirmationText = this.buildTaskConfirmationText(
              taskState.title,
              taskState.url
            );
            await this.editMessageText(
              chatId,
              taskState.confirmationMessageId,
              updatedConfirmationText,
              {
                parse_mode: 'Markdown',
                reply_markup: {
                  inline_keyboard: [
                    [{ text: '❌ Завершити', callback_data: 'action_task_cancel' }],
                  ],
                },
              }
            );
          }
        }

        taskState.photoEntries = dedupedPhotoEntries;
        const finalBody = taskState.structuredBody + imagesSection;
        if (taskState.draftIssueId) {
          await this.projectBoardService.updateDraftItem(
            taskState.draftIssueId,
            taskState.title,
            finalBody
          );
        }

        try {
          await this.writeMediaGroupTaskState(chatId, mediaGroupId, taskState);
        } catch (stateErr: any) {
          this.logger.warn(
            `Failed to update media group task state (${chatId}:${mediaGroupId}), falling back to in-memory: ${stateErr.message}`
          );
          this.writeInMemoryMediaGroupTaskState(chatId, mediaGroupId, taskState);
        }
        await this.setAwaitingTask(chatId);

        return { processed: 1, createdTasks: [] };
      } finally {
        await this.releaseMediaGroupLock(chatId, mediaGroupId, lockToken);
      }
    }

    // 9. Extract text or transcribe audio
    let rawContent = textTrimmed;

    if (!rawContent && (message.voice || message.audio)) {
      const voiceObj = message.voice || message.audio;
      const fileId = voiceObj?.file_id;
      const mimeType = voiceObj?.mime_type || 'audio/ogg';

      if (fileId) {
        this.logger.log(
          `Received voice memo from ${senderLabel} (file ID: ${fileId}). Downloading audio...`
        );
        const audioBuffer = await this.downloadFile(fileId);
        this.logger.log(
          `Audio downloaded (${audioBuffer.length} bytes). Transcribing with Whisper...`
        );
        rawContent = await this.transcriptionService.transcribeAudio(audioBuffer, mimeType);
      }
    } else if (!rawContent && attachedImageUrl) {
      rawContent = 'Задача зі знімком екрана / фотографією';
    }

    if (!rawContent && !attachedImageUrl) {
      this.logger.debug(
        `No actionable text, photo, or voice content found in update from ${senderLabel}.`
      );
      await this.sendMessage(
        chatId,
        '⚠️ Не вдалося розпізнати текст, фото або аудіо. Спробуйте ще раз через /task.'
      );
      return { processed: 1, createdTasks: [] };
    }

    // 10. Structure task via LLM
    this.logger.log(`Structuring task for ${senderLabel}: "${rawContent.slice(0, 80)}..."`);
    const structured = await this.structureTaskWithLlm(rawContent);

    let finalBody = structured.body;
    if (attachedImageUrl) {
      finalBody += this.formatImagesSection([attachedImageUrl]);
    }

    // 11. Create Draft Item on GitHub Project Board #4
    const created = await this.projectBoardService.createDraftItem(structured.title, finalBody);
    createdTasks.push({
      title: structured.title,
      itemId: created.itemId,
      senderId: senderId?.toString() || '',
      username,
      url: created.url,
    });

    // 12. Keep awaiting mode active (+5 minutes) so the user can immediately add another task
    await this.setAwaitingTask(chatId);

    const confirmationText = this.buildTaskConfirmationText(structured.title, created.url);

    await this.sendMessage(chatId, confirmationText, {
      reply_markup: {
        inline_keyboard: [[{ text: '❌ Завершити', callback_data: 'action_task_cancel' }]],
      },
    });

    return { processed: 1, createdTasks };
  }

  /**
   * Processes inline keyboard button clicks.
   */
  async handleCallbackQuery(
    callbackQuery: TelegramCallbackQuery
  ): Promise<TelegramProcessingResult> {
    const senderId = callbackQuery.from?.id;
    const username = callbackQuery.from?.username;
    const senderLabel = username ? `@${username}` : senderId?.toString() || 'Unknown';
    const chatId = callbackQuery.message?.chat.id;
    const messageId = callbackQuery.message?.message_id;
    const data = callbackQuery.data || '';

    if (!this.isAuthorized(senderId, username)) {
      this.logger.warn(`Unauthorized callback query from ${senderLabel} (ID: ${senderId}).`);
      await this.answerCallbackQuery(callbackQuery.id, '⛔ Немає доступу');
      return { processed: 1, createdTasks: [] };
    }

    if (!chatId || !messageId) {
      await this.answerCallbackQuery(callbackQuery.id);
      return { processed: 1, createdTasks: [] };
    }

    if (data.startsWith('catcast_dev_approve:')) {
      const requestId = data.replace('catcast_dev_approve:', '').trim();
      const adminName = username ? `@${username}` : callbackQuery.from?.first_name || 'Адмін';

      if (!this.catcastService) {
        await this.answerCallbackQuery(callbackQuery.id, '⚠️ CatCast недоступний');
        return { processed: 1, createdTasks: [] };
      }

      try {
        const res = await this.catcastService.approveDeviceRequest(requestId, adminName);
        if (res.alreadyProcessed) {
          await this.answerCallbackQuery(callbackQuery.id, 'ℹ️ Заявку вже було оброблено');
        } else {
          await this.answerCallbackQuery(callbackQuery.id, '✅ Доступ надано');
        }

        const nowStr = new Date().toLocaleTimeString('uk-UA', {
          timeZone: 'Europe/Kyiv',
          hour: '2-digit',
          minute: '2-digit',
        });
        const currentText = callbackQuery.message?.text || '';
        const updatedText = `${currentText}\n\n✅ <b>Дозволено:</b> ${escapeHtml(adminName)} (${nowStr})`;
        await this.editMessageText(chatId, messageId, updatedText, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] },
        });

        if (!res.alreadyProcessed && res.device) {
          const label = res.device.model || res.device.platform || `#${res.device.id}`;
          await this.promptForDeviceRename(chatId, res.device.id, label);
        }
      } catch (err: any) {
        await this.answerCallbackQuery(callbackQuery.id, `❌ Помилка: ${err.message}`);
      }
      return { processed: 1, createdTasks: [] };
    }

    if (data === 'catcast_dev_rename_skip') {
      await this.clearAwaitingDeviceRename(chatId);
      await this.answerCallbackQuery(callbackQuery.id, '⏭️ Пропущено');
      await this.editMessageText(chatId, messageId, '⏭️ <i>Імʼя пристрою не змінено.</i>', {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] },
      });
      return { processed: 1, createdTasks: [] };
    }

    if (data.startsWith('catcast_dev_rename:')) {
      const deviceId = data.replace('catcast_dev_rename:', '').trim();
      if (!this.catcastService) {
        await this.answerCallbackQuery(callbackQuery.id, '⚠️ CatCast недоступний');
        return { processed: 1, createdTasks: [] };
      }
      await this.answerCallbackQuery(callbackQuery.id, '✏️ Введіть нове імʼя');
      await this.promptForDeviceRename(chatId, deviceId);
      return { processed: 1, createdTasks: [] };
    }

    if (data.startsWith('catcast_dev_deny:')) {
      const requestId = data.replace('catcast_dev_deny:', '').trim();
      const adminName = username ? `@${username}` : callbackQuery.from?.first_name || 'Адмін';

      if (!this.catcastService) {
        await this.answerCallbackQuery(callbackQuery.id, '⚠️ CatCast недоступний');
        return { processed: 1, createdTasks: [] };
      }

      try {
        const res = await this.catcastService.denyDeviceRequest(requestId, adminName);
        if (res.alreadyProcessed) {
          await this.answerCallbackQuery(callbackQuery.id, 'ℹ️ Заявку вже було оброблено');
        } else {
          await this.answerCallbackQuery(callbackQuery.id, '❌ Заявку відхилено');
        }

        const nowStr = new Date().toLocaleTimeString('uk-UA', {
          timeZone: 'Europe/Kyiv',
          hour: '2-digit',
          minute: '2-digit',
        });
        const currentText = callbackQuery.message?.text || '';
        const updatedText = `${currentText}\n\n❌ <b>Відхилено:</b> ${escapeHtml(adminName)} (${nowStr})`;
        await this.editMessageText(chatId, messageId, updatedText, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] },
        });
      } catch (err: any) {
        await this.answerCallbackQuery(callbackQuery.id, `❌ Помилка: ${err.message}`);
      }
      return { processed: 1, createdTasks: [] };
    }

    if (data.startsWith('catcast_dev_revoke:')) {
      const idOrDevice = data.replace('catcast_dev_revoke:', '').trim();
      if (!this.catcastService) {
        await this.answerCallbackQuery(callbackQuery.id, '⚠️ CatCast недоступний');
        return { processed: 1, createdTasks: [] };
      }

      try {
        await this.catcastService.revokeDeviceAccess(idOrDevice);
        await this.answerCallbackQuery(callbackQuery.id, '🚫 Доступ відкликано');
        const devices = await this.catcastService.listAllowedDevices();
        const rendered = this.renderCatcastDeviceList(devices);
        await this.editMessageText(chatId, messageId, rendered.text, {
          parse_mode: 'HTML',
          reply_markup: rendered.markup,
        });
      } catch (err: any) {
        await this.answerCallbackQuery(callbackQuery.id, `❌ Помилка: ${err.message}`);
      }
      return { processed: 1, createdTasks: [] };
    }

    await this.answerCallbackQuery(callbackQuery.id);

    switch (data) {
      case 'menu_main':
        await this.editMessageText(chatId, messageId, this.getMainMenuText(), {
          parse_mode: 'HTML',
          reply_markup: KEYBOARDS.mainMenu,
        });
        break;

      case 'menu_tasks':
        await this.editMessageText(chatId, messageId, this.getTasksMenuText(), {
          parse_mode: 'HTML',
          reply_markup: KEYBOARDS.tasksMenu,
        });
        break;

      case 'action_task_create':
        await this.setAwaitingTask(chatId);
        await this.sendMessage(
          chatId,
          '🎙️ <b>Записуйте голосове, фото з підписом або пишіть текст задачі...</b>\n\n<i>(Очікую ваше повідомлення протягом 5 хвилин)</i>',
          { parse_mode: 'HTML' }
        );
        break;

      case 'action_task_cancel':
        await this.clearAwaitingTask(chatId);
        await this.sendMessage(chatId, '❌ *Створення задачі скасовано.*');
        break;

      case 'menu_catcast':
        await this.editMessageText(chatId, messageId, this.getCatcastMenuText(), {
          parse_mode: 'HTML',
          reply_markup: KEYBOARDS.catcastMenu,
        });
        break;

      case 'catcast_devices_list':
        if (!this.catcastService) {
          await this.sendMessage(chatId, '⚠️ Сервіс CatCast наразі недоступний.');
          break;
        }
        try {
          const devices = await this.catcastService.listAllowedDevices();
          const rendered = this.renderCatcastDeviceList(devices);
          await this.editMessageText(chatId, messageId, rendered.text, {
            parse_mode: 'HTML',
            reply_markup: rendered.markup,
          });
        } catch (err: any) {
          await this.sendMessage(
            chatId,
            `❌ Помилка завантаження дозволених пристроїв: ${escapeHtml(err.message)}`,
            {
              parse_mode: 'HTML',
            }
          );
        }
        break;

      case 'catcast_help':
        await this.editMessageText(chatId, messageId, this.getCatcastHelpText(), {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[{ text: '⬅️ До меню CatCast', callback_data: 'menu_catcast' }]],
          },
        });
        break;

      case 'menu_help':
        await this.editMessageText(chatId, messageId, this.getGeneralHelpText(), {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[{ text: '⬅️ Головне меню', callback_data: 'menu_main' }]],
          },
        });
        break;

      default:
        this.logger.debug(`Unhandled callback query data: ${data}`);
        break;
    }

    return { processed: 1, createdTasks: [] };
  }

  getMainMenuText(): string {
    return (
      `🤖 <b>Головне меню</b>\n\n` +
      `👋 Вітаю в панелі керування! Оберіть розділ:\n\n` +
      `• <b>Задачі (GitHub)</b> — додавання задач голосом або текстом\n` +
      `• <b>Ключі CatCast</b> — керування доступом для додатків`
    );
  }

  getTasksMenuText(): string {
    return (
      `📋 <b>Керування задачами (GitHub)</b>\n\n` +
      `Створюйте задачі на дошці проєкту голосом, текстом або скріншотом.\n\n` +
      `Оберіть дію нижче:`
    );
  }

  getCatcastMenuText(): string {
    return (
      `🐱 <b>Управління доступом CatCast</b>\n\n` +
      `Адміністрування доступу пристроїв (Android TV, Tizen, Web) за Device ID.\n\n` +
      `• Нові пристрої надсилають запит на підтвердження при спробі входу.\n` +
      `• Підтвердження або відхилення здійснюється кнопками в цьому чаті.\n\n` +
      `Оберіть дію нижче:`
    );
  }

  getCatcastHelpText(): string {
    return (
      `🐱 <b>Команди доступу CatCast:</b>\n\n` +
      `• <code>/catcast_devices</code> — список дозволених пристроїв\n` +
      `• <code>/catcast_revoke_[ID]</code> — відкликати доступ пристрою`
    );
  }

  getGeneralHelpText(): string {
    return (
      `ℹ️ <b>Довідка по боту</b>\n\n` +
      `<b>Доступні команди:</b>\n` +
      `• /menu — Головне меню з інтерактивними кнопками\n` +
      `• /task — Створити задачу на дошці\n` +
      `• /cancel — Скасувати дію\n` +
      `• /catcast — Меню доступу CatCast\n` +
      `• /catcast_devices — Список дозволених пристроїв\n` +
      `• /catcast_revoke_[ID] — Відкликати доступ`
    );
  }

  /**
   * Renders a list of allowed CatCast devices with revocation buttons.
   */
  renderCatcastDeviceList(devices: any[]): {
    text: string;
    markup: TelegramInlineKeyboardMarkup;
  } {
    if (!devices || devices.length === 0) {
      return {
        text: '📱 <b>Дозволені пристрої CatCast</b>\n\nНаразі немає жодного дозволеного пристрою.',
        markup: {
          inline_keyboard: [[{ text: '⬅️ До CatCast', callback_data: 'menu_catcast' }]],
        },
      };
    }

    let text = `📱 <b>Дозволені пристрої CatCast (${devices.length})</b>\n\n`;
    const keyboardRows: TelegramInlineKeyboardButton[][] = [];

    devices.forEach((dev, idx) => {
      const deviceTitle = dev.deviceName || dev.model || 'Пристрій';
      const titleParts = [deviceTitle, dev.os, dev.browser]
        .filter((part): part is string => Boolean(part && String(part).trim()))
        .map(part => escapeHtml(String(part).trim()));
      const platform = escapeHtml(dev.platform || 'unknown');
      const devId = dev.deviceId || '';
      const deviceIdShort = escapeHtml(
        devId.length > 20 ? `${devId.slice(0, 10)}...${devId.slice(-6)}` : devId
      );
      const location = [dev.city, dev.country].filter(Boolean).join(', ');
      const syncStr = dev.syncLastSeenAt
        ? new Date(dev.syncLastSeenAt).toLocaleString('uk-UA', {
            timeZone: 'Europe/Kyiv',
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
          })
        : null;

      const customName = dev.customName ? escapeHtml(String(dev.customName).trim()) : '';
      if (customName) {
        text += `<b>${idx + 1}. ${customName}</b>\n`;
        text += `   ${titleParts.join(' • ')}\n`;
      } else {
        text += `<b>${idx + 1}. ${titleParts.join(' • ')}</b>\n`;
      }
      text += `   <code>${deviceIdShort}</code> • <i>${platform}</i>\n`;
      if (syncStr || location) {
        const syncPart = syncStr ? `Остання синхр.: ${syncStr}` : 'Не синхронізувався';
        const locPart = location ? ` • ${escapeHtml(location)}` : '';
        text += `   <i>${syncPart}${locPart}</i>\n`;
      }
      text += `   <i>Схвалено: ${new Date(dev.createdAt).toLocaleDateString('uk-UA')}</i>\n\n`;

      keyboardRows.push([
        {
          text: `✏️ Імʼя #${idx + 1}`,
          callback_data: `catcast_dev_rename:${dev.id}`,
        },
        {
          text: `🚫 Відкликати #${idx + 1}`,
          callback_data: `catcast_dev_revoke:${dev.id}`,
        },
      ]);
    });

    keyboardRows.push([{ text: '⬅️ До CatCast', callback_data: 'menu_catcast' }]);

    return {
      text,
      markup: { inline_keyboard: keyboardRows },
    };
  }

  /**
   * Sends a notification to the admin chat about a new pending device request.
   */
  async notifyNewDeviceRequest(request: {
    id: string;
    deviceId: string;
    platform: string;
    model?: string | null;
    os?: string | null;
    code?: string | null;
    createdAt: Date;
  }): Promise<{ messageId?: number; chatId?: string } | void> {
    const adminChatId =
      this.configService.get<string>('CATCAST_ADMIN_CHAT_ID')?.trim() ||
      this.configService.get<string>('TELEGRAM_DEFAULT_CHAT_ID')?.trim() ||
      '1252877';

    const createdTimeStr = new Date(request.createdAt).toLocaleString('uk-UA', {
      timeZone: 'Europe/Kyiv',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

    const codeHeader = request.code ? `🔑 <b>Код: ${escapeHtml(request.code)}</b>\n\n` : '';

    const text =
      `${codeHeader}` +
      `📺 <b>Нова заявка на доступ до CatCast</b>\n` +
      `📱 <b>Пристрій:</b> <code>${escapeHtml(request.model || 'Невідомий')}</code>\n` +
      `💻 <b>ОС:</b> <code>${escapeHtml(request.os || '-')}</code>\n` +
      `🌐 <b>Платформа:</b> <code>${escapeHtml(request.platform)}</code>\n` +
      `🔑 <b>Device ID:</b> <code>${escapeHtml(request.deviceId)}</code>\n` +
      `⏱ <b>Час:</b> ${createdTimeStr} <i>(діє 30 хв)</i>`;

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [
          { text: '✅ Дозволити', callback_data: `catcast_dev_approve:${request.id}` },
          { text: '❌ Відхилити', callback_data: `catcast_dev_deny:${request.id}` },
        ],
      ],
    };

    const sent = await this.sendMessage(adminChatId, text, {
      parse_mode: 'HTML',
      reply_markup: keyboard,
    });

    if (sent && sent.messageId) {
      return {
        messageId: sent.messageId,
        chatId: sent.chatId ? String(sent.chatId) : adminChatId,
      };
    }
  }

  /**
   * Sends an informational notification to the admin chat when two CatCast devices are paired for sync.
   */
  async notifyDevicesPaired(notification: DevicePairedNotification): Promise<void> {
    const adminChatId =
      this.configService.get<string>('CATCAST_ADMIN_CHAT_ID')?.trim() ||
      this.configService.get<string>('TELEGRAM_DEFAULT_CHAT_ID')?.trim() ||
      '1252877';

    const text =
      `🔗 <b>Синхронізація CatCast: пристрої об’єднано</b>\n\n` +
      `👤 <b>Профіль:</b> <code>${escapeHtml(notification.profileId)}</code>\n` +
      `📱 <b>Ініціатор (A):</b> ${escapeHtml(notification.initiatorDevice.label)}\n` +
      `   <code>${escapeHtml(notification.initiatorDevice.deviceId)}</code>\n` +
      `📺 <b>Підключено (B):</b> ${escapeHtml(notification.targetDevice.label)}\n` +
      `   <code>${escapeHtml(notification.targetDevice.deviceId)}</code>`;

    await this.sendMessage(adminChatId, text, {
      parse_mode: 'HTML',
    });
  }

  /**
   * Formats raw dictation into a structured task specification using LLM
   * while preserving original wording and making only minimal corrections.
   */
  async structureTaskWithLlm(dictation: string): Promise<StructuredTaskResult> {
    const systemPrompt = `You are a careful assistant that captures tasks from spoken voice notes or text dictation.
Your goal is to preserve the user's original wording, meaning, and details as intact as possible, making ONLY minimal corrections.

CRITICAL RULES:
1. LANGUAGE: Keep BOTH "title" and "body" in the EXACT SAME LANGUAGE as the user's input (e.g. Ukrainian if dictated in Ukrainian, English if in English). Never translate to another language.
2. TITLE: A short, clear phrase (max 70-80 characters) derived directly from the user's own words.
   - FORBIDDEN: Do NOT use Conventional Commits prefixes ("feat:", "fix:", "chore:", "docs:", "feat(...):", etc.) or any artificial tags/prefixes.
3. BODY: Preserve the user's original wording, meaning, and details as intact as possible.
   - ONLY fix obvious grammar, spelling, punctuation, and speech-to-text (STT) transcription errors, and form clean sentences/paragraphs.
   - FORBIDDEN: Do NOT use template sections ("## Огляд", "## Overview", "## Завдання", "## Objectives", "## Контекст", "## Details", "## Суть ідеї"), "- [ ]" checklists, or bot footers.
   - Do NOT paraphrase, summarize into checklists, add unmentioned context, or invent action steps.

RESPONSE FORMAT:
You MUST output ONLY a valid JSON object matching this structure:
{
  "title": "short clear title in the same language as input",
  "body": "minimally corrected original text"
}`;

    const userPrompt = `Here is the user's raw dictation:\n\n"${dictation}"`;

    try {
      const parsed = await this.llmService.callAndParseJSON<StructuredTaskResult>(
        systemPrompt,
        userPrompt,
        { temperature: 0.1 }
      );

      if (typeof parsed?.title === 'string' && typeof parsed?.body === 'string') {
        const trimmedTitle = parsed.title.trim();
        const trimmedBody = parsed.body.trim();
        if (trimmedTitle && trimmedBody) {
          return { title: trimmedTitle, body: trimmedBody };
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `Failed to structure task with LLM: ${err.message}. Using fallback formatting.`
      );
    }

    // Fallback: preserve original dictation with first line as title
    const trimmedDictation = dictation.trim();
    const firstLine = trimmedDictation.split('\n')[0]?.trim().slice(0, 80);
    return {
      title: firstLine || 'Нова задача',
      body: trimmedDictation,
    };
  }

  private getBotToken(): string | undefined {
    return (
      this.configService.get<string>('BOARD_TELEGRAM_BOT_TOKEN') ||
      this.configService.get<string>('TELEGRAM_BOT_TOKEN')
    );
  }

  /**
   * Downloads a file from Telegram by its fileId and returns its Buffer.
   */
  async downloadFile(fileId: string): Promise<Buffer> {
    const token = this.getBotToken();
    if (!token) {
      this.logger.warn('TELEGRAM_BOT_TOKEN not configured. Returning mock audio buffer.');
      return Buffer.from('mock-audio-buffer');
    }

    // 1. Get file path from Telegram
    const getFileUrl = `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`;
    const infoRes = await fetch(getFileUrl);
    if (!infoRes.ok) {
      const err = await infoRes.text();
      this.logger.error(
        `Failed to get file metadata from Telegram (HTTP ${infoRes.status}): ${err}`
      );
      throw new Error(`Telegram getFile failed: HTTP ${infoRes.status}`);
    }

    const infoData = (await infoRes.json()) as TelegramFileResponse;
    const filePath = infoData.result?.file_path;
    if (!filePath) {
      throw new Error(`Telegram getFile response did not contain file_path for file ID ${fileId}`);
    }

    const fileUrl = `https://api.telegram.org/file/bot${token}/${filePath}`;
    const fileRes = await fetch(fileUrl);
    if (!fileRes.ok) {
      throw new Error(`Failed to download audio from Telegram CDN (HTTP ${fileRes.status})`);
    }

    const arrayBuffer = await fileRes.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /**
   * Answers a callback query from an inline keyboard.
   */
  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    const token = this.getBotToken();
    if (!token) return;

    try {
      await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callback_query_id: callbackQueryId,
          text,
        }),
      });
    } catch (err: any) {
      this.logger.warn(`Failed to answer callback query: ${err.message}`);
    }
  }

  /**
   * Edits the text of a message previously sent by the bot.
   */
  async editMessageText(
    chatId: number | string,
    messageId: number,
    text: string,
    options: {
      parse_mode?: string;
      reply_markup?: TelegramInlineKeyboardMarkup;
    } = { parse_mode: 'HTML' }
  ): Promise<void> {
    const token = this.getBotToken();
    if (!token) return;

    const url = `https://api.telegram.org/bot${token}/editMessageText`;

    try {
      const payload: Record<string, any> = {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: options.parse_mode,
      };
      if (options.reply_markup) {
        payload.reply_markup = options.reply_markup;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.text();
        this.logger.warn(`editMessageText failed (HTTP ${res.status}): ${err}`);
      }
    } catch (err: any) {
      this.logger.warn(`Error editing Telegram message: ${err.message}`);
    }
  }

  /**
   * Sends a message to a Telegram chat using Telegram Bot API.
   */
  async sendMessage(
    chatId: number | string,
    text: string,
    options: {
      parse_mode?: string;
      reply_markup?: TelegramInlineKeyboardMarkup | TelegramReplyKeyboardMarkup;
    } = { parse_mode: 'Markdown' }
  ): Promise<{ messageId?: number; chatId?: string | number } | undefined> {
    const token = this.getBotToken();
    if (!token) {
      this.logger.warn(
        `Neither BOARD_TELEGRAM_BOT_TOKEN nor TELEGRAM_BOT_TOKEN configured. Skipping sendMessage to chat ${chatId}.`
      );
      return;
    }

    const url = `https://api.telegram.org/bot${token}/sendMessage`;

    try {
      const payload: Record<string, any> = {
        chat_id: chatId,
        text,
        parse_mode: options.parse_mode,
      };
      if (options.reply_markup) {
        payload.reply_markup = options.reply_markup;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.text();
        this.logger.error(
          `Failed to send Telegram message to chat ${chatId} (HTTP ${res.status}): ${err}`
        );

        // Fallback: If Telegram rejected due to markdown/entity parsing error, retry as plain text
        if (options.parse_mode && err.includes("can't parse entities")) {
          this.logger.warn(`Retrying sending Telegram message to chat ${chatId} as plain text...`);
          try {
            const fallbackPayload: Record<string, any> = { chat_id: chatId, text };
            if (options.reply_markup) {
              fallbackPayload.reply_markup = options.reply_markup;
            }
            const fallbackRes = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(fallbackPayload),
            });
            if (fallbackRes.ok) {
              try {
                const fallbackData = (await fallbackRes.json()) as any;
                return {
                  messageId: fallbackData?.result?.message_id,
                  chatId: fallbackData?.result?.chat?.id,
                };
              } catch {
                // ignore json parse error
              }
            }
          } catch {
            // ignore retry error
          }
        }
      } else {
        this.logger.log(`Telegram message sent successfully to chat ${chatId}`);
        try {
          const data = (await res.json()) as any;
          return {
            messageId: data?.result?.message_id,
            chatId: data?.result?.chat?.id,
          };
        } catch {
          // ignore json parse error
        }
      }
    } catch (err: any) {
      this.logger.error(`Error sending Telegram message: ${err.message}`);
    }
  }

  private async tryAcquireSeenMessage(
    chatId: number | string,
    messageId: number
  ): Promise<boolean> {
    const key = `telegram:msg:seen:${chatId}:${messageId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        const res = await redis.set(key, '1', { nx: true, ex: MEDIA_GROUP_TTL_SECONDS });
        return res === 'OK';
      } catch (err: any) {
        this.logger.warn(
          `Redis error in tryAcquireSeenMessage (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const now = Date.now();
    const expiry = this.inMemorySeenMessages.get(key);
    if (expiry !== undefined) {
      if (expiry > now) {
        return false;
      }
      this.inMemorySeenMessages.delete(key);
    }
    this.pruneExpiredEntries(this.inMemorySeenMessages, now);
    this.inMemorySeenMessages.set(key, now + MEDIA_GROUP_TTL_SECONDS * 1000);
    return true;
  }

  private async hasActiveMediaGroup(
    chatId: number | string,
    mediaGroupId?: string
  ): Promise<boolean> {
    if (!mediaGroupId) return false;
    const key = `telegram:mg:active:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        const val = await redis.get(key);
        if (val) return true;
      } catch (err: any) {
        this.logger.warn(
          `Redis error in hasActiveMediaGroup (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const expiry = this.inMemoryActiveMediaGroups.get(key);
    if (expiry && expiry > Date.now()) {
      return true;
    }
    this.inMemoryActiveMediaGroups.delete(key);
    return false;
  }

  private async setActiveMediaGroup(chatId: number | string, mediaGroupId: string): Promise<void> {
    const key = `telegram:mg:active:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        await redis.set(key, '1', { ex: MEDIA_GROUP_TTL_SECONDS });
        return;
      } catch (err: any) {
        this.logger.warn(
          `Redis error in setActiveMediaGroup (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const now = Date.now();
    this.pruneExpiredEntries(this.inMemoryActiveMediaGroups, now);
    this.inMemoryActiveMediaGroups.set(key, now + MEDIA_GROUP_TTL_SECONDS * 1000);
  }

  private async appendMediaGroupPhoto(
    chatId: number | string,
    mediaGroupId: string,
    entry: MediaGroupPhotoEntry
  ): Promise<void> {
    const key = `telegram:mg:photos:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        await redis.rpush(key, JSON.stringify(entry));
        await redis.expire(key, MEDIA_GROUP_TTL_SECONDS);
        return;
      } catch (err: any) {
        this.logger.warn(
          `Redis error in appendMediaGroupPhoto (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const now = Date.now();
    this.pruneExpiredEntries(this.inMemoryMediaGroupPhotos, now);
    const existing = this.inMemoryMediaGroupPhotos.get(key);
    const entries = existing && existing.expiresAt > now ? existing.entries : [];
    entries.push(entry);
    this.inMemoryMediaGroupPhotos.set(key, {
      entries,
      expiresAt: now + MEDIA_GROUP_TTL_SECONDS * 1000,
    });
  }

  private async readMediaGroupPhotos(
    chatId: number | string,
    mediaGroupId: string
  ): Promise<MediaGroupPhotoEntry[]> {
    const key = `telegram:mg:photos:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        const rawList = await redis.lrange(key, 0, -1);
        const parsed: MediaGroupPhotoEntry[] = [];
        for (const item of rawList || []) {
          try {
            const obj = typeof item === 'string' ? JSON.parse(item) : item;
            if (obj && typeof obj.url === 'string' && typeof obj.messageId === 'number') {
              parsed.push({ messageId: obj.messageId, url: obj.url });
            }
          } catch {
            // ignore malformed entry
          }
        }
        if (parsed.length > 0) {
          return parsed;
        }
      } catch (err: any) {
        this.logger.warn(
          `Redis error in readMediaGroupPhotos (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const existing = this.inMemoryMediaGroupPhotos.get(key);
    if (existing && existing.expiresAt > Date.now()) {
      return [...existing.entries];
    }
    this.inMemoryMediaGroupPhotos.delete(key);
    return [];
  }

  private async writeMediaGroupCaption(
    chatId: number | string,
    mediaGroupId: string,
    caption: string
  ): Promise<void> {
    const key = `telegram:mg:caption:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        await redis.set(key, caption, { ex: MEDIA_GROUP_TTL_SECONDS });
        return;
      } catch (err: any) {
        this.logger.warn(
          `Redis error in writeMediaGroupCaption (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const now = Date.now();
    this.pruneExpiredEntries(this.inMemoryMediaGroupCaptions, now);
    this.inMemoryMediaGroupCaptions.set(key, {
      caption,
      expiresAt: now + MEDIA_GROUP_TTL_SECONDS * 1000,
    });
  }

  private async readMediaGroupCaption(
    chatId: number | string,
    mediaGroupId: string
  ): Promise<string | null> {
    const key = `telegram:mg:caption:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        const val = await redis.get<string>(key);
        if (typeof val === 'string') {
          return val;
        }
      } catch (err: any) {
        this.logger.warn(
          `Redis error in readMediaGroupCaption (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const existing = this.inMemoryMediaGroupCaptions.get(key);
    if (existing && existing.expiresAt > Date.now()) {
      return existing.caption;
    }
    this.inMemoryMediaGroupCaptions.delete(key);
    return null;
  }

  private async readMediaGroupTaskState(
    chatId: number | string,
    mediaGroupId: string
  ): Promise<MediaGroupTaskState | null> {
    const key = `telegram:mg:task:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        const raw = await redis.get(key);
        if (raw) {
          try {
            return (typeof raw === 'string' ? JSON.parse(raw) : raw) as MediaGroupTaskState;
          } catch {
            return null;
          }
        }
      } catch (err: any) {
        this.logger.warn(
          `Redis error in readMediaGroupTaskState (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    const existing = this.inMemoryMediaGroupTasks.get(key);
    if (existing && existing.expiresAt > Date.now()) {
      return { ...existing.state };
    }
    this.inMemoryMediaGroupTasks.delete(key);
    return null;
  }

  private writeInMemoryMediaGroupTaskState(
    chatId: number | string,
    mediaGroupId: string,
    state: MediaGroupTaskState
  ): void {
    const key = `telegram:mg:task:${chatId}:${mediaGroupId}`;
    const now = Date.now();
    this.pruneExpiredEntries(this.inMemoryMediaGroupTasks, now);
    this.inMemoryMediaGroupTasks.set(key, {
      state: { ...state },
      expiresAt: now + MEDIA_GROUP_TTL_SECONDS * 1000,
    });
  }

  private async writeMediaGroupTaskState(
    chatId: number | string,
    mediaGroupId: string,
    state: MediaGroupTaskState
  ): Promise<void> {
    const key = `telegram:mg:task:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        await redis.set(key, JSON.stringify(state), { ex: MEDIA_GROUP_TTL_SECONDS });
        return;
      } catch (err: any) {
        this.logger.warn(
          `Redis error in writeMediaGroupTaskState (${key}), falling back to in-memory: ${err.message}`
        );
      }
    }

    this.writeInMemoryMediaGroupTaskState(chatId, mediaGroupId, state);
  }

  private async acquireMediaGroupLock(
    chatId: number | string,
    mediaGroupId: string,
    lockToken: string
  ): Promise<boolean> {
    const lockKey = `telegram:mg:lock:${chatId}:${mediaGroupId}`;
    const deadline = Date.now() + MEDIA_GROUP_LOCK_MAX_WAIT_MS;
    let useRedis = Boolean(this.redisReader?.redis);

    while (true) {
      if (useRedis && this.redisReader?.redis) {
        try {
          const res = await this.redisReader.redis.set(lockKey, lockToken, {
            nx: true,
            ex: MEDIA_GROUP_LOCK_TTL_SECONDS,
          });
          if (res === 'OK') return true;
        } catch (err: any) {
          this.logger.warn(
            `Redis error in acquireMediaGroupLock (${lockKey}), falling back to in-memory: ${err.message}`
          );
          useRedis = false;
          continue;
        }
      } else {
        const now = Date.now();
        this.pruneExpiredEntries(this.inMemoryMediaGroupLocks, now);
        const existing = this.inMemoryMediaGroupLocks.get(lockKey);
        if (!existing || existing.expiresAt <= now) {
          this.inMemoryMediaGroupLocks.set(lockKey, {
            token: lockToken,
            expiresAt: now + MEDIA_GROUP_LOCK_TTL_SECONDS * 1000,
          });
          return true;
        }
      }

      if (Date.now() >= deadline) {
        return false;
      }

      const backoffMs = 250 + Math.floor(Math.random() * 100);
      await new Promise(resolve => setTimeout(resolve, backoffMs));
    }
  }

  private async releaseMediaGroupLock(
    chatId: number | string,
    mediaGroupId: string,
    lockToken: string
  ): Promise<void> {
    const lockKey = `telegram:mg:lock:${chatId}:${mediaGroupId}`;
    const redis = this.redisReader?.redis;
    if (redis) {
      try {
        await redis.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          [lockKey],
          [lockToken]
        );
      } catch (err: any) {
        this.logger.warn(`Failed to release media group lock (${lockKey}): ${err.message}`);
      }
    }

    const existing = this.inMemoryMediaGroupLocks.get(lockKey);
    if (existing?.token === lockToken) {
      this.inMemoryMediaGroupLocks.delete(lockKey);
    }
  }

  private pruneExpiredEntries<K, V extends number | { expiresAt: number }>(
    map: Map<K, V>,
    now = Date.now(),
    threshold = IN_MEMORY_PRUNE_THRESHOLD
  ): void {
    if (map.size < threshold) return;
    for (const [key, val] of map.entries()) {
      const expiresAt = typeof val === 'number' ? val : val.expiresAt;
      if (expiresAt <= now) {
        map.delete(key);
      }
    }
  }

  private dedupeAndSortPhotoEntries(entries: MediaGroupPhotoEntry[]): MediaGroupPhotoEntry[] {
    const sorted = [...entries].sort((a, b) => a.messageId - b.messageId);
    const seenIds = new Set<number>();
    const seenUrls = new Set<string>();
    const deduped: MediaGroupPhotoEntry[] = [];

    for (const entry of sorted) {
      if (seenIds.has(entry.messageId) || seenUrls.has(entry.url)) {
        continue;
      }
      seenIds.add(entry.messageId);
      seenUrls.add(entry.url);
      deduped.push(entry);
    }

    return deduped;
  }

  private formatImagesSection(urls: string[]): string {
    if (urls.length === 0) return '';
    if (urls.length === 1) {
      return `\n\n### 🖼️ Прикріплене зображення\n![Прикріплене зображення](${urls[0]})`;
    }
    return (
      '\n\n### 🖼️ Прикріплені зображення\n' +
      urls.map((u, i) => `![Зображення ${i + 1}](${u})`).join('\n')
    );
  }

  private buildTaskConfirmationText(title: string, url: string): string {
    return (
      `📌 *${title}*\n\n` +
      `🔗 [Відкрити задачу](${url})\n\n` +
      `🎙️ *Можете одразу надсилати наступну задачу* _(тайм-аут оновлено на 5 хвилин, або /cancel для виходу)_`
    );
  }
}
