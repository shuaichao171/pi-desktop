import vm from 'node:vm';
import recovery from './scenarios.mjs';
import prewarm from './prewarm.mjs';

let expressions = 0;
const compile = async source => { new vm.Script(`(${source})`); expressions++; };
const review = new Proxy({ evaluate: compile, waitFor: compile, assert: compile }, {
  get: (target, key) => target[key] ?? (async () => {}),
});
await recovery(review);
await prewarm(review);
console.log(`Compiled ${expressions} renderer expressions without launching a browser.`);
