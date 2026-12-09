import { lookup as dnsLookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { KeyConfigurationError, KeyProviderUnavailableError } from '../errors.js';

/**
 * Addresses a request made on a person's behalf must never reach: this
 * machine, private networks, link local ranges (where cloud metadata lives),
 * multicast and other special purpose blocks.
 */
const REFUSED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  REFUSED.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 127],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  REFUSED.addSubnet(network, prefix, 'ipv6');
}

/** Whether an address is one a customer supplied URL may be allowed to reach. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !REFUSED.check(address, 'ipv4');
  if (family !== 6) return false;
  // An IPv4 address written as IPv6 is judged as the IPv4 address it is.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped?.[1]) return !REFUSED.check(mapped[1], 'ipv4');
  return !REFUSED.check(address, 'ipv6');
}

export interface SafeFetchOptions {
  /**
   * Hostnames an operator allows although they resolve to an address that
   * is refused otherwise, for example a Vault on a private network. Exact,
   * lowercase names. Everything else about a request still applies.
   */
  readonly allowedHosts?: readonly string[];
  /**
   * The only certificate authority trusted for these requests, in PEM form.
   * Without one the public roots apply. Never the process wide extra CAs:
   * a CA given for one customer must not be trusted for another.
   */
  readonly caCertificate?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** Resolves a name to addresses. Tests replace it; the default asks the system resolver. */
  readonly resolve?: (hostname: string) => Promise<readonly string[]>;
}

const systemResolve = async (hostname: string): Promise<string[]> =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * A `fetch` for requests to an address a person typed. It speaks https only,
 * never follows a redirect, and decides where it connects before it does:
 * the name is resolved once, every resolved address must be acceptable, and
 * the connection goes to exactly the address that was checked, so a name
 * that answers differently a moment later changes nothing.
 *
 * Failures carry a category only. Refused destinations are configuration
 * errors; everything about the connection itself is "unavailable".
 */
export function createSafeFetch(options: SafeFetchOptions = {}): typeof fetch {
  const allowed = new Set((options.allowedHosts ?? []).map((host) => host.toLowerCase()));
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxBytes = options.maxResponseBytes ?? 64 * 1024;
  const resolve = options.resolve ?? systemResolve;

  return async (input, init) => {
    let url: URL;
    try {
      url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    } catch {
      throw new KeyConfigurationError('The key provider address is not a valid URL');
    }
    if (url.protocol !== 'https:') {
      throw new KeyConfigurationError('The key provider address must use https');
    }
    if (url.username !== '' || url.password !== '') {
      throw new KeyConfigurationError('The key provider address must not carry credentials');
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const literal = isIP(hostname) !== 0;
    let addresses: readonly string[];
    try {
      addresses = literal ? [hostname] : await resolve(hostname);
    } catch {
      throw new KeyProviderUnavailableError();
    }
    if (addresses.length === 0) throw new KeyProviderUnavailableError();
    if (!allowed.has(hostname) && !addresses.every(isPublicAddress)) {
      throw new KeyConfigurationError('The key provider address is not reachable from here');
    }
    const [address] = addresses;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });

    return new Promise<Response>((done, fail) => {
      const unavailable = () => {
        fail(new KeyProviderUnavailableError());
      };
      const outgoing = request(
        {
          // The checked address, not the name: nothing resolves it again.
          host: address,
          port: url.port === '' ? 443 : Number(url.port),
          path: `${url.pathname}${url.search}`,
          method: init?.method ?? 'GET',
          headers: {
            ...headers,
            host: url.host,
            ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
          },
          // Certificates are still checked against the name that was asked for.
          servername: literal ? undefined : hostname,
          ...(options.caCertificate === undefined ? {} : { ca: options.caCertificate }),
          rejectUnauthorized: true,
          timeout: timeoutMs,
          agent: false,
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          let size = 0;
          incoming.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              outgoing.destroy();
              unavailable();
              return;
            }
            chunks.push(chunk);
          });
          incoming.on('error', unavailable);
          incoming.on('end', () => {
            const status = incoming.statusCode ?? 502;
            // A redirect is an answer, never an instruction: the caller sees its status.
            const empty = status === 204 || status === 304 || (status >= 100 && status < 200);
            done(new Response(empty ? null : Buffer.concat(chunks), { status }));
          });
        },
      );
      outgoing.on('timeout', () => {
        outgoing.destroy();
        unavailable();
      });
      outgoing.on('error', unavailable);
      init?.signal?.addEventListener('abort', () => {
        outgoing.destroy();
        unavailable();
      });
      outgoing.end(body);
    });
  };
}
