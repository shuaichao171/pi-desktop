import { existsSync } from 'node:fs';
import { AgentRegistry } from '../../../packages/agent/src/acp/agentRegistry.ts';

const [file, operationJson, gate] = process.argv.slice(2);
const operation = JSON.parse(operationJson);
const registry = new AgentRegistry(file);
if (gate) {
  // Pause after the transaction reads its snapshot, before it replaces the file.
  const read = registry.read.bind(registry);
  registry.read = () => {
    const stored = read();
    process.send({ type: 'read' });
    const deadline = Date.now() + 10_000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(gate)) {
      if (Date.now() >= deadline) throw new Error('registry test gate timed out');
      Atomics.wait(wait, 0, 0, 10);
    }
    return stored;
  };
}

process.once('message', () => {
  process.send({ type: 'attempting' });
  try {
    const result = operation.kind === 'remove' ? registry.remove(operation.id) : registry.save(operation.request);
    process.send({ type: 'done', id: result?.id }, () => process.disconnect());
  } catch (error) {
    process.send({ type: 'error', message: error.message }, () => process.disconnect());
  }
});
process.send({ type: 'ready' });
