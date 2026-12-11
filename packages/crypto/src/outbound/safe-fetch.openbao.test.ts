import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { KeyConfigurationError, KeyProviderUnavailableError } from '../errors.js';
import { type DevOpenBao, startDevOpenBao } from '../openbao/dev-server.js';
import { TransitClient } from '../openbao/transit-client.js';
import { createSafeFetch } from './safe-fetch.js';

/**
 * Against real TLS: an OpenBao dev server with its own certificate authority,
 * standing in for a customer's instance, and a second server with the same
 * certificate that misbehaves on purpose.
 */
const binary = process.env.INTEGRATION_TEST_OPENBAO_BIN;

describe.skipIf(!binary)('safe fetch against a TLS server with its own CA', () => {
  let bao: DevOpenBao;
  let ca: string;
  let hostile: Server;
  let hostilePort: number;
  const seen: string[] = [];

  beforeAll(async () => {
    bao = await startDevOpenBao(binary ?? '', { tls: true });
    ca = bao.caCertificate ?? '';
    const directory = bao.certificateDirectory ?? '';
    hostile = createServer(
      {
        cert: readFileSync(join(directory, 'vault-cert.pem')),
        key: readFileSync(join(directory, 'vault-key.pem')),
      },
      (request, response) => {
        seen.push(request.url ?? '');
        if (request.url === '/redirect') {
          response.writeHead(302, { location: `${bao.address}/v1/sys/health` }).end();
        } else if (request.url === '/large') {
          response.writeHead(200).end('x'.repeat(200_000));
        } else if (request.url === '/slow') {
          // Never answers.
        } else {
          response.writeHead(200).end('{"data":{}}');
        }
      },
    );
    await new Promise<void>((resolve) => {
      hostile.listen(0, '127.0.0.1', resolve);
    });
    hostilePort = (hostile.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await new Promise((resolve) => hostile.close(resolve));
    await bao.stop();
  });

  const local = { allowedHosts: ['127.0.0.1', 'localhost'] };

  it('reaches the server when its own CA is given, and only then', async () => {
    const trusted = createSafeFetch({ ...local, caCertificate: ca });
    expect((await trusted(`${bao.address}/v1/sys/health`)).status).toBe(200);
    // Without that CA the certificate is unknown: the process wide store is not consulted.
    await expect(createSafeFetch(local)(`${bao.address}/v1/sys/health`)).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
  });

  it('does not trust a CA given for another connection', async () => {
    const other = await startDevOpenBao(binary ?? '', { tls: true });
    try {
      const wrong = createSafeFetch({ ...local, caCertificate: other.caCertificate ?? '' });
      await expect(wrong(`${bao.address}/v1/sys/health`)).rejects.toBeInstanceOf(
        KeyProviderUnavailableError,
      );
      // Each CA opens its own server and no other.
      const right = createSafeFetch({ ...local, caCertificate: other.caCertificate ?? '' });
      expect((await right(`${other.address}/v1/sys/health`)).status).toBe(200);
    } finally {
      await other.stop();
    }
  }, 60_000);

  it('is refused on loopback unless the operator listed the host', async () => {
    await expect(
      createSafeFetch({ caCertificate: ca })(`${bao.address}/v1/sys/health`),
    ).rejects.toBeInstanceOf(KeyConfigurationError);
  });

  it('checks the certificate against the name that was asked for', async () => {
    const port = new URL(bao.address).port;
    const options = { caCertificate: ca, resolve: () => Promise.resolve(['127.0.0.1']) };
    // The certificate names localhost.
    const named = createSafeFetch({ ...options, allowedHosts: ['localhost'] });
    expect((await named(`https://localhost:${port}/v1/sys/health`)).status).toBe(200);
    // Another name pointed at the same address does not get that certificate accepted.
    const other = createSafeFetch({ ...options, allowedHosts: ['vault.customer.example.test'] });
    await expect(
      other(`https://vault.customer.example.test:${port}/v1/sys/health`),
    ).rejects.toBeInstanceOf(KeyProviderUnavailableError);
  });

  it('connects to the address it checked, and looks the name up once', async () => {
    const port = new URL(bao.address).port;
    // A name that answers differently the second time it is asked.
    const resolve = vi
      .fn<(hostname: string) => Promise<string[]>>()
      .mockResolvedValueOnce(['127.0.0.1'])
      .mockResolvedValue(['203.0.113.9']);
    const safe = createSafeFetch({ allowedHosts: ['localhost'], caCertificate: ca, resolve });
    expect((await safe(`https://localhost:${port}/v1/sys/health`)).status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('never follows a redirect', async () => {
    const safe = createSafeFetch({ ...local, caCertificate: ca });
    const before = seen.length;
    const response = await safe(`https://127.0.0.1:${String(hostilePort)}/redirect`);
    expect(response.status).toBe(302);
    expect(seen.slice(before)).toEqual(['/redirect']);
  });

  it('gives up on an answer that is too large or never comes', async () => {
    const safe = createSafeFetch({ ...local, caCertificate: ca, timeoutMs: 400 });
    for (const path of ['/large', '/slow']) {
      await expect(safe(`https://127.0.0.1:${String(hostilePort)}${path}`)).rejects.toBeInstanceOf(
        KeyProviderUnavailableError,
      );
    }
  });

  it('carries Transit calls to a customer instance through it', async () => {
    await bao.api('POST', 'sys/mounts/transit', { type: 'transit' });
    await bao.api('POST', 'transit/keys/customer', { type: 'aes256-gcm96', derived: true });
    const transit = new TransitClient({
      address: bao.address,
      mount: 'transit',
      keyName: 'customer',
      token: () => Promise.resolve(bao.rootToken),
      fetch: createSafeFetch({ ...local, caCertificate: ca }),
    });
    const context = Buffer.from('synthetic-context');
    const wrapped = await transit.encrypt(Buffer.alloc(32, 9), context);
    expect(wrapped.ciphertext).toMatch(/^vault:v1:/);
    expect((await transit.decrypt(wrapped.ciphertext, context)).equals(Buffer.alloc(32, 9))).toBe(
      true,
    );
    // An answer that is not Transit's is refused, never used as a key.
    const elsewhere = new TransitClient({
      address: `https://127.0.0.1:${String(hostilePort)}`,
      mount: 'transit',
      keyName: 'customer',
      token: () => Promise.resolve(bao.rootToken),
      fetch: createSafeFetch({ ...local, caCertificate: ca }),
    });
    await expect(elsewhere.encrypt(Buffer.alloc(32, 9), context)).rejects.toBeInstanceOf(
      KeyConfigurationError,
    );
  });
});
