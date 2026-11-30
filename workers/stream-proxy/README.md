# CatCast Stream CORS Proxy (Cloudflare Worker)

Тонкий streaming-проксі для HLS медіа-сегментів (`.ts`, `.m4s`, `.mp4`, `.aac`) з `ashdi.vip` / `*.ashdi.vip` / `zetvideo.net` / `*.zetvideo.net`.

## Деплой

1. Авторизуйтесь у Cloudflare (одноразово):
   ```bash
   cd workers/stream-proxy
   npx wrangler login
   ```
2. Задеплойте Worker:
   ```bash
   npx wrangler deploy
   ```
   Після деплою Wrangler виведе URL виду `https://catcast-stream-proxy.<subdomain>.workers.dev`.
   За потреби (якщо DNS `vdovareize.me` у Cloudflare) розкоментуйте блок `routes` у `wrangler.toml` для `stream.vdovareize.me`.

## Локальний запуск
```bash
cd workers/stream-proxy
npx wrangler dev
```

## Перевірка
```bash
curl -sI \
  -H 'Origin: https://catcast.vdovareize.me' \
  -H 'Range: bytes=0-1023' \
  'https://<worker-url>/proxy?url=https%3A%2F%2Fjk29ocmjeoyql3tj.ashdi.vip%2Fcontent%2Fstream%2Fnew%2Fany_bullet_will_do_241166%2Fhls%2F1080%2Fsegment1.ts'
```
