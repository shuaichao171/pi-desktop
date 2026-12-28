import { randomInt } from 'node:crypto';
import { once } from 'node:events';

// Some Windows configurations assign low ephemeral ports that fetch refuses
// before it even connects, while Hyper-V/WinNAT reserves port blocks inside
// the dynamic range that fail with EACCES. Bind in the dynamic range, retrying
// only a clash with another local listener or a Windows excluded-port EACCES.
// Never retry a request or a failed assertion.
export async function listenForFetch(server) {
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), '127.0.0.1');
      await once(server, 'listening');
      return server.address();
    } catch (error) {
      const retryable = error.code === 'EADDRINUSE' || (process.platform === 'win32' && error.code === 'EACCES');
      if (!retryable || attempt >= 31) throw error;
    }
  }
}
