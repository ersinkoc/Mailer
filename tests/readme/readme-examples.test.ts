/**
 * README examples, verbatim. Every ```typescript block of README.md is
 * reproduced below between `README` markers (imports omitted: they are hoisted
 * to the top of this file and point at the package source) and run against the
 * local fake SMTP server: `net.createConnection` is redirected to it, so the
 * README's host names never reach the network. The interface listings are
 * compared with the exported types. The drift guard at the bottom fails when
 * the README changes without this file.
 */
/* eslint-disable @typescript-eslint/no-floating-promises -- README code is kept verbatim (`sendEmail();`) */
import { readFileSync } from 'fs';
import type * as net from 'net';
import { resolve } from 'path';
import { Mailer, MailerError, ErrorCodes } from '../../src';
import type {
  Address as ExportedAddress,
  Attachment as ExportedAttachment,
  Logger,
  MailerOptions as ExportedMailerOptions,
  Message as ExportedMessage,
  Plugin,
  PoolOptions as ExportedPoolOptions,
} from '../../src';
import { FakeSmtpServer } from '../helpers/fake-smtp-server';

const routing = vi.hoisted(() => ({
  port: 0,
  connections: [] as Array<{ host: string | undefined; port: number | undefined }>,
}));

vi.mock('net', async (importOriginal) => {
  const real = await importOriginal<typeof net>();
  return {
    ...real,
    createConnection: (options: net.TcpNetConnectOpts) => {
      routing.connections.push({ host: options.host, port: options.port });
      return real.createConnection({ ...options, host: '127.0.0.1', port: routing.port });
    },
  };
});

let server: FakeSmtpServer;

async function startServer(...args: Parameters<typeof FakeSmtpServer.start>): Promise<void> {
  server = await FakeSmtpServer.start(...args);
  routing.port = server.port;
  routing.connections.length = 0;
}

beforeEach(() => {
  // Plain-text AUTH against the fake server prints a SecurityWarning once per process
  vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.stop();
});

const message = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Hello',
  text: 'Hello world',
};

describe('README examples', () => {
  it('Quick Start', async () => {
    await startServer({
      extensions: ['AUTH PLAIN LOGIN'],
      users: { 'your-email@gmail.com': 'your-app-password' },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // README:begin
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
    // README:end
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    await vi.waitFor(() => expect(server.sessions[0]?.commands.at(-1)).toBe('QUIT'));
    expect(error).not.toHaveBeenCalled();
    expect(routing.connections).toEqual([{ host: 'smtp.gmail.com', port: 587 }]);
    expect(server.sessions[0]?.authenticatedAs).toBe('your-email@gmail.com');
    const [received] = server.messages;
    expect(received?.from).toBe('sender@example.com');
    expect(received?.to).toEqual(['recipient@example.com']);
    expect(received?.data).toContain('Subject: Hello from @oxog/mailer!');
    expect(received?.data).toContain('multipart/alternative');
    const messageId = /^Message-ID: <([^>]+)>/im.exec(received?.data ?? '')?.[1];
    expect(log.mock.calls).toEqual([['Email sent:', messageId]]);
  });

  it('Factory Methods for Popular Providers', async () => {
    // No STARTTLS here: the factory clients set requireTLS, so they refuse to continue
    await startServer({ extensions: ['AUTH PLAIN XOAUTH2'] });
    // README:begin
    // Gmail
    const gmailMailer = Mailer.createGmailClient('user@gmail.com', 'app-password');

    // Outlook/Hotmail
    const outlookMailer = Mailer.createOutlookClient('user@outlook.com', 'password');

    // Yahoo
    const yahooMailer = Mailer.createYahooClient('user@yahoo.com', 'password');

    // OAuth2 support
    const gmailOAuth = Mailer.createGmailOAuth2Client('user@gmail.com', 'access-token');
    // README:end
    for (const mailer of [gmailMailer, outlookMailer, yahooMailer, gmailOAuth]) {
      await expect(mailer.send(message)).rejects.toMatchObject({ code: ErrorCodes.TLS_FAILED });
      await mailer.close();
    }
    expect(routing.connections).toEqual([
      { host: 'smtp.gmail.com', port: 587 },
      { host: 'smtp.live.com', port: 587 },
      { host: 'smtp.mail.yahoo.com', port: 587 },
      { host: 'smtp.gmail.com', port: 587 },
    ]);
    expect(server.sessions.every((s) => s.authenticatedAs === null)).toBe(true);
    expect(server.messages).toEqual([]);
  });

  it('Configuration Options (matches the exported types)', () => {
    // README:begin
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
    // README:end
    expectTypeOf<MailerOptions>().toEqualTypeOf<ExportedMailerOptions>();
    expectTypeOf<PoolOptions>().toEqualTypeOf<ExportedPoolOptions>();
  });

  it('Message Format (matches the exported types)', () => {
    // README:begin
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
    // README:end
    // `encoding` is accepted but unused, and is left out of the README
    expectTypeOf<Message>().toEqualTypeOf<Omit<ExportedMessage, 'encoding'>>();
    expectTypeOf<Address>().toEqualTypeOf<ExportedAddress>();
    expectTypeOf<Attachment>().toEqualTypeOf<ExportedAttachment>();
  });

  it('Error Handling', async () => {
    await startServer({
      onCommand: (line) => (line.startsWith('RCPT TO') ? '550 5.1.1 No such user' : undefined),
    });
    const mailer = new Mailer({ host: 'smtp.example.com', port: 587 });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // README:begin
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
    // README:end
    await mailer.close();
    expect(error.mock.calls).toEqual([
      ['Mailer error:', 'ERECIPIENT', expect.stringContaining('recipient')],
      ['Solution:', expect.any(String)],
      ['Documentation:', 'https://github.com/ersinkoc/Mailer#error-codes'],
    ]);
  });

  it('Plugin System', async () => {
    await startServer();
    const mailer = new Mailer({ host: 'smtp.example.com', port: 587 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // README:begin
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
    // README:end
    const result = await mailer.send(message);
    await mailer.close();
    expect(log.mock.calls).toEqual([
      ['About to send:', 'Hello'],
      ['Sent successfully:', result.messageId],
    ]);
  });
});

describe('README drift guard', () => {
  it('every README example is reproduced verbatim in this file', () => {
    const readme = readFileSync(resolve(process.cwd(), 'README.md'), 'utf8');
    const source = readFileSync(
      resolve(process.cwd(), 'tests/readme/readme-examples.test.ts'),
      'utf8',
    );
    const normalize = (text: string) =>
      text
        .split('\n')
        .filter((line) => !line.startsWith('import '))
        .join('\n')
        .replace(/\s+/g, ' ')
        .trim();
    const reproduced = [...source.matchAll(/\/\/ README:begin\n([\s\S]*?)\/\/ README:end/g)].map(
      (m) => normalize(m[1]!),
    );
    const blocks = [
      ...readme.matchAll(/```(?:typescript|ts|tsx|js|javascript)\n([\s\S]*?)```/g),
    ].map((m) => normalize(m[1]!));
    for (const code of blocks) {
      expect(reproduced, code.slice(0, 60)).toContain(code);
    }
    expect(blocks).toHaveLength(6);
    expect(reproduced).toHaveLength(6);
  });
});
