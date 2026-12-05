// Run with Node.js 20+ from this checkout. The source and npm cache are staged
// beside the checkout in mochi2d-upstream. Only the browser bundle and its
// licenses are copied into ui/.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const commit = '4378a87535b0b55101615e05892957b311cc2c5a';
const version = '0.24.1';
const archiveHash = 'b5522440112a4660ba0bcb84bf9fe38bda3e3facd82c79a0b9d3116d085460bc';
const sourceUrl = `https://codeload.github.com/waifucave/Mochi2D/tar.gz/${commit}`;
const checkout = fileURLToPath(new URL('../', import.meta.url));
const staging = join(dirname(checkout), 'mochi2d-upstream');
const upstream = join(staging, `Mochi2D-${commit}`);
const archivePath = `${upstream}.tar.gz`;
const ui = join(checkout, 'ui');
const runtimeName = 'mochi-runtime.js';
const licenseName = 'mochi-runtime.LICENSE';
const noticesName = 'mochi-runtime.THIRD_PARTY_NOTICES.md';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.signal ?? result.status})`);
  }
}

function verifyArchive(bytes) {
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== archiveHash) throw new Error(`Unexpected SHA-256 for ${archivePath}: ${actualHash}`);
}

await mkdir(staging, { recursive: true });
const archive = await readFile(archivePath).catch(async (error) => {
  if (error.code !== 'ENOENT') throw error;
  const response = await fetch(sourceUrl, {
    headers: { 'user-agent': 'DeepFish-build' },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Downloading Mochi2D failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  verifyArchive(bytes);
  await writeFile(archivePath, bytes);
  return bytes;
});
verifyArchive(archive);
run('tar', ['-xzf', archivePath, '-C', staging]);

const npmArgs = [
  'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--include=dev', '--include=optional',
  '--registry=https://registry.npmjs.org', '--cache=../npm-cache',
];
if (process.platform === 'win32') {
  // cmd.exe is needed for npm.cmd. Its command line contains only the fixed arguments above.
  run('cmd.exe', ['/d', '/s', '/c', `"npm.cmd ${npmArgs.join(' ')}"`], {
    cwd: upstream,
    windowsVerbatimArguments: true,
  });
} else {
  run('npm', npmArgs, { cwd: upstream });
}

const { licenseBanner } = await import(pathToFileURL(join(upstream, 'scripts/license-banner.mjs')).href);
const upstreamNotices = await readFile(join(upstream, 'THIRD_PARTY_NOTICES.md'), 'utf8');
const includedNotices = ['fflate', 'musl'].map((name) => {
  const section = upstreamNotices.match(new RegExp(`^## ${name}\\r?\\n[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm'));
  if (!section) throw new Error(`Missing upstream notice for ${name}`);
  return section[0].trimEnd();
});
const output = `dist/deepfish/${runtimeName}`;
const metafile = 'dist/deepfish/meta.json';
run(process.execPath, [
  'node_modules/esbuild/bin/esbuild', 'src/lib/index.ts', '--bundle', '--format=esm',
  '--platform=browser', '--target=es2022', '--minify', '--legal-comments=eof',
  `--define:__MOCHI2D_VERSION__=${JSON.stringify(version)}`,
  `--banner:js=${licenseBanner(['fflate', 'musl']).replace('THIRD_PARTY_NOTICES.md', noticesName)}\n/*! Source: https://github.com/waifucave/Mochi2D/tree/${commit} | License text: ${licenseName} */`,
  `--outfile=${output}`, `--metafile=${metafile}`,
], { cwd: upstream });

const { outputs } = JSON.parse(await readFile(join(upstream, metafile), 'utf8'));
const bundle = outputs[output];
if (Object.keys(outputs).length !== 1 || !bundle || bundle.imports.length) {
  throw new Error('Mochi2D must produce one self-contained ES module');
}
const unexpectedInputs = Object.keys(bundle.inputs)
  .filter((input) => !input.startsWith('src/') && !input.startsWith('node_modules/fflate/'));
if (unexpectedInputs.length) throw new Error(`Review bundled inputs: ${unexpectedInputs.join(', ')}`);

await copyFile(join(upstream, 'LICENSE'), join(ui, licenseName));
await writeFile(join(ui, noticesName), [
  '# Mochi2D runtime third-party notices',
  `Mochi2D ${version} is licensed under [MIT](${licenseName}). The browser bundle includes fflate and code ported from musl. The notices below are reproduced from [the pinned source](https://github.com/waifucave/Mochi2D/blob/${commit}/THIRD_PARTY_NOTICES.md).`,
  ...includedNotices,
].join('\n\n') + '\n');
await copyFile(join(upstream, output), join(ui, runtimeName));
console.log(`Built ui/${runtimeName} from Mochi2D ${version} (${commit})`);
