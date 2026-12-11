import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Spawner } from '../commands/run.js';
import { CliError } from '../errors.js';

/**
 * cross-spawn decides at load time whether it is on Windows, and CI has no
 * Windows runner. These tests load a second copy with the platform reported as
 * win32 and inspect what it would hand to cmd.exe. They cover the escaping
 * EnvVault relies on, not cmd.exe itself.
 */

interface Parsed {
  command: string;
  args: string[];
  options: { windowsVerbatimArguments?: boolean };
}
type WindowsSpawn = Spawner & {
  _parse: (command: string, args: string[], options: object) => Parsed;
};

const require = createRequire(import.meta.url);
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const SWITCHES = ['/d', '/e:on', '/v:off', '/s', '/c'];
let dir: string;
let spawn: WindowsSpawn;
let env: NodeJS.ProcessEnv;

function fresh(): void {
  for (const key of Object.keys(require.cache)) {
    if (/node_modules[\\/](cross-spawn|which|isexe|path-key|shebang-)/.test(key)) {
      Reflect.deleteProperty(require.cache, key);
    }
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'envvault-spawn-'));
  for (const name of ['tool.cmd', 'legacy.bat', 'native.exe']) writeFileSync(join(dir, name), '');
  env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  fresh();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  spawn = require('cross-spawn') as WindowsSpawn;
});

afterAll(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  fresh();
  rmSync(dir, { recursive: true, force: true });
});

const parse = (command: string, args: string[]) => spawn._parse(command, args, { env });
// cmd.exe /s strips the outer pair of quotes; what is left is the line it parses.
const line = (parsed: Parsed) => (parsed.args.at(-1) ?? '').slice(1, -1);

describe('process spawning on Windows', () => {
  it('runs a native executable directly, with its arguments untouched', () => {
    const args = ['a&b', '%PATH%', 'say "hi"'];
    const parsed = parse('native.exe', args);
    expect(parsed.command).toBe('native.exe');
    expect(parsed.args).toEqual(args);
    expect(parsed.options.windowsVerbatimArguments).toBeUndefined();
  });

  it.each(['tool.cmd', 'legacy.bat'])('quotes every argument handed to %s', (file) => {
    const parsed = parse(file, ['a&calc', 'x|y', 'p>q', 'two words']);
    expect(parsed.command).toBe('cmd.exe');
    expect(parsed.args.slice(0, -1)).toEqual(SWITCHES);
    expect(parsed.options.windowsVerbatimArguments).toBe(true);
    const command = line(parsed);
    for (const quoted of ['"a&calc"', '"x|y"', '"p>q"', '"two words"']) {
      expect(command).toContain(quoted);
    }
    // Nothing a shell acts on sits outside a quoted argument.
    expect(command.replace(/"[^"]*"/g, '')).not.toMatch(/[&|<>^]/);
  });

  it('stops variable expansion inside an argument', () => {
    const command = line(parse('tool.cmd', ['%PATH%', '%COMSPEC% /c calc']));
    expect(command.replaceAll('%%cd:~,%', '')).not.toContain('%');
    expect(command).toContain('%%cd:~,%PATH%%cd:~,%');
  });

  it('keeps a quote or a trailing backslash from closing the argument early', () => {
    const command = line(parse('tool.cmd', ['say "hi" & calc', 'C:\\dir\\']));
    expect(command).toContain('"say ""hi"" & calc"');
    expect(command).toContain('"C:\\dir\\\\"');
  });

  it('treats a batch file named with trailing dots or spaces as a batch file', () => {
    for (const name of ['tool.cmd ', 'tool.cmd.', 'tool.cmd . ']) {
      const parsed = parse(name, ['a&calc']);
      expect(parsed.command).toBe('cmd.exe');
      expect(line(parsed)).toContain('"a&calc"');
    }
  });

  it('refuses a line break, which cmd.exe would read as a second command', () => {
    for (const args of [['one\ncalc'], ['one\r\ncalc']]) {
      expect(() => parse('tool.cmd', args)).toThrow(TypeError);
    }
    expect(() => parse('tool\n.cmd', [])).toThrow(TypeError);
  });

  it('reports a refused command as a start failure and spawns nothing', async () => {
    const failure = await launch('tool.cmd', ['one\ncalc'], { ...env }, dir, spawn, false).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).message).toBe('Could not start tool.cmd.');
  });
});
