import { request } from 'node:http';
const req = request({ hostname: process.env.BIND_HOST || '127.0.0.1', port: Number(process.env.PORT || 8797),
  path: '/healthz', timeout: 3_000 }, (res) => { res.resume(); process.exitCode = res.statusCode === 200 ? 0 : 1; });
req.on('timeout', () => req.destroy());
req.on('error', () => { process.exitCode = 1; });
req.end();
