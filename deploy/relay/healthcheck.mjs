import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const tls = Boolean(process.env.PIDESKTOP_RELAY_TLS_CERT);
const request = tls ? httpsRequest : httpRequest;
// This probes the local process only; the public certificate's hostname is not 127.0.0.1.
const req = request({ hostname: '127.0.0.1', port: Number(process.env.PORT || 8796), path: '/healthz',
  ...(tls ? { rejectUnauthorized: false } : {}), timeout: 3_000 }, (res) => {
  res.resume();
  process.exitCode = res.statusCode === 200 ? 0 : 1;
});
req.on('timeout', () => req.destroy());
req.on('error', () => { process.exitCode = 1; });
req.end();
