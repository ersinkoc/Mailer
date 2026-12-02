// Runs against the installed npm archive (see scripts/check-package.mjs).
import { strict as assert } from 'node:assert';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { Mailer, MailerError, ErrorCodes, SimpleEncoding, VERSION } from '@oxog/mailer';

const require = createRequire(import.meta.url);
const commonjs = require('@oxog/mailer');
const { version } = JSON.parse(readFileSync(require.resolve('@oxog/mailer/package.json'), 'utf8'));

assert.equal(VERSION, version);
// ESM and CommonJS are separate builds with the same exports (classes are separate copies).
assert.deepEqual(Object.keys(commonjs).sort(), [
  'ErrorCodes',
  'Mailer',
  'MailerError',
  'SimpleEncoding',
  'VERSION',
]);
assert.deepEqual(commonjs.ErrorCodes, ErrorCodes);
assert.equal(commonjs.VERSION, VERSION);
for (const [name, value] of Object.entries({ Mailer, MailerError, SimpleEncoding })) {
  assert.equal(commonjs[name].name, value.name, `${name} is named differently in ESM and CommonJS`);
}

// A minimal SMTP server on 127.0.0.1: deliver one message end to end.
const received = [];
const server = createServer((socket) => {
  let buffer = '';
  let data = null;
  socket.write('220 smoke ESMTP\r\n');
  socket.on('data', (chunk) => {
    buffer += chunk.toString('latin1');
    let index;
    while ((index = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (data) {
        if (line === '.') {
          received.push(data.join('\r\n'));
          data = null;
          socket.write('250 2.0.0 Ok: queued\r\n');
        } else data.push(line);
      } else if (line.startsWith('EHLO')) socket.write('250-smoke\r\n250 8BITMIME\r\n');
      else if (line === 'DATA') {
        data = [];
        socket.write('354 go ahead\r\n');
      } else if (line === 'QUIT') socket.end('221 bye\r\n');
      else socket.write('250 2.0.0 Ok\r\n');
    }
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const mailer = new Mailer({ host: '127.0.0.1', port: server.address().port, name: 'smoke.test' });
const result = await mailer.send({
  from: { name: 'Smoke Tëst', address: 'smoke@example.com' },
  to: 'rcpt@example.com',
  subject: 'Grüße',
  text: '.leading dot',
});
assert.equal(received.length, 1);
assert.match(
  received[0],
  new RegExp(`^Message-ID: <${result.messageId.replace(/[.]/g, '\\.')}>$`, 'm'),
);
assert.match(received[0], /^Subject: =\?UTF-8\?B\?R3LDvMOfZQ==\?=$/m);
assert.match(received[0], /^\.\.leading dot$/m);

await assert.rejects(
  mailer.send({
    from: 'smoke@example.com',
    to: 'rcpt@example.com',
    subject: 'a\r\nBcc: x@example.com',
    text: 'x',
  }),
  (error) => error instanceof MailerError && error.code === ErrorCodes.INVALID_CONFIG,
);
await mailer.close();
server.close();
console.log(`ESM smoke test passed (@oxog/mailer@${VERSION})`);
