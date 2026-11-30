// Runs against the installed npm archive (see scripts/check-package.mjs).
const assert = require('node:assert/strict');
const { Mailer, MailerError, ErrorCodes, SimpleEncoding, VERSION } = require('@oxog/mailer');
const { version } = require('@oxog/mailer/package.json');

assert.equal(VERSION, version);
assert.equal(typeof Mailer, 'function');
assert.equal(SimpleEncoding.base64Encode('hi'), 'aGk=');
assert.throws(
  () => new Mailer({ host: '' }),
  (error) => error instanceof MailerError && error.code === ErrorCodes.INVALID_CONFIG,
);

// An unreachable server must reject, not crash the process with an unhandled 'error' event.
const mailer = new Mailer({ host: '127.0.0.1', port: 1, connectionTimeout: 2000 });
mailer.send({ from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't' }).then(
  () => {
    throw new Error('expected a connection failure');
  },
  (error) => {
    assert.ok(error instanceof MailerError);
    assert.equal(error.code, ErrorCodes.CONNECTION_FAILED);
    console.log(`CJS smoke test passed (@oxog/mailer@${VERSION})`);
  },
);
