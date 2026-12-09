import { describe, expect, it } from 'vitest';
import { checkDatabaseHost, databaseHost, isLoopbackHost } from './database-host.js';

// A name under the reserved .test domain: it never resolves.
const REMOTE = 'db.remote.example.test';
const remote = `postgresql://operator@${REMOTE}:5432/envvault`;

describe('database host check', () => {
  it('allows this machine without being asked', () => {
    for (const url of [
      'postgresql://u@localhost:5432/db',
      'postgresql://u@127.0.0.1/db',
      'postgresql://u@[::1]:5432/db',
      'postgresql:///db?host=/var/run/postgresql',
    ]) {
      expect(checkDatabaseHost(url, undefined).allowed, url).toBe(true);
    }
  });

  it('refuses another host until that exact host is given', () => {
    const refused = checkDatabaseHost(remote, undefined);
    expect(refused).toMatchObject({ allowed: false, host: REMOTE });
    expect(refused.allowed ? '' : refused.reason).toContain(`--database-host ${REMOTE}`);
    for (const wrong of ['localhost', `${REMOTE}.`, REMOTE.toUpperCase(), '']) {
      expect(checkDatabaseHost(remote, wrong).allowed, wrong).toBe(false);
    }
    expect(checkDatabaseHost(remote, REMOTE)).toEqual({ allowed: true, host: REMOTE });
  });

  it('reads the host the way the driver does, including the host parameter', () => {
    expect(databaseHost(`postgresql://u@localhost/db?host=${REMOTE}`)).toBe(REMOTE);
    expect(checkDatabaseHost(`postgresql://u@localhost/db?host=${REMOTE}`, undefined).allowed).toBe(
      false,
    );
  });

  it('does not mistake a remote name for this machine', () => {
    for (const host of [
      'localhost.example.test',
      '127.0.0.1.example.test',
      '10.0.0.5',
      '0.0.0.0',
      '::',
    ]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});
