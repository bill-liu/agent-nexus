import { readFileSync } from 'node:fs';
import { nextModelRoute } from '../packages/core/src/model-route.ts';

const usage = 'Usage: node scripts/replay-model-route.mjs < scenario.json';
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length || process.stdin.isTTY) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    const scenario = JSON.parse(readFileSync(0, 'utf8'));
    console.log(JSON.stringify(nextModelRoute(scenario), null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid JSON input' : error.message);
    process.exitCode = 1;
  }
}
