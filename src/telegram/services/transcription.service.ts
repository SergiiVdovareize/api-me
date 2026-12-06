import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const MAX_RATE_LIMIT_PASSES = 3;
const RATE_LIMIT_BASE_DELAY_MS = 1500;
const MAX_RATE_LIMIT_DELAY_MS = 6000;

@Injectable()
export class TranscriptionService {
  private readonly logger = new Logger(TranscriptionService.name);

  private mistralKeyIndex = 0;

  constructor(private readonly configService: ConfigService) {}

  /**
   * Resolves Mistral API keys from MISTRAL_API_KEY and indexed MISTRAL_API_KEY_1..N.
   * Indexed keys are rotated round-robin so load spreads across keys; all keys are
   * returned so a rate-limited key can fall back to the next one.
   */
  private getMistralApiKeys(): string[] {
    const baseKey =
      this.configService.get<string>('MISTRAL_API_KEY')?.trim() ||
      process.env.MISTRAL_API_KEY?.trim();

    const indexedKeys: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const key =
        this.configService.get<string>(`MISTRAL_API_KEY_${i}`)?.trim() ||
        process.env[`MISTRAL_API_KEY_${i}`]?.trim();
      if (key) indexedKeys.push(key);
    }

    let rotated = indexedKeys;
    if (indexedKeys.length > 1) {
      const start = this.mistralKeyIndex % indexedKeys.length;
      this.mistralKeyIndex++;
      rotated = [...indexedKeys.slice(start), ...indexedKeys.slice(0, start)];
    }

    return Array.from(new Set([...(baseKey ? [baseKey] : []), ...rotated]));
  }

  /**
   * Transcribes an audio buffer to text using Groq Whisper, Mistral Voxtral, or OpenAI Whisper API.
   *
   * @param audioBuffer Binary buffer of the voice/audio file
   * @param mimeType Audio MIME type (e.g. 'audio/ogg', 'audio/mp4')
   * @returns Transcribed text in plain text
   */
  async transcribeAudio(audioBuffer: Buffer, mimeType: string = 'audio/ogg'): Promise<string> {
    const groqApiKey = this.configService.get<string>('GROQ_API_KEY')?.trim();
    const mistralApiKey = this.getMistralApiKeys()[0];
    const openAiApiKey = this.configService.get<string>('OPENAI_API_KEY')?.trim();

    if (!groqApiKey && !mistralApiKey && !openAiApiKey) {
      this.logger.warn(
        'Neither GROQ_API_KEY, MISTRAL_API_KEY nor OPENAI_API_KEY configured. Returning fallback transcription placeholder.'
      );
      return 'Voice memo recorded, but Whisper transcription API key is not configured.';
    }

    interface Provider {
      name: string;
      url: string;
      key: string;
      model: string;
    }
    const providers: Provider[] = [];
    if (groqApiKey) {
      providers.push({
        name: 'Groq',
        url: 'https://api.groq.com/openai/v1/audio/transcriptions',
        key: groqApiKey,
        model: 'whisper-large-v3',
      });
    }
    const mistralModel =
      this.configService.get<string>('MISTRAL_TRANSCRIBE_MODEL')?.trim() ||
      'voxtral-mini-transcribe-3';
    for (const key of this.getMistralApiKeys()) {
      providers.push({
        name: 'Mistral',
        url: 'https://api.mistral.ai/v1/audio/transcriptions',
        key,
        model: mistralModel,
      });
    }
    if (openAiApiKey) {
      providers.push({
        name: 'OpenAI',
        url: 'https://api.openai.com/v1/audio/transcriptions',
        key: openAiApiKey,
        model: 'whisper-1',
      });
    }

    const extension = mimeType.includes('mp4') || mimeType.includes('m4a') ? 'm4a' : 'ogg';
    const blob = new Blob([new Uint8Array(audioBuffer)], { type: mimeType });

    // Try providers in order; on rate limit (429), server error or network failure fall back to the
    // next one. If every provider was rate limited, wait (Retry-After or a short backoff) and retry:
    // free tiers usually limit per second/minute, so a brief pause often lets the next pass succeed.
    let lastError: Error | undefined;
    for (let pass = 0; pass < MAX_RATE_LIMIT_PASSES; pass++) {
      let rateLimited = 0;
      let retryAfterMs = 0;

      for (const provider of providers) {
        const formData = new FormData();
        formData.append('file', blob, `voice_memo.${extension}`);
        formData.append('model', provider.model);

        this.logger.log(`Transcribing audio via ${provider.name} (${provider.model})...`);

        let res: Response;
        try {
          res = await fetch(provider.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${provider.key}` },
            body: formData,
          });
        } catch (err: any) {
          this.logger.warn(`${provider.name} transcription network error: ${err.message}`);
          lastError = new Error(`Audio transcription API failed: ${err.message}`);
          continue;
        }

        if (!res.ok) {
          const err = await res.text();
          this.logger.error(`Transcription request failed (${res.status}): ${err}`);
          lastError = new Error(`Audio transcription API failed: HTTP ${res.status}`);
          if (res.status === 429) {
            rateLimited++;
            const retryAfter = Number(res.headers?.get?.('retry-after'));
            if (Number.isFinite(retryAfter) && retryAfter > 0) {
              retryAfterMs = Math.max(retryAfterMs, retryAfter * 1000);
            }
            continue;
          }
          if (res.status >= 500 || res.status === 401 || res.status === 403) {
            continue;
          }
          throw lastError;
        }

        const data = (await res.json()) as { text?: string };
        const transcription = data.text?.trim() || '';
        this.logger.log(`Audio transcribed successfully (${transcription.length} chars).`);
        return transcription;
      }

      const allRateLimited = rateLimited > 0 && rateLimited === providers.length;
      if (!allRateLimited || pass === MAX_RATE_LIMIT_PASSES - 1) break;

      const delayMs = Math.min(
        retryAfterMs || RATE_LIMIT_BASE_DELAY_MS * (pass + 1),
        MAX_RATE_LIMIT_DELAY_MS
      );
      this.logger.warn(`All transcription providers rate limited. Retrying in ${delayMs}ms...`);
      await this.sleep(delayMs);
    }

    throw lastError ?? new Error('Audio transcription API failed: no provider available');
  }

  protected sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
