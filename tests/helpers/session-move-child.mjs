import { once } from 'node:events';
import { AgentService } from '../../packages/agent/src/index.ts';

// Keep a real handoff pending in this process while another host checks both
// endpoints. If the test runner itself quits, don't leave a child behind.
const [, , cwd, sessionPath, project, moveId] = process.argv;
const owner = new AgentService();
const disconnected = once(process, 'disconnect');
await owner.init({ cwd, sessionPath });
const target = await owner.relocateSession(sessionPath, cwd, project, moveId);
if (process.connected) process.send(target);
await disconnected;
await owner.dispose();
