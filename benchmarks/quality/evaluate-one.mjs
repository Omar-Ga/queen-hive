import { evaluateFixtureInternal } from './fixture.js';
try {
  const [taskId, projectDir] = process.argv.slice(2);
  const result = await evaluateFixtureInternal(taskId, projectDir);
  await new Promise((resolve, reject) => process.stdout.write(`${JSON.stringify(result)}\n`, error => error ? reject(error) : resolve()));
  process.exit(0);
} catch (error) {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
}
