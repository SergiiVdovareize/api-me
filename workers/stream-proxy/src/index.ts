const ALLOWED_MEDIA_HOSTS = ['ashdi.vip', 'zetvideo.net'] as const;
const ALLOWED_EXTENSIONS = ['.ts', '.m4s', '.mp4', '.aac'] as const;
const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 5;
const UPSTREAM_TIMEOUT_MS = 20_000;
const RANGE_HEADER_REGEX = /^bytes=\d*-\d*$/;

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const FORWARDED_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
] as const;

function resolveAllowedCorsOrigin(requestOrigin: string | null): string {
  if (!requestOrigin) return 'https://catcast.vdovareize.me';
  if (
    requestOrigin === 'https://catcast.vdovareize.me' ||
    /^https:\/\/([a-zA-Z0-9-]+\.)*vdovareize\.me$/.test(requestOrigin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(requestOrigin)
  ) {
    return requestOrigin;
  }
  return 'https://catcast.vdovareize.me';
}

function buildCorsHeaders(requestOrigin: string | null): Headers {
  const headers = new Headers();
  headers.set('Access-Control-Allow-Origin', resolveAllowedCorsOrigin(requestOrigin));
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Range, Content-Type, Accept, Origin');
  headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  headers.set('Vary', 'Origin');
  return headers;
}

function jsonError(message: string, status: number, requestOrigin: string | null): Response {
  const headers = buildCorsHeaders(requestOrigin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify({ message, statusCode: status }), { status, headers });
}

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return ALLOWED_MEDIA_HOSTS.some(domain => host === domain || host.endsWith(`.${domain}`));
}

function isAllowedExtension(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return ALLOWED_EXTENSIONS.some(ext => lower.endsWith(ext));
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.local') ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host)
  );
}

function validateTargetUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  if (rawUrl.length > MAX_URL_LENGTH) {
    return { ok: false, error: 'URL exceeds maximum allowed length' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only https:// URLs are allowed' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URL credentials are not allowed' };
  }

  if (isPrivateOrLocalHost(parsed.hostname)) {
    return { ok: false, error: 'Private or local hosts are not allowed' };
  }

  if (!isAllowedHost(parsed.hostname)) {
    return { ok: false, error: `Domain ${parsed.hostname} is not allowed` };
  }

  if (!isAllowedExtension(parsed.pathname)) {
    return { ok: false, error: 'Only media segment extensions (.ts, .m4s, .mp4, .aac) are allowed' };
  }

  return { ok: true, url: parsed };
}

function getUpstreamOriginHeaders(hostname: string): { referer: string; origin: string } {
  const host = hostname.toLowerCase();
  if (host === 'zetvideo.net' || host.endsWith('.zetvideo.net')) {
    return { referer: 'https://uafix.net/', origin: 'https://uafix.net' };
  }
  return { referer: 'https://ashdi.vip/', origin: 'https://ashdi.vip' };
}

async function fetchWithValidatedRedirects(
  initialUrl: URL,
  method: 'GET' | 'HEAD',
  rangeHeader: string | null
): Promise<Response> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { referer, origin } = getUpstreamOriginHeaders(currentUrl.hostname);
    const headers = new Headers({
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: '*/*',
      Referer: referer,
      Origin: origin,
    });

    if (rangeHeader && RANGE_HEADER_REGEX.test(rangeHeader.trim())) {
      headers.set('Range', rangeHeader.trim());
    }

    const upstreamRes = await fetch(currentUrl.toString(), {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });

    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      const location = upstreamRes.headers.get('location');
      await upstreamRes.body?.cancel();

      if (!location) {
        throw new Error('Upstream redirect without Location header');
      }

      const resolved = new URL(location, currentUrl).toString();
      const validation = validateTargetUrl(resolved);
      if ('error' in validation) {
        const err = new Error(`Redirect blocked: ${validation.error}`);
        (err as Error & { status?: number }).status = 400;
        throw err;
      }

      currentUrl = validation.url;
      continue;
    }

    return upstreamRes;
  }

  const err = new Error('Too many upstream redirects');
  (err as Error & { status?: number }).status = 502;
  throw err;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const requestOrigin = request.headers.get('origin');
    const reqUrl = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(requestOrigin),
      });
    }

    if (reqUrl.pathname === '/' || reqUrl.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, service: 'catcast-stream-proxy' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    if (reqUrl.pathname !== '/proxy') {
      return jsonError('Not Found', 404, requestOrigin);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonError('Method not allowed', 405, requestOrigin);
    }

    const rawTarget = reqUrl.searchParams.get('url')?.trim();
    if (!rawTarget) {
      return jsonError('Query parameter "url" is required', 400, requestOrigin);
    }

    const validation = validateTargetUrl(rawTarget);
    if ('error' in validation) {
      return jsonError(validation.error, 400, requestOrigin);
    }

    try {
      const upstreamRes = await fetchWithValidatedRedirects(
        validation.url,
        request.method,
        request.headers.get('range')
      );

      const responseHeaders = buildCorsHeaders(requestOrigin);
      for (const headerName of FORWARDED_HEADERS) {
        const val = upstreamRes.headers.get(headerName);
        if (val !== null) {
          responseHeaders.set(headerName, val);
        }
      }

      console.log(
        JSON.stringify({
          host: validation.url.hostname,
          status: upstreamRes.status,
          bytes: upstreamRes.headers.get('content-length') ?? null,
        })
      );

      return new Response(request.method === 'HEAD' ? null : upstreamRes.body, {
        status: upstreamRes.status,
        headers: responseHeaders,
      });
    } catch (err) {
      const status = (err as Error & { status?: number })?.status || 502;
      const message = err instanceof Error ? err.message : 'Upstream fetch failed';
      return jsonError(message, status, requestOrigin);
    }
  },
};
