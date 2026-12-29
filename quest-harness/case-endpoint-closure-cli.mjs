import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { runEndpointClosureGoal } from './case-endpoint-closure.mjs';

if (process.argv[2] !== '--domains' || !process.argv[3] ||
    (process.argv.length !== 4 &&
      !(process.argv.length === 5 && process.argv[4] === '--inspect'))) {
  throw new Error('Usage: node case-endpoint-closure-cli.mjs --domains host.example[,other.example] [--inspect]');
}
const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
  path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
const config = JSON.parse(await readFile(operatorPath, 'utf8'));
config.surreal.password = config.surreal.password ??
  (config.surreal.passwordFile ? (await readFile(config.surreal.passwordFile, 'utf8')).trim() :
    process.env.QUEST_SURREAL_PASSWORD);
config.goal = { domains: process.argv[3].split(',').map((value) => value.trim()).filter(Boolean) };
const result = await runEndpointClosureGoal(config, { inspectOnly: process.argv[4] === '--inspect' });
process.stdout.write(JSON.stringify(result) + '\n');
if (result.status !== 'done') process.exitCode = 1;
