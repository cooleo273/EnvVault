// Downloads the pinned OpenBao release used by the key provider integration tests.
// The checksums are pinned here, so a changed release asset is refused, not trusted.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const VERSION = '2.7.3';
const SHA256 = {
  'darwin-arm64': '1189f85499b36c0134e8e6bf0bffe71dfe1b085ab5d223324a5bccc2a59d62f7',
  'darwin-x64': 'fff61d45dd5ca7bbae8668fc07e9d6c7a6662e94e5cdf729b798a8cfcb3a8196',
  'linux-arm64': 'b505b07af4206fdf0e81b747fcb7e9e63f2c2b05e26ead973cce62d0ed07d0e0',
  'linux-x64': '131df9a21cf3dd2dff47107110b369c9974cbdaa482bcbc723b81b3403c68ecd',
};

const platform = `${process.platform}-${process.arch}`;
const expected = SHA256[platform];
if (!expected) {
  console.error(`No pinned OpenBao ${VERSION} build for ${platform}.`);
  process.exit(1);
}

const directory = resolve('.envvault', 'bin', `openbao-${VERSION}`);
const binary = join(directory, 'bao');
if (existsSync(binary)) {
  console.log(binary);
  process.exit(0);
}

const arch = process.arch === 'x64' ? 'amd64' : 'arm64';
const asset = `openbao_${VERSION}_${process.platform}_${arch}.tar.gz`;
const url = `https://github.com/openbao/openbao/releases/download/v${VERSION}/${asset}`;
const response = await fetch(url, { redirect: 'follow' });
if (!response.ok) {
  console.error(`Download failed with status ${String(response.status)}.`);
  process.exit(1);
}
const archive = Buffer.from(await response.arrayBuffer());
const actual = createHash('sha256').update(archive).digest('hex');
if (actual !== expected) {
  console.error(`Checksum mismatch for ${asset}. Nothing was installed.`);
  process.exit(1);
}

mkdirSync(directory, { recursive: true });
// Beside the destination, because a rename cannot cross filesystems and the
// temporary directory of a CI runner may be on another one.
const work = mkdtempSync(join(directory, 'download-'));
try {
  const file = join(work, asset);
  writeFileSync(file, archive);
  execFileSync('tar', ['-xzf', file, '-C', work, 'bao']);
  renameSync(join(work, 'bao'), binary);
  chmodSync(binary, 0o755);
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(binary);
