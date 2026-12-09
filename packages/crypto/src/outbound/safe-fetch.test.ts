import { describe, expect, it, vi } from 'vitest';
import { KeyConfigurationError, KeyProviderUnavailableError } from '../errors.js';
import { createSafeFetch, isPublicAddress } from './safe-fetch.js';

const refused = (promise: Promise<unknown>) =>
  expect(promise).rejects.toBeInstanceOf(KeyConfigurationError);

describe('addresses a customer supplied URL may reach', () => {
  it('refuses this machine, private networks, link local and special ranges', () => {
    for (const address of [
      '127.0.0.1',
      '127.8.8.8',
      '0.0.0.0',
      '10.0.0.5',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.10',
      '100.64.0.1',
      // Where cloud metadata services answer.
      '169.254.169.254',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
      '::ffff:169.254.169.254',
      '64:ff9b::a00:5',
      'not-an-address',
      '',
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  it('accepts public addresses', () => {
    for (const address of [
      '8.8.8.8',
      '1.1.1.1',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });
});

describe('safe fetch', () => {
  const resolvesTo = (...addresses: string[]) => vi.fn(() => Promise.resolve(addresses));

  it('speaks https only and takes no credentials in the address', async () => {
    const safe = createSafeFetch({ resolve: resolvesTo('8.8.8.8') });
    for (const url of [
      'http://vault.example.test/v1/x',
      'ftp://vault.example.test/x',
      'file:///etc/passwd',
      'https://user:pass@vault.example.test/v1/x',
      'not a url',
    ]) {
      await refused(safe(url));
    }
  });

  it('refuses a name that resolves to a refused address, before connecting', async () => {
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '::1', '::ffff:10.0.0.5']) {
      const resolve = resolvesTo(address);
      await refused(createSafeFetch({ resolve })('https://vault.example.test/v1/x'));
      expect(resolve).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses when any one of several resolved addresses is refused', async () => {
    const resolve = resolvesTo('8.8.8.8', '10.0.0.5');
    await refused(createSafeFetch({ resolve })('https://vault.example.test/v1/x'));
  });

  it('refuses an address written as a literal, in every notation', async () => {
    const resolve = resolvesTo('8.8.8.8');
    const safe = createSafeFetch({ resolve });
    for (const url of [
      'https://127.0.0.1/v1/x',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/v1/x',
      'https://[::ffff:127.0.0.1]/v1/x',
      'https://10.0.0.5:8200/v1/x',
      // Notations a URL parser folds into an IPv4 address.
      'https://2130706433/v1/x',
      'https://0x7f.0.0.1/v1/x',
      'https://127.1/v1/x',
    ]) {
      await refused(safe(url));
    }
    // A literal is never looked up.
    expect(resolve).not.toHaveBeenCalled();
  });

  it('allows a refused address only for a host the operator listed, by exact name', async () => {
    const options = { allowedHosts: ['vault.internal.example.test'], timeoutMs: 300 };
    // Listed: the address check passes, and only the connection itself fails (nothing listens).
    await expect(
      createSafeFetch({ ...options, resolve: resolvesTo('127.0.0.1') })(
        'https://vault.internal.example.test:9/v1/x',
      ),
    ).rejects.toBeInstanceOf(KeyProviderUnavailableError);
    for (const other of ['other.internal.example.test', 'vault.internal.example.test.evil.test']) {
      await refused(
        createSafeFetch({ ...options, resolve: resolvesTo('127.0.0.1') })(`https://${other}/v1/x`),
      );
    }
  });

  it('reports a name that does not resolve as unavailable', async () => {
    const failing = createSafeFetch({ resolve: () => Promise.reject(new Error('ENOTFOUND')) });
    await expect(failing('https://vault.example.test/v1/x')).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
    const empty = createSafeFetch({ resolve: resolvesTo() });
    await expect(empty('https://vault.example.test/v1/x')).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
  });
});
