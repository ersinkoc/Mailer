import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run with npm run verify:package.');
const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const fixture = mkdtempSync(join(tmpdir(), 'oxog-mailer-package-'));

try {
  execFileSync(process.execPath,
    [npm, 'pack', '--ignore-scripts', '--pack-destination', fixture], { cwd: root });
  const archives = readdirSync(fixture).filter(name => name.endsWith('.tgz'));
  if (archives.length !== 1) throw new Error('Expected one npm package archive.');
  writeFileSync(join(fixture, 'package.json'), '{"private":true}');
  // npm exports allow-scripts as an environment flag that project installs reject.
  const installEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    name.toLowerCase() !== 'npm_config_allow_scripts'
  ));
  execFileSync(process.execPath, [npm, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-package-lock', join(fixture, archives[0])], { cwd: fixture, env: installEnv, stdio: 'inherit' });

  writeFileSync(join(fixture, 'runtime.mjs'), `
    import { strict as assert } from 'assert';
    import { createRequire } from 'module';
    import { Mailer, MailerError, ErrorCodes, SimpleEncoding, VERSION } from '@oxog/mailer';
    const commonjs = createRequire(import.meta.url)('@oxog/mailer');
    assert.equal(typeof Mailer, 'function');
    assert.equal(VERSION, process.argv[2]);
    for (const [name, value] of Object.entries({ Mailer, MailerError, ErrorCodes, SimpleEncoding, VERSION })) {
      assert.equal(commonjs[name], value);
    }
  `);
  writeFileSync(join(fixture, 'consumer.mts'), `
    import { Mailer, type Message } from '@oxog/mailer';
    export type Email = (mailer: Mailer, message: Message) => ReturnType<Mailer['send']>;
  `);
  writeFileSync(join(fixture, 'consumer.cts'), `
    import mailer = require('@oxog/mailer');
    export type Email = (client: mailer.Mailer, message: mailer.Message) => ReturnType<mailer.Mailer['send']>;
  `);
  const runtimes = [process.execPath, process.env.MAILER_COMPAT_NODE].filter(Boolean);
  for (const runtime of new Set(runtimes)) {
    execFileSync(runtime, ['runtime.mjs', version], { cwd: fixture, stdio: 'inherit' });
    const nodeVersion = execFileSync(runtime, ['--version'], { encoding: 'utf8' }).trim();
    process.stdout.write(`Installed @oxog/mailer@${version} passed ESM and CommonJS on Node ${nodeVersion}.\n`);
  }
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
    '--module', 'NodeNext', '--typeRoots', join(root, 'node_modules/@types'), '--types', 'node',
    'consumer.mts', 'consumer.cts'], { cwd: fixture, stdio: 'inherit' });
  process.stdout.write(`Installed @oxog/mailer@${version} passed the NodeNext declaration check.\n`);
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
