# @oxog/mailer

[![npm version](https://img.shields.io/npm/v/@oxog/mailer.svg)](https://www.npmjs.com/package/@oxog/mailer)
[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MIT License](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Test Coverage](https://img.shields.io/badge/Coverage-98%25-brightgreen)](https://github.com/ersinkoc/Mailer)

A zero-dependency email sending library for Node.js with SMTP protocol implementation from scratch.

## Features

- **Zero Dependencies**: only Node.js built-in modules (`net`, `tls`, `crypto`, ...)
- **TypeScript First**: strict types, ESM and CommonJS builds with matching declarations
- **Promise API**: `async`/`await` everywhere
- **SMTP (RFC 5321)**: EHLO/HELO, multi-line replies, dot-stuffing, `SIZE`, transaction reset (`RSET`) after failures
- **TLS**: implicit TLS (`secure: true`) and STARTTLS, with certificate verification on by default; `requireTLS` to refuse plain-text sessions
- **Authentication**: PLAIN, LOGIN, CRAM-MD5 and XOAUTH2 (OAuth2 access tokens)
- **MIME**: text, HTML, `multipart/alternative`, attachments (Buffer, string, file path or readable stream), RFC 2047 encoded headers and RFC 2231 file names
- **Header safety**: CR/LF in subjects, addresses, custom headers or attachment fields is rejected before anything is sent
- **Connections**: one reused connection by default, optional pooling, rate limiting, timeouts that always settle
- **Plugin System**: `beforeSend` / `afterSend` events for plugins

See [CHANGELOG.md](./CHANGELOG.md) for release notes.

## Installation

```bash
npm install @oxog/mailer
```

## Quick Start

```typescript
import { Mailer } from '@oxog/mailer';

const mailer = new Mailer({
  host: 'smtp.gmail.com',
  port: 587,
  secure: false,
  auth: {
    user: 'your-email@gmail.com',
    pass: 'your-app-password',
  },
});

async function sendEmail() {
  try {
    const result = await mailer.send({
      from: 'sender@example.com',
      to: 'recipient@example.com',
      subject: 'Hello from @oxog/mailer!',
      text: 'This is a test email.',
      html: '<h1>Hello!</h1><p>This is a test email.</p>',
    });
    
    console.log('Email sent:', result.messageId);
  } catch (error) {
    console.error('Error sending email:', error);
  } finally {
    await mailer.close();
  }
}

sendEmail();
```

## Factory Methods for Popular Providers

```typescript
// Gmail
const gmailMailer = Mailer.createGmailClient('user@gmail.com', 'app-password');

// Outlook/Hotmail
const outlookMailer = Mailer.createOutlookClient('user@outlook.com', 'password');

// Yahoo
const yahooMailer = Mailer.createYahooClient('user@yahoo.com', 'password');

// OAuth2 support
const gmailOAuth = Mailer.createGmailOAuth2Client('user@gmail.com', 'access-token');
```

## Configuration Options

```typescript
interface MailerOptions {
  host: string;                    // SMTP server hostname
  port?: number;                   // SMTP server port (default: 587 for non-secure, 465 for secure).
                                   // A missing, 0 or NaN port uses that default; a port outside
                                   // 1-65535 throws INVALID_CONFIG; a non-integer port (e.g. 587.5)
                                   // is accepted but every send rejects with Node's RangeError
                                   // ERR_SOCKET_BAD_PORT
  secure?: boolean;                // Implicit TLS from the first byte, usually port 465 (default: false)
  requireTLS?: boolean;            // Fail if the server does not offer STARTTLS (default: false;
                                   // the provider factory methods set it to true)
  auth?: {
    type?: 'plain' | 'login' | 'cram-md5' | 'xoauth2';
    user: string;                  // Username
    pass?: string;                 // Password (not needed for OAuth2)
    accessToken?: string;          // OAuth2 access token
  };
  tls?: {
    rejectUnauthorized?: boolean;  // Verify server certificate (default: true)
    minVersion?: 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3'; // Minimum TLS version
    ciphers?: string;              // Allowed cipher suites
    ca?: string | Buffer | Array<string | Buffer>; // Extra trusted CA certificates
    servername?: string;           // Name to verify (default: host, unless host is an IP)
  };
  connectionTimeout?: number;      // Connection timeout in ms (default: 10000)
  greetingTimeout?: number;        // Greeting timeout in ms (default: 5000)
  socketTimeout?: number;          // Socket timeout in ms (default: 60000)
  dnsTimeout?: number;             // Not used separately: DNS time counts towards connectionTimeout
  pool?: boolean | PoolOptions;    // Allow several parallel connections (see below)
  maxConnections?: number;         // Connections when pooling (default: 5)
  maxMessages?: number;            // Messages per connection before it is replaced (default: 100)
  rateLimit?: number;              // Rate limit (messages per second, 0 = no limit)
  logger?: boolean | Logger;       // Enable logging
  debug?: boolean;                 // Enable debug output
  name?: string;                   // Client hostname sent with EHLO (default: 'localhost')
}

interface PoolOptions {
  max?: number;     // Maximum connections (default: maxConnections)
  idle?: number;    // Close a connection after it was idle this many ms
  acquire?: number; // Fail a send that waited this many ms for a free connection
  min?: number;     // Accepted but not used: connections open on demand
}
```

### Connections

Without `pool`, all messages from one `Mailer` share a single connection and are
sent one after another (calls to `send()` may overlap safely). With `pool`,
up to `pool.max` connections are opened on demand. Each connection is replaced
after `maxMessages` messages. An idle connection does not keep the Node.js
process alive; call `mailer.close()` to send `QUIT` and close it.

### TLS

With `secure: false` (port 587/25) the client upgrades with STARTTLS whenever
the server offers it. If the server does not offer it the session continues in
plain text unless `requireTLS: true` is set, which is recommended whenever you
authenticate. When credentials are sent over such a plain-text session, the
first time in a process Node.js prints a `SecurityWarning` (code
`MAILER_PLAINTEXT_AUTH`); set `requireTLS: true` (or `secure: true`) to refuse
plain-text sessions instead. Certificates are always verified unless you set
`tls.rejectUnauthorized: false`; to trust a private CA, pass it as `tls.ca`.

## Message Format

```typescript
interface Message {
  from: string | Address;                    // Sender address
  to?: string | Address | Array<string | Address>; // Recipients (at least one of to, cc, bcc)
  cc?: string | Address | Array<string | Address>; // CC recipients
  bcc?: string | Address | Array<string | Address>; // BCC recipients
  subject: string;                           // Email subject
  text?: string;                             // Plain text body
  html?: string;                             // HTML body
  attachments?: Attachment[];                // File attachments
  headers?: Record<string, string>;          // Custom headers
  priority?: 'high' | 'normal' | 'low';     // Message priority
  references?: string;                       // Message references
  inReplyTo?: string;                        // Reply-to message ID
  messageId?: string;                        // Custom Message-ID (without or with <>)
  date?: Date;                               // Send date (default: now; an invalid Date is rejected with ECONFIG)
}

interface Address {
  name?: string;    // Display name (quoted or RFC 2047 encoded as needed)
  address: string;  // Email address
}

interface Attachment {
  filename?: string;              // Defaults to the base name of `path`
  content?: string | Buffer | NodeJS.ReadableStream;
  path?: string;                  // Read from disk when sending
  contentType?: string;           // Default: application/octet-stream
  contentDisposition?: 'attachment' | 'inline';
  cid?: string;                   // Content-ID for inline images
  encoding?: 'base64' | '7bit' | 'quoted-printable'; // Default: base64
  headers?: Record<string, string>;
}
```

`send()` resolves with `{ messageId, accepted, rejected, response, envelope }`:
`messageId` is the `Message-ID` written into the message (without `<>`) and
`response` is the server's final reply, e.g. `250 2.0.0 Ok: queued as ABC123`.
Recipients refused with `RCPT TO` are listed in `rejected`; if every recipient
is refused the promise rejects.

Values that would end up in a header line (subject, display names, custom
header names and values, `references`, `inReplyTo`, `messageId`, attachment
file names, content types, `cid` and attachment headers) must not contain CR or
LF: such messages are rejected with a `MailerError` before anything is sent.

## Error Handling

```typescript
import { MailerError, ErrorCodes } from '@oxog/mailer';

try {
  await mailer.send(message);
} catch (error) {
  if (error instanceof MailerError) {
    console.error('Mailer error:', error.code, error.message);
    console.error('Solution:', error.solution);
    console.error('Documentation:', error.documentation);
  } else {
    console.error('Unexpected error:', error);
  }
}
```

## Error Codes

| Code | `ErrorCodes` key | Meaning |
|------|------------------|---------|
| `ECONNECTION` | `CONNECTION_FAILED` | Could not connect, connection lost, or the server refused the session |
| `ECONNTIMEOUT` | `CONNECTION_TIMEOUT` | Connection, greeting or socket timeout |
| `ETLS` | `TLS_FAILED` | STARTTLS failed (e.g. untrusted certificate) or `requireTLS` could not be met |
| `EAUTH` | `AUTH_FAILED` | Authentication failed or no supported mechanism |
| `ESENDER` | `INVALID_SENDER` | Sender missing, not a valid address, or refused by the server (`MAIL FROM`) |
| `ERECIPIENT` | `INVALID_RECIPIENT` | Invalid recipient address, or every recipient was refused |
| `EMESSAGE` | `MESSAGE_REJECTED` | Message refused after `DATA`, or larger than the server's `SIZE` |
| `ECONFIG` | `INVALID_CONFIG` | Invalid options or message fields (including CR/LF in headers) |
| `EENCODING` | `ENCODING_ERROR` | Content cannot be sent with the requested encoding |
| `EPOOLEXHAUSTED` | `POOL_EXHAUSTED` | No pooled connection became free within `pool.acquire` |
| `EPLUGIN` | `PLUGIN_ERROR` | A plugin failed to install or uninstall |
| `ESMTP` | `SMTP_ERROR` | Any other negative SMTP reply |

`statusCode` and `response` carry the SMTP reply when there is one.

`Mailer` is an `EventEmitter`. Errors are reported through the rejected
promise; they are also emitted as `error` events only when you have added an
`error` listener, so an unhandled event can never crash your process. An error
thrown by your `error` listener is logged with `console.error` and never
replaces the original error or stops `close()`. The same holds for a custom
`logger`: if one of its methods throws (or returns a rejected promise), that error
is logged with `console.error` and the send carries on.

## Plugin System

```typescript
import { Plugin } from '@oxog/mailer';

const customPlugin: Plugin = {
  name: 'custom-plugin',
  version: '1.0.0',
  install(mailer) {
    mailer.on('beforeSend', (message) => {
      console.log('About to send:', message.subject);
    });
    
    mailer.on('afterSend', (result) => {
      console.log('Sent successfully:', result.messageId);
    });
  },
};

mailer.use(customPlugin);
```

`beforeSend` receives the message after validation and `afterSend` the send
result. Errors thrown by these handlers (or a promise they return that rejects)
do not stop the send; they are emitted as `error` events (`EPLUGIN`), or logged
with `console.error` (prefixed `[@oxog/mailer]`) when no `error` listener is
registered. The same applies to a rejected promise from an async `install()` /
`uninstall()` and to `uninstall()` errors during `close()`. `unuse()` throws
`EPLUGIN` when `uninstall()` throws, but still removes the plugin. The
library has no template engine: escape any untrusted data you put into `html`
yourself.

## Development

```bash
# Install dependencies
npm install

# Run tests (a local fake SMTP server is used; no network access needed)
npm test

# Lint, type-check and test with coverage
npm run check

# Run tests with coverage
npm run test:coverage

# Build the package
npm run build

# Pack, install and smoke-test the package as consumers get it
npm run test:package

# Lint code
npm run lint

# Format code
npm run format
```

## Requirements

- Node.js 18 or higher (CI tests Node.js 18 through 26)
- TypeScript 5.0+ (for development)

## License

MIT

## Contributing

Contributions are welcome! Please read the contributing guidelines and submit pull requests for any improvements.

## Support

- GitHub Issues: [Report bugs or request features](https://github.com/ersinkoc/Mailer/issues)
- Examples: [More examples](./examples/)

## Why Zero Dependencies?

- **Security**: No supply chain vulnerabilities from third-party packages
- **Performance**: Smaller bundle size and faster installation
- **Reliability**: No breaking changes from dependency updates
- **Control**: Full control over implementation and features
- **Transparency**: Easy to audit and understand the codebase