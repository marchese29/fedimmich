import { execFile } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const compose = ['compose', '-f', 'docker-compose.fedimmich.yml'];
const maxBuffer = 64 * 1024 * 1024;
const prebuilt = Boolean(process.env.FEDIMMICH_E2E_IMAGE);

// Healthy is not ready: the API answers while microservices still import geodata,
// and requests during that import are slow enough to time out.
const waitForMicroservices = async (service: string, deadline: number) => {
  for (;;) {
    const { stdout } = await run('docker', [...compose, 'logs', service], { maxBuffer });
    if (stdout.includes('Immich Microservices is running')) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`${service} did not start in time`);
    }
    await setTimeout(2000);
  }
};

export default async function setup() {
  const deadline = Date.now() + 600_000;
  await run(
    'docker',
    [
      ...compose,
      'up',
      '-d',
      prebuilt ? '--no-build' : '--build',
      '--renew-anon-volumes',
      '--force-recreate',
      '--remove-orphans',
      '--wait',
      '--wait-timeout',
      '600',
    ],
    { maxBuffer },
  );
  for (const service of ['server-a', 'server-b', 'server-c']) {
    await waitForMicroservices(service, deadline);
  }

  return async () => {
    // A prebuilt run leaves the stack up so its logs can still be read.
    if (!prebuilt) {
      await run('docker', [...compose, 'down', '-v']);
    }
  };
}
