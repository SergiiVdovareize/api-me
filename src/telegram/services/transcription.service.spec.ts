import { TranscriptionService } from './transcription.service';
import { ConfigService } from '@nestjs/config';

describe('TranscriptionService (Telegram)', () => {
  let service: TranscriptionService;
  let configService: ConfigService;
  const originalFetch = global.fetch;

  beforeEach(() => {
    configService = {
      get: jest.fn(),
    } as any;
    service = new TranscriptionService(configService);
    jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);
    jest.clearAllMocks();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('should return fallback message when neither GROQ_API_KEY nor OPENAI_API_KEY is configured', async () => {
    (configService.get as jest.Mock).mockReturnValue(undefined);

    const result = await service.transcribeAudio(Buffer.from('fake-audio'));
    expect(result).toContain(
      'Voice memo recorded, but Whisper transcription API key is not configured.'
    );
  });

  it('should call Groq Whisper API when GROQ_API_KEY is configured', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'GROQ_API_KEY') return 'gsk-test-key';
      return undefined;
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValueOnce({ text: 'Створити задачу на оновлення стилів' }),
    } as any);

    const result = await service.transcribeAudio(Buffer.from('audio-bytes'), 'audio/ogg');
    expect(result).toBe('Створити задачу на оновлення стилів');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.groq.com/openai/v1/audio/transcriptions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer gsk-test-key',
        }),
      })
    );
  });

  it('should call OpenAI Whisper API when only OPENAI_API_KEY is configured (with m4a)', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'OPENAI_API_KEY') return 'sk-openai-key';
      return undefined;
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValueOnce({ text: 'Implement auth token refresh' }),
    } as any);

    const result = await service.transcribeAudio(Buffer.from('audio-bytes'), 'audio/m4a');
    expect(result).toBe('Implement auth token refresh');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.openai.com/v1/audio/transcriptions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-openai-key',
        }),
      })
    );
  });

  it('should call Mistral Voxtral API when MISTRAL_API_KEY is configured', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'MISTRAL_API_KEY') return 'test-mistral-key';
      return undefined;
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValueOnce({ text: 'Перевірити статус замовлення' }),
    } as any);

    const result = await service.transcribeAudio(Buffer.from('audio-bytes'), 'audio/ogg');
    expect(result).toBe('Перевірити статус замовлення');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.mistral.ai/v1/audio/transcriptions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-mistral-key',
        }),
      })
    );
  });

  it('should discover indexed MISTRAL_API_KEY_1 when base MISTRAL_API_KEY is absent', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'MISTRAL_API_KEY_1') return 'indexed-mistral-key-1';
      return undefined;
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValueOnce({ text: 'Створити баг-репорт' }),
    } as any);

    const result = await service.transcribeAudio(Buffer.from('audio-bytes'), 'audio/ogg');
    expect(result).toBe('Створити баг-репорт');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.mistral.ai/v1/audio/transcriptions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer indexed-mistral-key-1',
        }),
      })
    );
  });

  it('should throw an error when API responds with non-ok status', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'GROQ_API_KEY') return 'gsk-test-key';
      return undefined;
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: jest.fn().mockResolvedValueOnce('Invalid API Key'),
    } as any);

    await expect(service.transcribeAudio(Buffer.from('audio-bytes'))).rejects.toThrow(
      'Audio transcription API failed: HTTP 401'
    );
  });

  it('should fall back to the next provider when the first one is rate limited (429)', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'GROQ_API_KEY') return 'gsk-test-key';
      if (key === 'MISTRAL_API_KEY') return 'mistral-key';
      return undefined;
    });

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        text: jest.fn().mockResolvedValueOnce('rate limited'),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValueOnce({ text: 'fallback ok' }),
      } as any);

    const result = await service.transcribeAudio(Buffer.from('audio-bytes'));
    expect(result).toBe('fallback ok');
    expect(global.fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.mistral.ai/v1/audio/transcriptions',
      expect.anything()
    );
  });

  it('should throw the last error when all providers are rate limited', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'GROQ_API_KEY') return 'gsk-test-key';
      if (key === 'OPENAI_API_KEY') return 'sk-openai-key';
      return undefined;
    });

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: jest.fn().mockResolvedValue('rate limited'),
    } as any);

    await expect(service.transcribeAudio(Buffer.from('audio-bytes'))).rejects.toThrow(
      'Audio transcription API failed: HTTP 429'
    );
    // 2 providers x 3 passes, with a pause between passes
    expect(global.fetch).toHaveBeenCalledTimes(6);
    expect((service as any).sleep).toHaveBeenCalledTimes(2);
  });

  it('should succeed on a later pass after a rate limit pause', async () => {
    (configService.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'MISTRAL_API_KEY') return 'mistral-key';
      return undefined;
    });

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: () => '2' },
        text: jest.fn().mockResolvedValue('rate limited'),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValueOnce({ text: 'second pass ok' }),
      } as any);

    const result = await service.transcribeAudio(Buffer.from('audio-bytes'));
    expect(result).toBe('second pass ok');
    expect((service as any).sleep).toHaveBeenCalledWith(2000);
  });
});
