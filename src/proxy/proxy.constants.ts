import { Response } from 'express';

export interface DomainHeaderRule {
  readonly matchDomains: readonly string[];
  readonly referer: string;
  readonly origin: string;
}

export const PROXY_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
} as const;

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';

export const DEFAULT_OUTBOUND_HEADERS = {
  'User-Agent': DEFAULT_USER_AGENT,
  Accept: '*/*',
} as const;

export const BLOCKED_MEDIA_DOMAINS: readonly string[] = ['ashdi.vip', 'zetvideo.net'] as const;

export const PROXY_DOMAIN_RULES: readonly DomainHeaderRule[] = [
  {
    matchDomains: ['club.uakino.fun'],
    referer: 'https://club.uakino.fun/',
    origin: 'https://club.uakino.fun',
  },
  {
    matchDomains: ['uafix.net'],
    referer: 'https://uafix.net/',
    origin: 'https://uafix.net',
  },
  {
    matchDomains: ['kinobazaua.com'],
    referer: 'https://kinobazaua.com/',
    origin: 'https://kinobazaua.com',
  },
  {
    matchDomains: ['kinobaza.com.ua'],
    referer: 'https://kinobaza.com.ua/',
    origin: 'https://kinobaza.com.ua',
  },
  {
    matchDomains: ['uaserials.vip'],
    referer: 'https://uaserials.vip/',
    origin: 'https://uaserials.vip',
  },
  {
    matchDomains: ['uakino.best', 'www.uakino.best'],
    referer: 'https://uakino.best/',
    origin: 'https://uakino.best',
  },
] as const;

export const ALLOWED_PROXY_DOMAINS: readonly string[] = PROXY_DOMAIN_RULES.flatMap(
  rule => rule.matchDomains
);

export const HTTP_RANGE_HEADER_REGEX = /^bytes=\d*-\d*$/;

export const PROXY_CONFIG = {
  MAX_REDIRECTS: 5,
  QUERY_PARAM_URL: 'url',
  ROUTES: ['proxy', 'api/proxy'],
  SOCKET_TIMEOUT_MS: 30000,
} as const;

export const FORWARDED_RESPONSE_HEADERS: readonly {
  incoming: string;
  outgoing: string;
}[] = [
  { incoming: 'content-type', outgoing: 'Content-Type' },
  { incoming: 'content-length', outgoing: 'Content-Length' },
  { incoming: 'content-range', outgoing: 'Content-Range' },
  { incoming: 'accept-ranges', outgoing: 'Accept-Ranges' },
] as const;

export const PROXY_ERROR_MESSAGES = {
  URL_REQUIRED: 'Query parameter "url" is required',
  INVALID_URL: 'Invalid URL format',
  DOMAIN_NOT_ALLOWED: (domain: string) => `Domain ${domain} is not allowed`,
  MEDIA_DOMAINS_NOT_ALLOWED: 'Media domains are not allowed on proxy',
  REDIRECT_NOT_ALLOWED: (domain: string) => `Redirect to domain "${domain}" is not allowed`,
  INVALID_REDIRECT_URL: 'Invalid redirect URL',
  TOO_MANY_REDIRECTS: 'Too many redirects',
  PROXY_FAILED: 'Proxy request failed',
  STREAM_ERROR: 'Stream error',
  SOCKET_TIMEOUT: 'Socket timeout while waiting for upstream',
} as const;

export function isBlockedMediaDomain(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return BLOCKED_MEDIA_DOMAINS.some(
    domain => normalized === domain || normalized.endsWith(`.${domain}`)
  );
}

export function isAllowedProxyDomain(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (isBlockedMediaDomain(normalized)) {
    return false;
  }
  return ALLOWED_PROXY_DOMAINS.some(
    domain => normalized === domain || normalized.endsWith(`.${domain}`)
  );
}

export function getDomainHeaders(hostname: string): { referer: string; origin: string } {
  const normalized = hostname.toLowerCase();
  const matchedRule = PROXY_DOMAIN_RULES.find(rule =>
    rule.matchDomains.some(domain => normalized === domain || normalized.endsWith(`.${domain}`))
  );

  if (matchedRule) {
    return {
      referer: matchedRule.referer,
      origin: matchedRule.origin,
    };
  }

  return {
    referer: 'https://ashdi.vip/',
    origin: 'https://ashdi.vip',
  };
}

export function applyProxyCorsHeaders(res: Response): void {
  for (const [header, value] of Object.entries(PROXY_CORS_HEADERS)) {
    res.setHeader(header, value);
  }
}
