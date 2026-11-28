import * as Sentry from '@sentry/nestjs';
import { nodeProfilingIntegration } from '@sentry/profiling-node';

const isProduction = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';

Sentry.init({
  dsn: 'https://712327fef6cf78fb05847c2b58e81fef@o4508043966087168.ingest.de.sentry.io/4508043969298512',
  enabled: isProduction,
  environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
  integrations: [nodeProfilingIntegration()],
  // Tracing
  tracesSampleRate: 1.0, //  Capture 100% of the transactions

  // Set sampling rate for profiling - this is relative to tracesSampleRate
  profilesSampleRate: 1.0,
});
