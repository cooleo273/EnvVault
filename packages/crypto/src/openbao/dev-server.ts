import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSafeFetch } from '../outbound/safe-fetch.js';

/**
 * A throwaway OpenBao in dev mode for tests: in memory, unsealed, on a free
 * loopback port, with a random root token. Nothing it holds outlives `stop`.
 */
export interface DevOpenBao {
  readonly address: string;
  readonly rootToken: string;
  /** The single unseal key of a dev mode server. */
  readonly unsealKey: string;
  /** In TLS mode: the certificate authority the server created for itself, in PEM form. */
  readonly caCertificate: string | null;
  /** In TLS mode: the directory holding `vault-cert.pem` and `vault-key.pem`, for test servers. */
  readonly certificateDirectory: string | null;
  /** Calls the HTTP API with the root token. Resolves with the status and parsed body. */
  api(method: string, path: string, body?: object): Promise<{ status: number; data: unknown }>;
  stop(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('No free port'));
      });
    });
  });
}

export async function startDevOpenBao(
  binary: string,
  options: { tls?: boolean } = {},
): Promise<DevOpenBao> {
  const port = await freePort();
  const address = `${options.tls ? 'https' : 'http'}://127.0.0.1:${String(port)}`;
  const rootToken = randomBytes(24).toString('hex');
  // Dev mode saves the root token through the token helper, into the home directory.
  const home = mkdtempSync(join(tmpdir(), 'openbao-home-'));
  const child: ChildProcess = spawn(
    binary,
    [
      'server',
      '-dev',
      `-dev-root-token-id=${rootToken}`,
      `-dev-listen-address=127.0.0.1:${String(port)}`,
      // The server makes its own CA and certificate, in a directory removed on stop.
      ...(options.tls ? ['-dev-tls', `-dev-tls-cert-dir=${home}`] : []),
    ],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
      env: { HOME: home, PATH: process.env.PATH ?? '' },
    },
  );
  // Dev mode prints its unseal key once, at start.
  let output = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    if (output.length < 65_536) output += chunk;
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve();
    });
  });

  let caCertificate: string | null = null;
  // In TLS mode requests trust that one CA and nothing else, like a workspace's own setting.
  const send = (url: string, init?: RequestInit) =>
    caCertificate === null
      ? fetch(url, init)
      : createSafeFetch({ allowedHosts: ['127.0.0.1'], caCertificate })(url, init);

  const api: DevOpenBao['api'] = async (method, path, body) => {
    const response = await send(`${address}/v1/${path}`, {
      method,
      headers: { 'x-vault-token': rootToken, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, data: text === '' ? null : (JSON.parse(text) as unknown) };
  };
  const stop = async () => {
    child.kill('SIGTERM');
    await exited;
    rmSync(home, { recursive: true, force: true });
  };

  // Up to 30 seconds: a busy test machine starts it slowly.
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      if (options.tls && caCertificate === null) {
        const file = join(home, 'vault-ca.pem');
        if (!existsSync(file)) throw new Error('no certificate yet');
        caCertificate = readFileSync(file, 'utf8');
      }
      const health = await send(`${address}/v1/sys/health`);
      const unsealKey = /Unseal Key: (\S+)/.exec(output)?.[1];
      if (health.status === 200 && unsealKey) {
        return {
          address,
          rootToken,
          unsealKey,
          caCertificate,
          certificateDirectory: options.tls ? home : null,
          api,
          stop,
        };
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop();
  throw new Error('OpenBao dev server did not start');
}
