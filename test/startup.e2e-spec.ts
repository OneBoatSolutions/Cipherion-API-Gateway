import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { EXIT_CODES } from './../src/lib/startup-checks.js';

// Starts the built gateway the way it runs in production (node dist/main.js),
// with a dependency pointed at a port nothing listens on, and checks that it
// refuses to start with that dependency's exit code, or starts anyway when it's
// SMTP. Everything else comes from .env.dev, so the other dependencies must be
// running, as for any e2e test.
const DEAD_PORT = '1';

async function freePort(): Promise<string> {
  const server = createServer().listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return String(port);
}

// Resolves when it exits. Once the output has every `until` text, it runs
// `whenSeen` and stops the gateway.
function startGateway(
  env: Record<string, string>,
  until: string[] = [],
  whenSeen: () => Promise<void> = () => Promise.resolve(),
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/main.js'], {
      // Without colours, whose codes would sit inside the lines checked below.
      env: {
        ...process.env,
        NODE_ENV: 'development',
        NO_COLOR: '1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let seen = false;
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (
        !seen &&
        until.length > 0 &&
        until.every((text) => output.includes(text))
      ) {
        seen = true;
        whenSeen()
          .catch(reject)
          .finally(() => child.kill());
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    // It must finish on its own (5 s startup timeout); this is a backstop.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`still running after 50 s:\n${output}`));
    }, 50_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

describe('Startup checks (e2e)', () => {
  beforeAll(() => {
    // Built from this checkout, so the test runs the code under test.
    execFileSync(
      process.execPath,
      ['node_modules/@nestjs/cli/bin/nest.js', 'build'],
      {
        stdio: 'ignore',
      },
    );
  }, 180_000);

  // SMTP always points at a dead local port here, so the tests never log in to
  // the real mail provider in .env.dev.
  const deadSmtp = { EMAIL_HOST: 'localhost', EMAIL_PORT: DEAD_PORT };

  it('starts while the SMTP server is unreachable, and reports it', async () => {
    const port = await freePort();
    let ready: Response | undefined;
    let body: unknown;
    const { output } = await startGateway(
      {
        ...deadSmtp,
        PORT: port,
        DEVICE_ENGINE_ENABLED: 'false',
      },
      ['Application is running', '[Mailer] Connection lost, reconnecting: E'],
      async () => {
        ready = await fetch(`http://127.0.0.1:${port}/api/v1/ready`);
        body = await ready.json();
      },
    );

    // Still ready for traffic, and /ready says what is wrong.
    expect(ready?.status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      checks: { smtp: expect.stringMatching(/^down: E[A-Z]+ \(.+\)$/) },
    });

    expect(output).toContain('Application is running');
    expect(output).toMatch(
      /\[Mailer\].*Connection lost, reconnecting: E[A-Z]+/,
    );
    expect(output).toContain(
      'Connected to the auth database, the CipSeq database, Redis and the KMS',
    );
    expect(output).not.toContain('Exiting');
  }, 60_000);

  it('logs every unreachable dependency and exits with the first one’s code', async () => {
    const { code, output } = await startGateway({
      ...deadSmtp,
      // rediss://, so REDIS_CA_CERT from .env.dev stays valid.
      REDIS_URL: `rediss://localhost:${DEAD_PORT}`,
      KMS_ADDRESS: `localhost:${DEAD_PORT}`,
    });

    expect(code).toBe(EXIT_CODES.REDIS);
    expect(output).toContain(
      `Can't connect to Redis (localhost:${DEAD_PORT}): ECONNREFUSED`,
    );
    expect(output).toContain(
      `Can't connect to the KMS (localhost:${DEAD_PORT}): `,
    );
    expect(output).toContain("Exiting: can't reach Redis and the KMS");
    // Only the startup check reports it: no "Connection lost" line as well.
    expect(output).not.toContain('Connection lost');
  }, 60_000);
});
