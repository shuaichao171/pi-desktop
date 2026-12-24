import { randomInt } from 'node:crypto';
import { once } from 'node:events';

// Some Windows configurations assign low ephemeral ports that fetch refuses
// before it even connects. Bind in the dynamic range, retrying only a clash
// with another local listener. Never retry a request or a failed assertion.
export async function listenForFetch(server) {
  for (let attempt = 0; ; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), '127.0.0.1');
      await once(server, 'listening');
      return server.address();
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt >= 7) throw error;
    }
  }
}
