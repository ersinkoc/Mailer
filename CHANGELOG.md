# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Errors from `beforeSend` / `afterSend` handlers and from plugin `uninstall()` during
  `close()` were dropped silently when no `error` listener was registered, and a rejected
  promise from an async plugin `install()` / `uninstall()` was an unhandled rejection. They
  are now emitted as `error` events (`EPLUGIN`) as before, or logged with `console.error`
  (prefixed `[@oxog/mailer]`) when nobody listens. Failures that already reject `send()` or
  `close()` are not logged.
- An `error` listener that threw aborted `close()` halfway (remaining plugins not
  uninstalled, connections left open, the mailer not marked closed) and made `send()` and
  `close()` reject with the listener's error instead of the original one; on a forwarded
  connection error it escaped as an uncaught exception. The listener's error is now logged
  with `console.error` and the original work and error are kept.
- `unuse()` left the plugin installed when its `uninstall()` threw, so it could not be
  installed again and `close()` uninstalled it a second time. It still throws `EPLUGIN`, but
  the plugin is removed.
- A custom `logger` whose method threw (or returned a rejected promise) failed the `send()`
  it was logging, or left an unhandled rejection. Logger errors are now logged with
  `console.error` (prefixed `[@oxog/mailer] The logger threw:`) and the send continues.

## [1.4.3] - 2026-12-04

### Fixed

- `connectionTimeout`, `greetingTimeout` and `socketTimeout` accepted values that Node.js
  timers cannot represent. Above 2147483647 ms (for example `Infinity` meant as "no
  timeout") the timer fired after 1 ms, so every `send()` failed at once with
  `No greeting from the server after Infinityms`; a negative or infinite `socketTimeout`
  made `send()` reject with a raw `RangeError` instead of a `MailerError`. The constructor
  now rejects such values with `INVALID_CONFIG`; `0` (and an unset option) still means the
  default.
- `pool.idle` above 2147483647 ms (for example `Infinity`, meant as "never close idle
  connections") closed every pooled connection about 1 ms after its send, because Node.js
  runs such timers at once, so each `send()` opened and authenticated a new connection.
  Such a value now keeps idle connections open, like an unset or `0` `pool.idle`.

### Documentation

- README options listing and `MailerOptions.port` JSDoc: a missing, `0` or `NaN` port uses
  the default for the `secure` setting (587, or 465 with `secure: true`), so
  `Number(process.env.SMTP_PORT)` of an unset variable falls back to it; a port outside
  1-65535 throws `INVALID_CONFIG`; a non-integer port such as `587.5` is accepted by the
  constructor, but every send then rejects with Node's `ERR_SOCKET_BAD_PORT` `RangeError`.

## [1.4.2] - 2026-12-03

### Security

- Parsing an address string (`from`, `to`, `cc`, `bcc` given as `Name <address>` or a bare address) took cubic time on long runs of whitespace, so `send()` with an untrusted, oversized address could block the event loop for seconds to minutes before validation rejected it. The address is now parsed in linear time; accepted formats and parsed results are unchanged.

### Fixed

- A `send()` still waiting for a free connection (or for the rate limiter) when `close()` was called opened a new SMTP connection after `close()` had resolved. Nothing closed that connection any more (`close()` on a closed `Mailer` returns early), so the socket stayed open. Such sends now fail with `CONNECTION_FAILED`; a `send()` on the `SMTPClient` made after `close()` still connects as before.

## [1.4.1] - 2026-12-02

### Documentation

- README examples are now tested (`tests/readme/`): the Quick Start, provider factory, error handling and plugin examples run against the local fake SMTP server, the `MailerOptions` / `Message` listings are compared with the exported types, and a drift guard fails when the README changes without the test. The listings were corrected to match the types: `Message.to` is optional (at least one of `to`, `cc` or `bcc` is required), and `tls.minVersion` is `'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3'`, not any string.

## [1.4.0] - 2026-12-02

### Changed

- An invalid `from` address is now reported with code `ESENDER` (`ErrorCodes.INVALID_SENDER`), as
  documented for sender problems, instead of `ERECIPIENT`. Recipient addresses still use
  `ERECIPIENT`.
- Authenticating over a session without TLS (the server offers no STARTTLS and `requireTLS` is not
  set) now emits a one-time `SecurityWarning` (code `MAILER_PLAINTEXT_AUTH`) through
  `process.emitWarning`. Sending still works; set `requireTLS: true` to refuse such sessions.

### Fixed

- An invalid `message.date` (for example `new Date('foo')`) was sent as the header
  `Date: Invalid Date`. It is now rejected with `ECONFIG` before connecting.

## [1.3.1] - 2026-12-02

### Fixed

- Addresses with an internationalized domain (`user@münchen.de`) were sent as raw UTF-8 in
  `MAIL FROM` / `RCPT TO` and in the `From` / `To` / `Cc` headers, which servers without
  SMTPUTF8 reject. The domain is now sent in its ASCII (punycode) form
  (`user@xn--mnchen-3ya.de`). Non-ASCII local parts are unchanged.
- Address validation checked the first `<...>` in an address string while the message went to
  the last one, so `'"Help <help@example.com>" <not-an-email>'` passed validation and was sent
  to `not-an-email`. Validation now checks the address that is actually used.

## [1.3.0] - 2026-12-02

### Changed

- The package is now `"type": "module"` and is built with tsup into one bundled file per
  format: `dist/index.js` (ESM) with `dist/index.d.ts`, and `dist/index.cjs` (CommonJS)
  with `dist/index.d.cts`. `import` and `require()` of `@oxog/mailer` (and
  `@oxog/mailer/package.json`) work as before and expose the same exports and types.
  The syntax level stays ES2020.
- `main` is now `./dist/index.cjs`, `module` `./dist/index.js` and `types` `./dist/index.d.cts`.
  The previous per-module files (`dist/Mailer.js`, `dist/core/*`, `dist/errors/*`, ...),
  `dist/index.mjs` / `dist/index.d.mts` and the declaration maps are no longer shipped; none
  of them was reachable through the `exports` map.
- ESM is a real build instead of a wrapper around the CommonJS files, so an application that
  loads the package both with `import` and with `require()` gets two copies: an error thrown
  by one copy is not `instanceof MailerError` from the other. Check `error.code` (or
  `error.name === 'MailerError'`) when mixing module systems.
- `VERSION` is inlined at build time instead of reading `package.json` at runtime (same value).
- `engines.node` is `>=18` (was `>=14.0.0`); CI already tested Node 18 and later only.
- Declares `"sideEffects": false`, so bundlers can drop unused exports.

### Internal

- Tooling: adopted oxog-standard. Tests run on vitest 4 instead of jest (same tests and
  coverage thresholds); lint is ESLint 10 with typescript-eslint recommended-type-checked;
  managed CI, Trusted Publishing release workflow and packed-archive checks (publint, Are
  The Types Wrong, consumer type fixtures in `tests/package`).

## [1.2.1] - 2026-12-01

### Fixed

- `Plugin.install(mailer)` was typed with an empty forward-declared `Mailer` class, so a
  plugin written against the exported `Plugin` type could not call `mailer.on()`,
  `mailer.send()` or any other method without a cast. It now receives the real `Mailer` type.

## [1.2.0] - 2026-11-30

This release includes the unpublished 1.1.1 changes. 1.1.0 on npm could not be
loaded with `require()` (its `dist/index.js` was ES module code) and had no
`dist/index.mjs` for `import`, and it waited for a server reply after every
line of the message body, so messages could not be delivered.

### Fixed

- Packaging: working CommonJS and ESM entry points with matching type declarations (`.d.ts` for `require`, `.d.mts` for `import`); `@oxog/mailer/package.json` is exported.
- Message content and the DATA terminator are sent in one write instead of one command per line.
- An unreachable server, a dropped connection or an idle socket timeout no longer crash the process with an unhandled `error` event when no `error` listener is attached; the error is delivered through the rejected promise.
- Commands still waiting for a reply are rejected when the connection closes, errors or times out; `send()` no longer hangs forever.
- A greeting other than `220` is reported as an error (with its status code) instead of hanging, and `greetingTimeout` is now applied.
- Replies without text (e.g. a bare `250`) are accepted instead of hanging.
- The `name` option is now sent with EHLO/HELO; previously the server's host name was sent.
- After a failed transaction (e.g. all recipients refused) `RSET` is sent, so the next message on the same connection is no longer refused with `503 nested MAIL command`.
- Concurrent `send()` calls are queued instead of interleaving their SMTP commands on one connection (which made them hang).
- `pool`, `pool.max`/`maxConnections`, `pool.idle`, `pool.acquire` and `maxMessages` were ignored; they now work as documented.
- `result.messageId` is the `Message-ID` written into the message. Previously it was either the server's queue id or a second, unrelated generated id.
- AUTH LOGIN and CRAM-MD5 credentials were written to the debug log (base64); continuation lines are now masked.
- A rejected XOAUTH2 token was treated as a successful login and the next command (`MAIL FROM`) was consumed as the SASL response; it now fails with `EAUTH` and status `535`. AUTH replies are checked for the exact expected code (`235`/`334`).
- Capabilities learned before STARTTLS (e.g. a small `SIZE`) are discarded after the TLS upgrade, as RFC 3207 requires; data buffered before the handshake is dropped.
- Header injection: CR/LF in the subject, display names, address strings, custom header names and values, `references`, `inReplyTo`, `messageId`, attachment file names, content types, `cid` and attachment headers is rejected with a `MailerError` before anything is sent.
- Non-ASCII subjects, display names and custom header values are RFC 2047 encoded (they were sent as raw 8-bit bytes); long headers are folded so no line exceeds the SMTP limit; display names with special characters are quoted and escaped.
- Attachment file names with quotes or backslashes are escaped, and non-ASCII names use RFC 2231 `filename*` (with an encoded `name` parameter for older clients).
- Quoted-printable lines are at most 76 characters including the soft line break (were 77), and trailing spaces and tabs before a line break are encoded.
- `encoding: 'quoted-printable'` attachments given as a Buffer or file keep their exact bytes (they were decoded as UTF-8 and corrupted).
- No `servername` (SNI) is sent when `host` is an IP address (Node.js deprecation DEP0123).
- `MailerError#documentation` pointed to a page that does not exist; it now links to the README error code table.

### Added

- `requireTLS` option: fail instead of authenticating or sending in plain text when the server does not offer STARTTLS. The Gmail, Outlook and Yahoo factory methods enable it.
- `tls.ca` and `tls.servername` options to trust a private CA without disabling certificate verification.
- Attachments can be given as readable streams (`content`), as the `Attachment` type already allowed.
- `TLSOptions` type export.

### Changed

- `result.response` is the server's final reply (e.g. `250 2.0.0 Ok: queued as ABC123`) instead of the fixed text `Message sent successfully`.
- A refused `MAIL FROM` is reported as `ESENDER` and a message refused after DATA as `EMESSAGE` (both were `ESMTP`); `statusCode` and `response` are unchanged.
- `error` events from `Mailer` are only emitted when an `error` listener is registered; failures are always delivered through the rejected promise.
- Display names that do not need quoting are no longer quoted (`Plain <a@example.com>`); address strings like `Name <a@example.com>` are re-formatted.
- Email addresses containing `<>()[]\,;:"` are rejected.
- `quotedPrintableEncode()` accepts a `Buffer` (binary mode, line breaks are encoded).
- Messages are built and validated before connecting, and the exact size is checked against the server's `SIZE`.
- An idle connection no longer keeps the Node.js process alive.
- Development: Jest runs without `--forceExit`; tests use a local fake SMTP server (plain, STARTTLS and implicit TLS) instead of mocked sockets; `npm run check` and `npm run test:package`; CI tests Node.js 18–24 and no longer publishes on every push to `main` (publishing is a manual workflow using npm trusted publishing).

## [1.1.0] - 2025-12-15

### Added
- Comprehensive bug fix report documentation
- Enhanced TypeScript strict mode compatibility

### Fixed
- **CRITICAL**: Fixed TypeScript compilation error in `src/types/index.ts` - Invalid forward class declaration syntax
- Fixed 21+ non-null assertion operators (`!`) throughout the codebase that could cause runtime errors
- Fixed unsafe `any` type usage in event handlers and error callbacks
- Fixed ESLint `prefer-const` violations
- Fixed Prettier formatting violations in multiple files
- Fixed console statement without proper ESLint suppression

### Improved
- Enhanced type safety with proper nullish coalescing (`??`) operators
- Better error handling with explicit type annotations
- Improved code readability and maintainability
- Enhanced compatibility with strict TypeScript configurations

### Security
- No security-related changes in this release

### Testing
- All 277 existing tests continue to pass
- No test coverage changes required

## [1.0.0] - 2025-07-27

### Added
- Initial release of @oxog/mailer
- Zero-dependency SMTP client implementation
- Full TypeScript support with strict typing
- Support for SMTP authentication methods: PLAIN, LOGIN, CRAM-MD5, XOAUTH2
- STARTTLS support for secure connections
- Plugin system with event-driven architecture
- Connection pooling for high-throughput applications
- Comprehensive MIME support with attachments
- Custom encoding implementations (Base64, Quoted-Printable, Header encoding)
- Factory methods for popular email providers (Gmail, Outlook, Yahoo)
- Rate limiting support
- Comprehensive error handling with custom MailerError class
- 100% test coverage with robust test suite
- Event emitter-based architecture

### Features
- **Zero Dependencies**: Everything implemented from scratch using Node.js built-in modules
- **TypeScript First**: Complete TypeScript support with strict mode
- **Modern API**: Clean, Promise-based async/await interface
- **SMTP Compliance**: Full RFC 5321 protocol implementation
- **Security**: Multiple authentication methods and TLS support
- **Extensible**: Plugin system for custom functionality
- **Performance**: Connection pooling and rate limiting

---

## Release Notes

### Version Numbering
We use [Semantic Versioning](https://semver.org/):
- **MAJOR** version for incompatible API changes
- **MINOR** version for new functionality in a backwards-compatible manner
- **PATCH** version for backwards-compatible bug fixes

### Supported Node.js Versions
- Current release (1.1.x): Node.js 14.0.0 and higher
- Future releases will follow Node.js LTS releases

### Breaking Changes
Major version upgrades may introduce breaking changes. Migration guides will be provided for such releases.

### Contribution
For detailed information about contributing to this project, please see our [Contributing Guidelines](https://github.com/ersinkoc/mailer/blob/main/CONTRIBUTING.md).
