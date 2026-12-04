/**
 * End-to-end protocol tests: the real client talks to a local fake SMTP server
 * over 127.0.0.1 sockets (plain, STARTTLS and implicit TLS).
 */
import { Mailer } from '../../src/Mailer';
import { MailerError, ErrorCodes } from '../../src/errors/MailerError';
import { type MailerOptions, type Message } from '../../src/types';
import {
  FakeSmtpServer,
  type FakeSmtpServerOptions,
  type Session,
  TLS_CERT,
  decodeWords,
  header,
  within,
} from '../helpers/fake-smtp-server';

const servers: FakeSmtpServer[] = [];
const mailers: Mailer[] = [];

async function startServer(options: FakeSmtpServerOptions = {}): Promise<FakeSmtpServer> {
  const server = await FakeSmtpServer.start(options);
  servers.push(server);
  return server;
}

function createMailer(server: FakeSmtpServer, options: Partial<MailerOptions> = {}): Mailer {
  const mailer = new Mailer({
    host: '127.0.0.1',
    port: server.port,
    connectionTimeout: 2000,
    greetingTimeout: 2000,
    socketTimeout: 5000,
    ...options,
  });
  mailers.push(mailer);
  return mailer;
}

const message: Message = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Hello',
  text: 'Hello world',
};

afterEach(async () => {
  await Promise.all(mailers.splice(0).map((mailer) => mailer.close().catch(() => undefined)));
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function rejection(promise: Promise<unknown>): Promise<MailerError> {
  try {
    await within(promise, 4000);
  } catch (error) {
    expect(error).toBeInstanceOf(MailerError);
    return error as MailerError;
  }
  throw new Error('expected the promise to reject');
}

describe('SMTP delivery', () => {
  it('delivers a message and reports the Message-ID it wrote', async () => {
    const server = await startServer({ extensions: ['PIPELINING', '8BITMIME'] });
    const mailer = createMailer(server);

    const result = await within(mailer.send(message), 4000);

    expect(server.messages).toHaveLength(1);
    const received = server.messages[0];
    expect(received?.from).toBe('sender@example.com');
    expect(received?.to).toEqual(['recipient@example.com']);
    expect(header(received?.data ?? '', 'Message-ID')).toBe(`<${result.messageId}>`);
    expect(result.response).toBe('250 2.0.0 Ok: queued as ABC123');
    expect(result.accepted).toEqual(['recipient@example.com']);
  });

  it('keeps a caller-supplied Message-ID', async () => {
    const server = await startServer();
    const mailer = createMailer(server);

    const result = await mailer.send({ ...message, messageId: 'custom-id@example.com' });

    expect(result.messageId).toBe('custom-id@example.com');
    expect(header(server.messages[0]?.data ?? '', 'Message-ID')).toBe('<custom-id@example.com>');
  });

  it('identifies itself with options.name in EHLO, not with the server host', async () => {
    const server = await startServer();
    await createMailer(server, { name: 'client.example.org' }).send(message);
    await createMailer(server).send(message);

    expect(server.sessions[0]?.ehloNames).toEqual(['client.example.org']);
    expect(server.sessions[1]?.ehloNames).toEqual(['localhost']);
  });

  it('dot-stuffs body lines that start with a period', async () => {
    const server = await startServer();
    const text = '.\r\n..two\r\n.leading dot\r\nlast line';

    await createMailer(server).send({ ...message, text });

    const received = server.messages[0];
    expect(received?.rawLines).toContain('..leading dot');
    expect(received?.rawLines).toContain('...two');
    expect(received?.data.split('\r\n\r\n').slice(1).join('\r\n\r\n')).toBe(text);
  });

  it('accepts multi-line replies and replies without text', async () => {
    const server = await startServer({
      extensions: ['SIZE 1000000', 'HELP'],
      onCommand: (line) => (line === 'NOOP' ? '250' : undefined),
    });
    const mailer = createMailer(server);

    await expect(within(mailer.verify(), 4000)).resolves.toBe(true);
  });

  it('serialises concurrent sends on one connection', async () => {
    const server = await startServer();
    const mailer = createMailer(server);

    const results = await within(
      Promise.all([
        mailer.send({ ...message, subject: 'one' }),
        mailer.send({ ...message, subject: 'two' }),
        mailer.send({ ...message, subject: 'three' }),
      ]),
      4000,
    );

    expect(results).toHaveLength(3);
    expect(server.messages.map((m) => header(m.data, 'Subject')).sort()).toEqual([
      'one',
      'three',
      'two',
    ]);
    expect(server.sessions).toHaveLength(1);
  });

  it('uses several connections when pooling is enabled', async () => {
    const server = await startServer({
      onMessage: () => undefined,
    });
    const mailer = createMailer(server, { pool: { max: 2 } });

    await within(
      Promise.all([1, 2, 3, 4].map((n) => mailer.send({ ...message, subject: `m${n}` }))),
      4000,
    );

    expect(server.messages).toHaveLength(4);
    expect(new Set(server.messages.map((m) => m.sessionId)).size).toBe(2);
  });

  it('opens a new connection after maxMessages messages', async () => {
    const server = await startServer();
    const mailer = createMailer(server, { maxMessages: 2 });

    for (let i = 0; i < 3; i++) await within(mailer.send(message), 4000);

    expect(server.messages.map((m) => m.sessionId)).toEqual([1, 1, 2]);
    expect(server.sessions[0]?.commands).toContain('QUIT');
  });

  it('sends QUIT and closes the socket on close()', async () => {
    const server = await startServer();
    const mailer = createMailer(server);
    await mailer.send(message);

    await within(mailer.close(), 4000);

    expect(server.sessions[0]?.commands.slice(-1)[0]).toBe('QUIT');
    await within(
      new Promise<void>((resolve) => {
        const poll = (): void => {
          if (server.openConnections === 0) resolve();
          else setTimeout(poll, 10);
        };
        poll();
      }),
      2000,
    );
  });

  it('close() fails a send still waiting for a connection instead of opening a new one', async () => {
    let held: Session | undefined;
    let mailReceived!: () => void;
    const received = new Promise<void>((resolve) => (mailReceived = resolve));
    const server = await startServer({
      onCommand: (line, session) => {
        if (line.startsWith('MAIL') && !held) {
          held = session;
          mailReceived();
          return []; // hold the reply until close() has been called
        }
        return undefined;
      },
    });
    const mailer = createMailer(server, { maxConnections: 1 });
    const first = mailer.send(message).catch((error: unknown) => error);
    const queued = mailer.send(message).catch((error: unknown) => error);
    await within(received, 4000);

    const closing = mailer.close();
    held?.write('250 2.1.0 Ok\r\n');
    await within(closing, 4000);
    await within(first, 4000);

    const error = await within(queued, 4000);
    expect(error).toBeInstanceOf(MailerError);
    expect((error as MailerError).code).toBe(ErrorCodes.CONNECTION_FAILED);
    expect(server.sessions).toHaveLength(1);
  });
});

describe('SMTP error handling', () => {
  it('propagates a 5xx reply to MAIL FROM', async () => {
    const server = await startServer({
      onCommand: (line) =>
        line.startsWith('MAIL') ? '550 5.7.1 Sender address rejected' : undefined,
    });

    const error = await rejection(createMailer(server).send(message));

    expect(error.statusCode).toBe(550);
    expect(error.response).toContain('Sender address rejected');
  });

  it('propagates a 4xx reply to the end of DATA', async () => {
    const server = await startServer({ onMessage: () => '451 4.3.0 Try again later' });

    const error = await rejection(createMailer(server).send(message));

    expect(error.statusCode).toBe(451);
    expect(error.code).toBe(ErrorCodes.MESSAGE_REJECTED);
  });

  it('reports partially rejected recipients', async () => {
    const server = await startServer({
      onCommand: (line) =>
        line === 'RCPT TO:<bad@example.com>' ? '550 5.1.1 User unknown' : undefined,
    });

    const result = await createMailer(server).send({
      ...message,
      to: ['recipient@example.com', 'bad@example.com'],
    });

    expect(result.accepted).toEqual(['recipient@example.com']);
    expect(result.rejected).toEqual(['bad@example.com']);
    expect(server.messages[0]?.to).toEqual(['recipient@example.com']);
  });

  it('resets the transaction after a failure so the next message is delivered', async () => {
    const server = await startServer({
      onCommand: (line) =>
        line === 'RCPT TO:<bad@example.com>' ? '550 5.1.1 User unknown' : undefined,
    });
    const mailer = createMailer(server);

    const error = await rejection(mailer.send({ ...message, to: 'bad@example.com' }));
    expect(error.code).toBe(ErrorCodes.INVALID_RECIPIENT);

    await expect(within(mailer.send(message), 4000)).resolves.toMatchObject({
      accepted: ['recipient@example.com'],
    });
    expect(server.sessions[0]?.commands).toContain('RSET');
  });

  it('rejects instead of crashing when the server is unreachable', async () => {
    const server = await startServer();
    const port = server.port;
    await server.stop();
    servers.splice(servers.indexOf(server), 1);

    const mailer = new Mailer({ host: '127.0.0.1', port, connectionTimeout: 2000 });
    mailers.push(mailer);

    const error = await rejection(mailer.send(message));
    expect(error.code).toBe(ErrorCodes.CONNECTION_FAILED);
  });

  it('rejects pending commands when the server drops the connection', async () => {
    const server = await startServer({
      onCommand: (line, session) => {
        if (line.startsWith('RCPT')) {
          session.socket.destroy();
          return [];
        }
        return undefined;
      },
    });

    const error = await rejection(createMailer(server).send(message));
    expect(error.code).toBe(ErrorCodes.CONNECTION_FAILED);
  });

  it('rejects a non-220 greeting', async () => {
    const server = await startServer({ greeting: '554 5.3.2 No SMTP service here' });

    const error = await rejection(createMailer(server).send(message));

    expect(error.statusCode).toBe(554);
    expect(error.response).toContain('No SMTP service');
  });

  it('honours greetingTimeout when the server never greets', async () => {
    const server = await startServer({ greeting: null });
    const mailer = createMailer(server, { greetingTimeout: 200 });

    const error = await rejection(mailer.send(message));
    expect(error.code).toBe(ErrorCodes.CONNECTION_TIMEOUT);
  });

  it('survives an idle socket timeout without an error listener and reconnects', async () => {
    const server = await startServer();
    const mailer = createMailer(server, { socketTimeout: 150 });

    await mailer.send(message);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await within(mailer.send(message), 4000);

    expect(server.messages).toHaveLength(2);
    expect(server.sessions).toHaveLength(2);
  });

  it('times out a command the server never answers', async () => {
    const server = await startServer({
      onCommand: (line) => (line.startsWith('MAIL') ? [] : undefined),
    });
    const mailer = createMailer(server, { socketTimeout: 200 });

    const error = await rejection(mailer.send(message));
    expect(error.code).toBe(ErrorCodes.CONNECTION_TIMEOUT);
  });
});

describe('TLS', () => {
  it('verifies the certificate of an implicit TLS server by default', async () => {
    const server = await startServer({ implicitTls: true });

    const error = await rejection(createMailer(server, { secure: true }).send(message));

    expect(error.code).toBe(ErrorCodes.CONNECTION_FAILED);
    expect(error.message).toMatch(/certificate/i);
    expect(server.messages).toHaveLength(0);
  });

  it('delivers over implicit TLS when the certificate is trusted through tls.ca', async () => {
    const server = await startServer({ implicitTls: true });
    const mailer = createMailer(server, {
      // 127.0.0.1 (where the fake server listens): Node 18 resolves localhost to ::1 first
      host: '127.0.0.1',
      secure: true,
      tls: { ca: TLS_CERT, servername: 'localhost' },
    });

    await within(mailer.send(message), 4000);

    expect(server.sessions[0]?.secure).toBe(true);
    expect(server.messages).toHaveLength(1);
  });

  it('verifies the certificate presented after STARTTLS by default', async () => {
    const server = await startServer({ extensions: ['STARTTLS', 'AUTH PLAIN'], users: { u: 'p' } });

    const error = await rejection(
      createMailer(server, { auth: { user: 'u', pass: 'p' } }).send(message),
    );

    expect(error.code).toBe(ErrorCodes.TLS_FAILED);
    expect(server.sessions[0]?.commands).toEqual(['EHLO localhost', 'STARTTLS']);
  });

  it('upgrades with STARTTLS and forgets capabilities learned before TLS', async () => {
    const server = await startServer({
      extensions: ['SIZE 10', 'STARTTLS', 'AUTH CRAM-MD5'],
      secureExtensions: ['AUTH PLAIN'],
      users: { user: 'secret' },
    });
    const mailer = createMailer(server, {
      // 127.0.0.1 (where the fake server listens): Node 18 resolves localhost to ::1 first
      host: '127.0.0.1',
      tls: { ca: TLS_CERT, servername: 'localhost' },
      auth: { user: 'user', pass: 'secret' },
    });

    await within(mailer.send(message), 4000);

    const session = server.sessions[0];
    expect(session?.secure).toBe(true);
    expect(session?.authenticatedAs).toBe('user');
    expect(session?.commands.filter((c) => c.startsWith('AUTH'))[0]).toMatch(/^AUTH PLAIN /);
    expect(server.messages).toHaveLength(1);
  });

  it('keeps a STARTTLS connection alive while it is active beyond socketTimeout', async () => {
    const server = await startServer({ extensions: ['STARTTLS'] });
    const mailer = createMailer(server, {
      // 127.0.0.1 (where the fake server listens): Node 18 resolves localhost to ::1 first
      host: '127.0.0.1',
      tls: { ca: TLS_CERT, servername: 'localhost' },
      socketTimeout: 300,
    });

    for (let i = 0; i < 6; i++) {
      await within(mailer.send(message), 4000);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(server.messages).toHaveLength(6);
    expect(server.sessions).toHaveLength(1);
  });

  it('refuses to authenticate without TLS when requireTLS is set', async () => {
    const server = await startServer({ extensions: ['AUTH PLAIN LOGIN'], users: { u: 'p' } });
    const mailer = createMailer(server, { requireTLS: true, auth: { user: 'u', pass: 'p' } });

    const error = await rejection(mailer.send(message));

    expect(error.code).toBe(ErrorCodes.TLS_FAILED);
    expect(server.sessions[0]?.commands.some((c) => c.startsWith('AUTH'))).toBe(false);
  });
});

describe('authentication', () => {
  it('encodes AUTH PLAIN as base64("\\0user\\0pass") including non-ASCII', async () => {
    const server = await startServer({
      extensions: ['AUTH PLAIN'],
      users: { 'üser@example.com': 'pässwörd' },
    });

    await createMailer(server, {
      auth: { type: 'plain', user: 'üser@example.com', pass: 'pässwörd' },
    }).send(message);

    expect(server.sessions[0]?.authenticatedAs).toBe('üser@example.com');
  });

  it('authenticates with AUTH LOGIN without logging the credentials', async () => {
    const server = await startServer({ extensions: ['AUTH LOGIN'], users: { user: 'hunter2' } });
    const logged: string[] = [];
    const logger = {
      debug: (msg: string): number => logged.push(msg),
      info: (msg: string): number => logged.push(msg),
      warn: (msg: string): number => logged.push(msg),
      error: (msg: string): number => logged.push(msg),
    };

    await createMailer(server, {
      debug: true,
      logger,
      auth: { user: 'user', pass: 'hunter2' },
    }).send(message);

    expect(server.sessions[0]?.authenticatedAs).toBe('user');
    const secret = Buffer.from('hunter2').toString('base64');
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(secret);
    expect(logged.join('\n')).not.toContain('hunter2');
  });

  it('rejects a wrong AUTH LOGIN password with EAUTH', async () => {
    const server = await startServer({ extensions: ['AUTH LOGIN'], users: { user: 'right' } });

    const error = await rejection(
      createMailer(server, { auth: { user: 'user', pass: 'wrong' } }).send(message),
    );

    expect(error.code).toBe(ErrorCodes.AUTH_FAILED);
    expect(error.statusCode).toBe(535);
  });

  it('authenticates with CRAM-MD5', async () => {
    const server = await startServer({ extensions: ['AUTH CRAM-MD5'], users: { user: 'pw' } });

    await createMailer(server, { auth: { user: 'user', pass: 'pw' } }).send(message);

    expect(server.sessions[0]?.authenticatedAs).toBe('user');
  });

  it('treats a rejected XOAUTH2 token as an authentication failure', async () => {
    const server = await startServer({ extensions: ['AUTH XOAUTH2'], users: { user: 'good' } });

    const error = await rejection(
      createMailer(server, { auth: { type: 'xoauth2', user: 'user', accessToken: 'bad' } }).send(
        message,
      ),
    );

    expect(error.code).toBe(ErrorCodes.AUTH_FAILED);
    expect(error.statusCode).toBe(535);
    expect(server.sessions[0]?.commands.some((c) => c.startsWith('MAIL'))).toBe(false);
  });

  it('authenticates with a valid XOAUTH2 token', async () => {
    const server = await startServer({ extensions: ['AUTH XOAUTH2'], users: { user: 'good' } });

    await createMailer(server, {
      auth: { type: 'xoauth2', user: 'user', accessToken: 'good' },
    }).send(message);

    expect(server.sessions[0]?.authenticatedAs).toBe('user');
  });
});

describe('header safety and encoding', () => {
  async function deliver(extra: Partial<Message>): Promise<string> {
    const server = await startServer();
    await within(createMailer(server).send({ ...message, ...extra }), 4000);
    return server.messages[0]?.data ?? '';
  }

  async function refused(extra: Partial<Message>): Promise<void> {
    const server = await startServer();
    await rejection(createMailer(server).send({ ...message, ...extra }));
    expect(server.messages).toHaveLength(0);
    expect(server.sessions.flatMap((s) => s.commands).some((c) => c.startsWith('MAIL'))).toBe(
      false,
    );
  }

  it.each<[string, Partial<Message>]>([
    ['subject', { subject: 'Hi\r\nBcc: victim@example.com' }],
    ['subject with bare LF', { subject: 'Hi\nX-Injected: 1' }],
    ['address name', { to: { name: 'Eve\r\nBcc: victim@example.com', address: 'a@example.com' } }],
    ['from string', { from: 'Eve <eve@example.com>\r\nBcc: victim@example.com' }],
    ['to string', { to: 'Rcpt <a@example.com>\r\nBcc: victim@example.com' }],
    ['custom header value', { headers: { 'X-Tag': 'a\r\nBcc: victim@example.com' } }],
    ['custom header name', { headers: { 'X-Tag\r\nBcc': 'x' } }],
    ['references', { references: '<a@b>\r\nBcc: victim@example.com' }],
    ['inReplyTo', { inReplyTo: '<a@b>\r\nBcc: victim@example.com' }],
    ['messageId', { messageId: 'id@example.com>\r\nBcc: <victim@example.com' }],
    [
      'attachment filename',
      { attachments: [{ filename: 'a.txt"\r\nBcc: victim@example.com', content: 'x' }] },
    ],
    [
      'attachment content type',
      { attachments: [{ filename: 'a.txt', contentType: 'text/plain\r\nX: 1', content: 'x' }] },
    ],
    [
      'attachment header',
      { attachments: [{ filename: 'a.txt', content: 'x', headers: { 'X-A': 'b\r\nX: 1' } }] },
    ],
    ['attachment cid', { attachments: [{ filename: 'a.png', content: 'x', cid: 'a>\r\nX: 1' }] }],
  ])('refuses CR/LF injection through the %s', async (_name, extra) => {
    await refused(extra);
  });

  it('encodes a non-ASCII subject as RFC 2047 encoded-words', async () => {
    const subject = 'Grüße aus Köln — 日本語のテキスト '.repeat(4).trim();
    const data = await deliver({ subject });

    const head = data.split('\r\n\r\n')[0] ?? '';
    expect(head).toMatch(/^[\t\r\n -~]*$/);
    expect(decodeWords(header(data, 'Subject') ?? '')).toBe(subject);
    for (const word of head.match(/=\?[^?]+\?[BQ]\?[^?]*\?=/g) ?? []) {
      expect(word.length).toBeLessThanOrEqual(75);
    }
    for (const line of head.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
  });

  it('quotes and encodes display names', async () => {
    const data = await deliver({
      from: { name: 'Zoë "Z" O\\Neil', address: 'zoe@example.com' },
      to: [
        { name: 'Smith, John', address: 'john@example.com' },
        { name: 'Plain', address: 'plain@example.com' },
      ],
    });

    expect(decodeWords(header(data, 'From') ?? '')).toBe('Zoë "Z" O\\Neil <zoe@example.com>');
    expect(header(data, 'To')).toBe('"Smith, John" <john@example.com>, Plain <plain@example.com>');
  });

  it('folds a very long ASCII subject so no header line exceeds 998 octets', async () => {
    const subject = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
    const data = await deliver({ subject });

    for (const line of data.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
    expect(header(data, 'Subject')).toBe(subject);
  });

  it('keeps body lines within the SMTP line length limit', async () => {
    const data = await deliver({ text: 'x'.repeat(5000), html: `<p>${'y'.repeat(5000)}</p>` });

    for (const line of data.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
  });

  it('builds attachments with safe filenames and 76-character base64 lines', async () => {
    const content = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 256));
    const data = await deliver({
      attachments: [
        { filename: 'rap"port\\2024.bin', content },
        { filename: 'résumé 日本.pdf', content: 'pdf' },
      ],
    });

    expect(data).toContain('filename="rap\\"port\\\\2024.bin"');
    expect(data).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%E6%97%A5%E6%9C%AC.pdf");
    expect(data).toMatch(/^[\t\r\n -~]*$/);

    const boundary = /boundary="([^"]+)"/.exec(data)?.[1] ?? '';
    const part = data.split(`--${boundary}`)[2] ?? '';
    const body = part.split('\r\n\r\n')[1] ?? '';
    const lines = body.trim().split('\r\n');
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(76);
    expect(Buffer.from(lines.join(''), 'base64').equals(content)).toBe(true);
    expect(data.trimEnd().endsWith(`--${boundary}--`)).toBe(true);
  });

  it('preserves binary attachment bytes with quoted-printable encoding', async () => {
    const content = Buffer.from([0x00, 0xff, 0x80, 0x3d, 0x0a, 0x41]);
    const data = await deliver({
      attachments: [{ filename: 'b.bin', content, encoding: 'quoted-printable' }],
    });

    expect(data).toContain('=00=FF=80=3D=0AA');
  });

  it('sends internationalized domains in their ASCII (punycode) form', async () => {
    const server = await startServer();
    await within(
      createMailer(server).send({
        ...message,
        from: { name: 'Ä', address: 'a@bücher.example' },
        to: 'user@münchen.de',
      }),
      4000,
    );
    const received = server.messages[0];
    expect(received?.from).toBe('a@xn--bcher-kva.example');
    expect(received?.to).toEqual(['user@xn--mnchen-3ya.de']);
    expect(header(received?.data ?? '', 'To')).toBe('user@xn--mnchen-3ya.de');
    // eslint-disable-next-line no-control-regex
    expect(/[^\x00-\x7f]/.test(received?.data ?? '')).toBe(false);
  });

  it('validates the address that is used, not a <...> inside the display name', async () => {
    await refused({ to: '"Help <help@example.com>" <not-an-email>' });
  });
});

describe('client options and message features', () => {
  it('waits for a free pooled connection and times out after pool.acquire', async () => {
    const server = await startServer({
      onMessage: () => undefined,
      onCommand: (line) => (line.startsWith('RCPT TO:<slow') ? [] : undefined),
    });
    const mailer = createMailer(server, { pool: { max: 1, acquire: 100 }, socketTimeout: 400 });

    const slow = mailer.send({ ...message, to: 'slow@example.com' });
    const waiting = await rejection(mailer.send(message));
    expect(waiting.code).toBe(ErrorCodes.POOL_EXHAUSTED);
    await rejection(slow);
  });

  it('closes pooled connections after pool.idle', async () => {
    const server = await startServer();
    const mailer = createMailer(server, { pool: { idle: 100 } });

    await mailer.send(message);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(server.sessions[0]?.commands.slice(-1)).toEqual(['QUIT']);
    await mailer.send(message);
    expect(server.sessions).toHaveLength(2);
  });

  it('keeps pooled connections open when pool.idle is above the timer maximum', async () => {
    const server = await startServer();
    const mailer = createMailer(server, { pool: { idle: Infinity } });

    await mailer.send(message);
    // Node runs an Infinity timer after 1 ms; wait well past that.
    await new Promise((resolve) => setTimeout(resolve, 50));

    await mailer.send(message);
    expect(server.sessions).toHaveLength(1);
  });

  it('spaces messages according to rateLimit', async () => {
    const server = await startServer();
    const mailer = createMailer(server, { rateLimit: 10 });
    const started = Date.now();

    await within(
      Promise.all([mailer.send(message), mailer.send(message), mailer.send(message)]),
      4000,
    );

    expect(Date.now() - started).toBeGreaterThanOrEqual(180);
    expect(server.messages).toHaveLength(3);
  });

  it('refuses a message larger than the advertised SIZE before sending it', async () => {
    const server = await startServer({ extensions: ['SIZE 100'] });
    const mailer = createMailer(server);

    const error = await rejection(mailer.send(message));

    expect(error.code).toBe(ErrorCodes.MESSAGE_REJECTED);
    expect(server.sessions[0]?.commands.some((c) => c.startsWith('MAIL'))).toBe(false);
    await expect(within(mailer.verify(), 4000)).resolves.toBe(true);
  });

  it('reports verify() failures as false', async () => {
    const server = await startServer({ greeting: '554 go away' });

    await expect(within(createMailer(server).verify(), 4000)).resolves.toBe(false);
  });

  it('reads attachments from paths and readable streams', async () => {
    const { Readable } = await import('stream');
    const server = await startServer();
    await createMailer(server).send({
      ...message,
      attachments: [
        { path: `${__dirname}/../test-attachment.txt` },
        { filename: 'stream.txt', content: Readable.from(['chunk-1 ', Buffer.from('chunk-2')]) },
        {
          filename: 'inline.png',
          content: 'png',
          cid: 'logo@example',
          contentDisposition: 'inline',
        },
        { filename: 'plain.txt', content: 'seven bit\r\ntext', encoding: '7bit' },
        { filename: 'h.txt', content: 'x', headers: { 'X-Attachment-Id': 'abc' } },
        { content: '' },
      ],
    });

    const data = server.messages[0]?.data ?? '';
    expect(data).toContain('filename="test-attachment.txt"');
    expect(data).toContain(Buffer.from('chunk-1 chunk-2').toString('base64'));
    expect(data).toContain('Content-ID: <logo@example>');
    expect(data).toContain('Content-Disposition: inline; filename="inline.png"');
    expect(data).toContain('seven bit\r\ntext');
    expect(data).toContain('X-Attachment-Id: abc');
  });

  it.each<[string, Partial<Message>]>([
    ['missing attachment file', { attachments: [{ path: '/nonexistent/file.txt' }] }],
    ['invalid content', { attachments: [{ filename: 'a', content: 42 as unknown as string }] }],
    [
      'invalid disposition',
      { attachments: [{ filename: 'a', content: 'x', contentDisposition: 'evil' as 'inline' }] },
    ],
    [
      'invalid encoding',
      { attachments: [{ filename: 'a', content: 'x', encoding: 'binary' as '7bit' }] },
    ],
    [
      'invalid attachment header name',
      { attachments: [{ filename: 'a', content: 'x', headers: { 'X A': 'b' } }] },
    ],
    [
      'non-ASCII 7bit attachment',
      { attachments: [{ filename: 'a', content: 'ü', encoding: '7bit' }] },
    ],
    [
      'overlong 7bit line',
      { attachments: [{ filename: 'a', content: 'x'.repeat(1000), encoding: '7bit' }] },
    ],
    ['forbidden header', { headers: { Subject: 'x' } }],
  ])('rejects %s before contacting the server', async (_name, extra) => {
    const server = await startServer();
    await rejection(createMailer(server).send({ ...message, ...extra }));
    expect(server.sessions).toHaveLength(0);
  });

  it('encodes non-ASCII custom header values and normalises a bracketed messageId', async () => {
    const server = await startServer();
    const result = await createMailer(server).send({
      ...message,
      messageId: '<given@example.com>',
      priority: 'high',
      references: '<a@example.com>',
      inReplyTo: '<a@example.com>',
      headers: { 'X-Note': 'Grüße' },
    });

    const data = server.messages[0]?.data ?? '';
    expect(result.messageId).toBe('given@example.com');
    expect(decodeWords(header(data, 'X-Note') ?? '')).toBe('Grüße');
    expect(header(data, 'X-Priority')).toBe('1 (Highest)');
    expect(header(data, 'In-Reply-To')).toBe('<a@example.com>');
  });

  it('sends an HTML-only message and an HTML + text message with attachments', async () => {
    const server = await startServer();
    const mailer = createMailer(server);
    await mailer.send({ from: message.from, to: message.to, subject: 's', html: '<b>hi</b>' });
    await mailer.send({
      ...message,
      html: '<b>hi</b>',
      attachments: [{ filename: 'a.txt', content: 'a' }],
    });

    expect(header(server.messages[0]?.data ?? '', 'Content-Type')).toBe('text/html; charset=utf-8');
    const mixed = server.messages[1]?.data ?? '';
    expect(header(mixed, 'Content-Type')).toMatch(/^multipart\/mixed; boundary="/);
    expect(mixed.replace(/\r\n /g, ' ')).toContain(
      'Content-Type: multipart/alternative; boundary="',
    );
  });

  it('logs through a boolean logger with debug enabled', async () => {
    const server = await startServer();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const mailer = createMailer(server, { logger: true, debug: true });
      await mailer.send(message);
      await mailer.close();
      expect(spy).toHaveBeenCalledWith('[DEBUG] > MAIL FROM:<sender@example.com>');
    } finally {
      spy.mockRestore();
    }
  });

  it('a throwing or rejecting custom logger does not fail the send', async () => {
    const server = await startServer();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const debug of [
        (): never => {
          throw new Error('logger down');
        },
        (): Promise<never> => Promise.reject(new Error('logger down')),
      ]) {
        const noop = (): undefined => undefined;
        const mailer = createMailer(server, {
          debug: true,
          // eslint-disable-next-line @typescript-eslint/no-misused-promises -- an async logger is what this test covers
          logger: { debug, info: noop, warn: noop, error: noop },
        });
        await expect(mailer.send(message)).resolves.toMatchObject({ accepted: [message.to] });
        await mailer.close();
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(spy).toHaveBeenCalledWith('[@oxog/mailer] The logger threw:', expect.any(Error));
    } finally {
      spy.mockRestore();
    }
  });

  it('forwards idle connection errors to Mailer error listeners', async () => {
    const server = await startServer();
    const mailer = createMailer(server, { socketTimeout: 100 });
    await mailer.send(message);

    const error = await within(
      new Promise<MailerError>((resolve) => mailer.once('error', resolve)),
      2000,
    );
    expect(error.code).toBe(ErrorCodes.CONNECTION_TIMEOUT);
  });
});
