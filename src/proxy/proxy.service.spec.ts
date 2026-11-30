import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ProxyService } from './proxy.service';
import { Request, Response } from 'express';
import { EventEmitter } from 'events';
import * as https from 'https';
import * as http from 'http';
import { isAllowedProxyDomain, isBlockedMediaDomain, getDomainHeaders } from './proxy.constants';

class MockUpstreamResponse extends EventEmitter {
  statusCode: number;
  headers: Record<string, string>;
  pipe = jest.fn().mockImplementation((res: Response) => {
    return res;
  });

  constructor(statusCode = 200, headers: Record<string, string> = {}) {
    super();
    this.statusCode = statusCode;
    this.headers = headers;
  }
}

class MockUpstreamRequest extends EventEmitter {
  end = jest.fn();
  destroy = jest.fn();
  setTimeout = jest.fn();
}

describe('ProxyService', () => {
  let service: ProxyService;

  const createMockResponse = () => {
    const res: any = {};
    res.headersSent = false;
    res.status = jest.fn().mockImplementation((code: number) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn().mockImplementation((body: any) => {
      res.body = body;
      res.headersSent = true;
      return res;
    });
    res.send = jest.fn().mockImplementation(() => {
      res.headersSent = true;
      return res;
    });
    res.setHeader = jest.fn().mockImplementation((key: string, val: string) => {
      res[key.toLowerCase()] = val;
      return res;
    });
    return res as Response;
  };

  const createMockRequest = (
    urlParam?: string | null,
    headers: Record<string, string | string[]> = {},
    options: { method?: string; url?: string; ip?: string } = {}
  ) => {
    const emitter = new EventEmitter() as any;
    emitter.query = urlParam !== undefined ? { url: urlParam } : {};
    emitter.headers = headers;
    emitter.method = options.method || 'GET';
    emitter.url = options.url || '/proxy';
    emitter.originalUrl = options.url || '/proxy';
    emitter.ip = options.ip;
    return emitter as Request;
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ProxyService],
    }).compile();

    service = module.get<ProxyService>(ProxyService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('handleProxy validation', () => {
    it('should throw BadRequestException if query url is missing or empty', async () => {
      const res = createMockResponse();

      await expect(service.handleProxy(createMockRequest(undefined), res)).rejects.toThrow(
        BadRequestException
      );
      await expect(service.handleProxy(createMockRequest(''), res)).rejects.toThrow(
        BadRequestException
      );
      await expect(service.handleProxy(createMockRequest('   '), res)).rejects.toThrow(
        BadRequestException
      );
    });

    it('should throw BadRequestException if query url is malformed', async () => {
      const res = createMockResponse();
      await expect(service.handleProxy(createMockRequest('not-a-valid-url'), res)).rejects.toThrow(
        BadRequestException
      );
    });

    it('should throw BadRequestException if domain is not allowed', async () => {
      const res = createMockResponse();
      await expect(
        service.handleProxy(createMockRequest('https://google.com/search'), res)
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.handleProxy(createMockRequest('https://ashdi.vip.attacker.com/video'), res)
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('forwardStream headers & routing', () => {
    it('should block media domains (ashdi.vip, *.ashdi.vip, zetvideo.net, *.zetvideo.net) with 403', async () => {
      const res = createMockResponse();
      const httpsSpy = jest.spyOn(https, 'request');

      for (const blockedUrl of [
        'https://ashdi.vip/hls/index.m3u8',
        'https://node1.ashdi.vip/hls/seg.ts',
        'https://zetvideo.net/video.mp4',
        'https://sub.zetvideo.net/video.mp4',
      ]) {
        await expect(service.handleProxy(createMockRequest(blockedUrl), res)).rejects.toThrow(
          ForbiddenException
        );
      }

      expect(httpsSpy).not.toHaveBeenCalled();
    });

    it('should forward request to club.uakino.fun with correct Referer and Origin headers', async () => {
      const req = createMockRequest('https://club.uakino.fun/embed/123');
      const res = createMockResponse();

      const mockUpstreamReq = new MockUpstreamRequest();
      const mockUpstreamRes = new MockUpstreamResponse(200, {});

      jest.spyOn(https, 'request').mockImplementation((_url: any, opts: any, callback: any) => {
        expect(opts.headers['Referer']).toBe('https://club.uakino.fun/');
        expect(opts.headers['Origin']).toBe('https://club.uakino.fun');
        callback(mockUpstreamRes);
        return mockUpstreamReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      mockUpstreamRes.emit('end');
      await handlePromise;
    });

    it('should forward request to uafix.net with correct Referer and Origin headers', async () => {
      const req = createMockRequest('https://sub.uafix.net/page.html');
      const res = createMockResponse();

      const mockUpstreamReq = new MockUpstreamRequest();
      const mockUpstreamRes = new MockUpstreamResponse(200, {});

      jest.spyOn(https, 'request').mockImplementation((_url: any, opts: any, callback: any) => {
        expect(opts.headers['Referer']).toBe('https://uafix.net/');
        expect(opts.headers['Origin']).toBe('https://uafix.net');
        callback(mockUpstreamRes);
        return mockUpstreamReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      mockUpstreamRes.emit('end');
      await handlePromise;
    });

    it('should forward Range header and return 206 Partial Content if received from upstream', async () => {
      const req = createMockRequest('https://club.uakino.fun/video.ts', {
        range: 'bytes=0-1024',
      });
      const res = createMockResponse();

      const mockUpstreamReq = new MockUpstreamRequest();
      const mockUpstreamRes = new MockUpstreamResponse(206, {
        'content-range': 'bytes 0-1024/5000',
        'content-length': '1025',
        'accept-ranges': 'bytes',
      });

      jest.spyOn(https, 'request').mockImplementation((_url: any, opts: any, callback: any) => {
        expect(opts.headers['Range']).toBe('bytes=0-1024');
        callback(mockUpstreamRes);
        return mockUpstreamReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      mockUpstreamRes.emit('end');
      await handlePromise;

      expect(res.setHeader).toHaveBeenCalledWith('Content-Range', 'bytes 0-1024/5000');
      expect(res.setHeader).toHaveBeenCalledWith('Accept-Ranges', 'bytes');
      expect(res.status).toHaveBeenCalledWith(206);
    });

    it('should handle Range header as an array and fallback status when undefined', async () => {
      const req = createMockRequest('https://club.uakino.fun/video.ts', {
        range: ['bytes=0-500'],
      });
      const res = createMockResponse();

      const mockUpstreamReq = new MockUpstreamRequest();
      const mockUpstreamRes = new MockUpstreamResponse(undefined as any, {});

      jest.spyOn(https, 'request').mockImplementation((_url: any, opts: any, callback: any) => {
        expect(opts.headers['Range']).toBe('bytes=0-500');
        callback(mockUpstreamRes);
        return mockUpstreamReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      mockUpstreamRes.emit('end');
      await handlePromise;

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should ignore malformed Range header', async () => {
      const req = createMockRequest('https://club.uakino.fun/video.ts', {
        range: 'malformed_range_value',
      });
      const res = createMockResponse();

      const mockUpstreamReq = new MockUpstreamRequest();
      const mockUpstreamRes = new MockUpstreamResponse(200, {});

      jest.spyOn(https, 'request').mockImplementation((_url: any, opts: any, callback: any) => {
        expect(opts.headers['Range']).toBeUndefined();
        callback(mockUpstreamRes);
        return mockUpstreamReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      mockUpstreamRes.emit('end');
      await handlePromise;
    });

    it('should use http.request when URL is http protocol', async () => {
      const req = createMockRequest('http://club.uakino.fun/video.ts');
      const res = createMockResponse();

      const mockUpstreamReq = new MockUpstreamRequest();
      const mockUpstreamRes = new MockUpstreamResponse(200, {});

      const httpSpy = jest
        .spyOn(http, 'request')
        .mockImplementation((_url: any, _opts: any, callback: any) => {
          callback(mockUpstreamRes);
          return mockUpstreamReq as any;
        });

      const handlePromise = service.handleProxy(req, res);
      mockUpstreamRes.emit('end');
      await handlePromise;

      expect(httpSpy).toHaveBeenCalled();
    });
  });

  describe('redirects and error scenarios', () => {
    it('should follow redirects when upstream returns 302 with location', async () => {
      const req = createMockRequest('https://club.uakino.fun/old-stream.m3u8');
      const res = createMockResponse();

      const mockRedirectReq = new MockUpstreamRequest();
      const mockRedirectRes = new MockUpstreamResponse(302, {
        location: 'https://club.uakino.fun/node2/stream.m3u8',
      });

      const mockFinalReq = new MockUpstreamRequest();
      const mockFinalRes = new MockUpstreamResponse(200, {
        'content-type': 'application/vnd.apple.mpegurl',
      });

      let callCount = 0;
      jest
        .spyOn(https, 'request')
        .mockImplementation((targetUrl: any, _opts: any, callback: any) => {
          callCount++;
          if (callCount === 1) {
            expect(targetUrl).toBe('https://club.uakino.fun/old-stream.m3u8');
            callback(mockRedirectRes);
            return mockRedirectReq as any;
          } else {
            expect(targetUrl).toBe('https://club.uakino.fun/node2/stream.m3u8');
            callback(mockFinalRes);
            return mockFinalReq as any;
          }
        });

      const handlePromise = service.handleProxy(req, res);
      mockFinalRes.emit('end');
      await handlePromise;

      expect(callCount).toBe(2);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should respond with 502 when max redirects are exceeded', async () => {
      const req = createMockRequest('https://club.uakino.fun/loop');
      const res = createMockResponse();

      const mockReq = new MockUpstreamRequest();
      const mockRes = new MockUpstreamResponse(302, {
        location: 'https://club.uakino.fun/loop',
      });

      jest.spyOn(https, 'request').mockImplementation((_url: any, _opts: any, callback: any) => {
        callback(mockRes);
        return mockReq as any;
      });

      await service.handleProxy(req, res);

      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Too many redirects' })
      );
    });

    it('should respond with 502 when upstream request emits error', async () => {
      const req = createMockRequest('https://club.uakino.fun/fail');
      const res = createMockResponse();

      const mockReq = new MockUpstreamRequest();

      jest.spyOn(https, 'request').mockImplementation(() => {
        return mockReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      mockReq.emit('error', new Error('Connection refused'));
      await handlePromise;

      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Proxy request failed', details: 'Connection refused' })
      );
    });

    it('should respond with 400 when redirect location is an invalid URL', async () => {
      const req = createMockRequest('https://club.uakino.fun/stream');
      const res = createMockResponse();

      const mockReq = new MockUpstreamRequest();
      const mockRes = new MockUpstreamResponse(302, {
        location: 'http://[::1',
      });

      jest.spyOn(https, 'request').mockImplementation((_url: any, _opts: any, callback: any) => {
        callback(mockRes);
        return mockReq as any;
      });

      await service.handleProxy(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Invalid redirect URL' });
    });

    it('should respond with 403 when redirect target domain is not allowed', async () => {
      const req = createMockRequest('https://club.uakino.fun/stream');
      const res = createMockResponse();

      const mockReq = new MockUpstreamRequest();
      const mockRes = new MockUpstreamResponse(302, {
        location: 'https://malicious.com/hack',
      });

      jest.spyOn(https, 'request').mockImplementation((_url: any, _opts: any, callback: any) => {
        callback(mockRes);
        return mockReq as any;
      });

      await service.handleProxy(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Redirect to domain "malicious.com" is not allowed',
      });
    });

    it('should respond with 502 when upstream response stream emits error', async () => {
      const req = createMockRequest('https://club.uakino.fun/stream');
      const res = createMockResponse();

      const mockReq = new MockUpstreamRequest();
      const mockRes = new MockUpstreamResponse(200);

      jest.spyOn(https, 'request').mockImplementation((_url: any, _opts: any, callback: any) => {
        callback(mockRes);
        return mockReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      mockRes.emit('error', new Error('Premature close'));
      await handlePromise;

      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Stream error', details: 'Premature close' })
      );
    });

    it('should destroy upstream request when client request closes', async () => {
      const req = createMockRequest('https://club.uakino.fun/stream');
      const res = createMockResponse();

      const mockReq = new MockUpstreamRequest();
      jest.spyOn(https, 'request').mockImplementation(() => {
        return mockReq as any;
      });

      service.handleProxy(req, res);

      (req as any).emit('close');
      expect(mockReq.destroy).toHaveBeenCalled();
    });

    it('should respond with 504 when upstream socket times out', async () => {
      const req = createMockRequest('https://club.uakino.fun/hang');
      const res = createMockResponse();

      const mockReq = new MockUpstreamRequest();
      mockReq.setTimeout.mockImplementation((_ms: number, cb: () => void) => {
        setTimeout(cb, 5);
        return mockReq;
      });

      mockReq.destroy.mockImplementation((err: Error) => {
        mockReq.emit('error', err);
      });

      jest.spyOn(https, 'request').mockImplementation(() => {
        return mockReq as any;
      });

      const handlePromise = service.handleProxy(req, res);
      await handlePromise;

      expect(res.status).toHaveBeenCalledWith(504);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Socket timeout while waiting for upstream' })
      );
    });
  });

  describe('proxy.constants helpers', () => {
    it('isAllowedProxyDomain should correctly identify whitelisted domains and subdomains', () => {
      expect(isBlockedMediaDomain('ashdi.vip')).toBe(true);
      expect(isBlockedMediaDomain('node1.ashdi.vip')).toBe(true);
      expect(isBlockedMediaDomain('zetvideo.net')).toBe(true);
      expect(isBlockedMediaDomain('sub.zetvideo.net')).toBe(true);
      expect(isAllowedProxyDomain('ashdi.vip')).toBe(false);
      expect(isAllowedProxyDomain('node1.ashdi.vip')).toBe(false);
      expect(isAllowedProxyDomain('club.uakino.fun')).toBe(true);
      expect(isAllowedProxyDomain('zetvideo.net')).toBe(false);
      expect(isAllowedProxyDomain('uafix.net')).toBe(true);
      expect(isAllowedProxyDomain('kinobazaua.com')).toBe(true);
      expect(isAllowedProxyDomain('stream.kinobazaua.com')).toBe(true);
      expect(isAllowedProxyDomain('kinobaza.com.ua')).toBe(true);
      expect(isAllowedProxyDomain('cdn.kinobaza.com.ua')).toBe(true);
      expect(isAllowedProxyDomain('uaserials.vip')).toBe(true);
      expect(isAllowedProxyDomain('uakino.best')).toBe(true);
      expect(isAllowedProxyDomain('www.uakino.best')).toBe(true);
      expect(isAllowedProxyDomain('attacker-ashdi.vip')).toBe(false);
      expect(isAllowedProxyDomain('google.com')).toBe(false);
    });

    it('getDomainHeaders should return default ashdi headers for unknown hostname', () => {
      expect(getDomainHeaders('kinobazaua.com')).toEqual({
        referer: 'https://kinobazaua.com/',
        origin: 'https://kinobazaua.com',
      });
      expect(getDomainHeaders('kinobaza.com.ua')).toEqual({
        referer: 'https://kinobaza.com.ua/',
        origin: 'https://kinobaza.com.ua',
      });
      expect(getDomainHeaders('uaserials.vip')).toEqual({
        referer: 'https://uaserials.vip/',
        origin: 'https://uaserials.vip',
      });
      expect(getDomainHeaders('www.uakino.best')).toEqual({
        referer: 'https://uakino.best/',
        origin: 'https://uakino.best',
      });
      const headers = getDomainHeaders('unknown-domain.com');
      expect(headers).toEqual({
        referer: 'https://ashdi.vip/',
        origin: 'https://ashdi.vip',
      });
    });
  });
});
