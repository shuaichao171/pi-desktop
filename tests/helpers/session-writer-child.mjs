import { once } from 'node:events';
import { AgentService } from '../../packages/agent/src/index.ts';

// A separate SDK host keeps the writer alive after the early input ACK.
const [, , cwd, sessionPath] = process.argv;
const service = new AgentService();
await service.init({ cwd, sessionPath });
const session = service.active.runtime.session;
const proceed = once(process, 'message');
session.agent.streamFunction = async () => {
  process.send('streaming');
  await proceed;
  const message = {
    role: 'assistant', content: [{ type: 'text', text: 'A2' }], timestamp: Date.now(),
    api: 'openai-completions', provider: 'desktop-test-model', model: 'test-model', stopReason: 'stop',
    usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, async result() { return message; } };
};
await service.submitInput({ id: 'other-window-2', sessionId: session.sessionId, text: 'Q2' });
await session.waitForIdle();
await service.dispose();
process.disconnect();
