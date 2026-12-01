import { createServer, type Server, type Socket } from 'net';
import { SMTPConnection, SMTPState } from '../../src/core/SMTPConnection';
import { MailerError, ErrorCodes } from '../../src/errors/MailerError';
import { type ConnectionOptions } from '../../src/types';
import {
  FakeSmtpServer,
  type FakeSmtpServerOptions,
  TLS_CERT,
  within,
} from '../helpers/fake-smtp-server';

const servers: FakeSmtpServer[] = [];
const connections: SMTPConnection[] = [];
const rawServers: Server[] = [];

async function startServer(options: FakeSmtpServerOptions = {}): Promise<FakeSmtpServer> {
  const server = await FakeSmtpServer.start(options);
  servers.push(server);
  return server;
}

function connectionTo(port: number, options: Partial<ConnectionOptions> = {}): SMTPConnection {
  const connection = new SMTPConnection({
    host: '127.0.0.1',
    port,
    secure: false,
    connectionTimeout: 2000,
    greetingTimeout: 2000,
    socketTimeout: 5000,
    ...options,
  });
  connections.push(connection);
  return connection;
}

async function connected(
  options: FakeSmtpServerOptions = {},
  connectionOptions: Partial<ConnectionOptions> = {},
): Promise<{ server: FakeSmtpServer; connection: SMTPConnection }> {
  const server = await startServer(options);
  const connection = connectionTo(server.port, connectionOptions);
  await within(connection.connect(), 3000);
  return { server, connection };
}

async function failure(promise: Promise<unknown>): Promise<MailerError> {
  try {
    await within(promise, 3000);
  } catch (error) {
    expect(error).toBeInstanceOf(MailerError);
    return error as MailerError;
  }
  throw new Error('expected a rejection');
}

function nextEvent(emitter: SMTPConnection, event: string): Promise<unknown> {
  return within(new Promise((resolve) => emitter.once(event, resolve)), 3000, event);
}

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close();
  await Promise.all(servers.splice(0).map((server) => server.stop()));
  await Promise.all(
    rawServers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

describe('SMTPConnection', () => {
  describe('connect', () => {
    it('greets, sends EHLO with the client name and parses capabilities', async () => {
      const { server, connection } = await connected(
        {
          extensions: [
            'SIZE 35882577',
            'AUTH PLAIN LOGIN',
            'AUTH=LOGIN CRAM-MD5',
            'STARTTLS',
            '8BITMIME',
            'PIPELINING',
            'ENHANCEDSTATUSCODES',
            'SMTPUTF8',
            'HELP',
          ],
        },
        { name: 'client.example.org' },
      );

      expect(connection.getState()).toBe(SMTPState.READY);
      expect(server.sessions[0]?.ehloNames).toEqual(['client.example.org']);
      expect(connection.getCapabilities()).toEqual({
        size: 35882577,
        auth: ['PLAIN', 'LOGIN', 'CRAM-MD5'],
        starttls: true,
        '8bitmime': true,
        pipelining: true,
        enhancedStatusCodes: true,
        smtputf8: true,
      });
      expect(connection.isSecure()).toBe(false);
    });

    it('ignores an unusable SIZE value and an unsafe client name', async () => {
      const { server, connection } = await connected(
        { extensions: ['SIZE 0'] },
        { name: 'bad name\r\nRSET' },
      );

      expect(connection.getCapabilities().size).toBeUndefined();
      expect(server.sessions[0]?.ehloNames).toEqual(['localhost']);
    });

    it('rejects a second connect()', async () => {
      const { connection } = await connected();

      const error = await failure(connection.connect());
      expect(error.message).toBe('Connection already established');
    });

    it('falls back to HELO when EHLO is not recognised', async () => {
      const { server, connection } = await connected({
        onCommand: (line) =>
          line.startsWith('EHLO') ? '502 5.5.2 Command not recognized' : undefined,
      });

      expect(connection.getState()).toBe(SMTPState.READY);
      expect(server.sessions[0]?.commands).toEqual(['EHLO localhost', 'HELO localhost']);
      expect(connection.getCapabilities()).toEqual({});
    });

    it('does not fall back to HELO on a temporary EHLO failure', async () => {
      const server = await startServer({
        onCommand: (line) => (line.startsWith('EHLO') ? '421 4.3.2 Try later' : undefined),
      });
      const connection = connectionTo(server.port);

      const error = await failure(connection.connect());
      expect(error.statusCode).toBe(421);
      expect(connection.getState()).toBe(SMTPState.CLOSED);
      expect(server.sessions[0]?.commands).toEqual(['EHLO localhost']);
    });

    it('times out a TLS handshake that never completes', async () => {
      const raw = createServer((socket) => {
        socket.on('error', () => undefined);
        raw.on('close', () => socket.destroy());
        setTimeout(() => socket.destroy(), 500).unref();
      });
      rawServers.push(raw);
      await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
      const port = (raw.address() as { port: number }).port;
      const connection = connectionTo(port, { secure: true, connectionTimeout: 150 });

      const error = await failure(connection.connect());
      expect(error.code).toBe(ErrorCodes.CONNECTION_TIMEOUT);
      expect(error.message).toContain('150ms');
    });

    it('rejects when the server closes before greeting', async () => {
      const server = await startServer({
        greeting: null,
      });
      const connection = connectionTo(server.port);
      const promise = connection.connect();
      await new Promise((resolve) => setTimeout(resolve, 50));
      server.sessions[0]?.socket.destroy();

      const error = await failure(promise);
      expect(error.code).toBe(ErrorCodes.CONNECTION_FAILED);
    });

    it('verifies an implicit TLS certificate against tls.ca and servername', async () => {
      const { server, connection } = await connected(
        { implicitTls: true },
        { secure: true, tls: { ca: TLS_CERT, servername: 'localhost', minVersion: 'TLSv1.2' } },
      );

      expect(connection.isSecure()).toBe(true);
      expect(server.sessions[0]?.secure).toBe(true);
    });
  });

  describe('replies', () => {
    it('handles replies split across packets, including split UTF-8 characters', async () => {
      const { connection } = await connected({
        onCommand: (line, session) => {
          if (line !== 'NOOP') return undefined;
          const reply = Buffer.from('250-first ünïcode\r\n250-second\r\n250 done\r\n', 'utf8');
          let offset = 0;
          const writeNext = (): void => {
            if (offset >= reply.length) return;
            session.socket.write(reply.subarray(offset, offset + 3));
            offset += 3;
            setTimeout(writeNext, 1);
          };
          writeNext();
          return [];
        },
      });

      await expect(within(connection.sendCommand('NOOP'), 3000)).resolves.toBe(
        '250 first ünïcode\nsecond\ndone',
      );
    });

    it('accepts a reply code without text', async () => {
      const { connection } = await connected({
        onCommand: (line) => (line === 'NOOP' ? '250' : undefined),
      });

      await expect(within(connection.sendCommand('NOOP'), 3000)).resolves.toBe('250 ');
    });

    it('rejects with the status code and response on 4xx/5xx', async () => {
      const { connection } = await connected({
        onCommand: (line) => (line === 'VRFY x' ? '550 5.1.1 No such user' : undefined),
      });

      const error = await failure(connection.sendCommand('VRFY x'));
      expect(error.code).toBe(ErrorCodes.SMTP_ERROR);
      expect(error.statusCode).toBe(550);
      expect(error.response).toBe('550 5.1.1 No such user');
    });

    it('ignores unsolicited replies and garbage lines', async () => {
      const { server, connection } = await connected();
      server.sessions[0]?.write('250 unsolicited\r\nnot a reply\r\n');
      await new Promise((resolve) => setTimeout(resolve, 50));

      await expect(within(connection.sendCommand('NOOP'), 3000)).resolves.toBe('250 2.0.0 Ok');
    });

    it('queues commands and answers them in order', async () => {
      const { connection } = await connected();

      const replies = await within(
        Promise.all([
          connection.sendCommand('NOOP'),
          connection.sendCommand('RSET'),
          connection.sendCommand('NOOP'),
        ]),
        3000,
      );
      expect(replies).toEqual(['250 2.0.0 Ok', '250 2.0.0 Ok', '250 2.0.0 Ok']);
    });
  });

  describe('commands', () => {
    it('refuses commands that contain line breaks', async () => {
      const { server, connection } = await connected();

      const error = await failure(connection.sendCommand('NOOP\r\nRSET'));
      expect(error.code).toBe(ErrorCodes.INVALID_CONFIG);
      expect(server.sessions[0]?.commands).toEqual(['EHLO localhost']);
    });

    it('masks AUTH and sensitive commands in the command event', async () => {
      const { connection } = await connected({ extensions: ['AUTH PLAIN'] });
      const logged: string[] = [];
      connection.on('command', (command: string) => logged.push(command));

      await connection.sendCommand('NOOP');
      await connection.sendCommand('AUTH PLAIN c2VjcmV0').catch(() => undefined);
      await connection.sendCommand('c2VjcmV0', { sensitive: true }).catch(() => undefined);

      expect(logged).toEqual(['NOOP', 'AUTH ***', '***']);
    });

    it('sends DATA content with CRLF line endings, dot-stuffing and one terminator', async () => {
      const { server, connection } = await connected();
      await connection.sendCommand('MAIL FROM:<a@example.com>');
      await connection.sendCommand('RCPT TO:<b@example.com>');
      await connection.sendCommand('DATA');

      await expect(
        within(connection.sendMessageData('Subject: x\n\n.one\rtwo\r\n..three\r\n'), 3000),
      ).resolves.toBe('250 2.0.0 Ok: queued as ABC123');

      expect(server.messages[0]?.rawLines).toEqual(['Subject: x', '', '..one', 'two', '...three']);
    });

    it('rejects commands after the connection was closed', async () => {
      const { connection } = await connected();
      connection.close();

      const error = await failure(connection.sendCommand('NOOP'));
      expect(error.message).toBe('Connection destroyed');
      expect(connection.getState()).toBe(SMTPState.CLOSED);
    });
  });

  describe('connection loss', () => {
    it('rejects queued commands when the server disconnects', async () => {
      const { connection } = await connected({
        onCommand: (line, session) => {
          if (line !== 'NOOP') return undefined;
          session.socket.destroy();
          return [];
        },
      });

      const results = await within(
        Promise.allSettled([connection.sendCommand('NOOP'), connection.sendCommand('RSET')]),
        3000,
      );
      for (const result of results) {
        expect(result.status).toBe('rejected');
        expect((result as PromiseRejectedResult).reason).toMatchObject({
          code: ErrorCodes.CONNECTION_FAILED,
        });
      }
    });

    it('rejects a command that times out', async () => {
      const { connection } = await connected(
        { onCommand: (line) => (line === 'NOOP' ? [] : undefined) },
        { socketTimeout: 100 },
      );

      const error = await failure(connection.sendCommand('NOOP'));
      expect(error.code).toBe(ErrorCodes.CONNECTION_TIMEOUT);
    });

    it('emits an idle timeout as an error event when someone listens', async () => {
      const { connection } = await connected({}, { socketTimeout: 100 });
      const errorEvent = nextEvent(connection, 'error');

      await expect(errorEvent).resolves.toMatchObject({ code: ErrorCodes.CONNECTION_TIMEOUT });
      expect(connection.getState()).toBe(SMTPState.CLOSED);
    });

    it('closes quietly when an idle connection times out without listeners', async () => {
      const { connection } = await connected({}, { socketTimeout: 100 });
      const closed = nextEvent(connection, 'close');

      await closed;
      expect(connection.getState()).toBe(SMTPState.CLOSED);
    });

    it('reports an idle server disconnect as close, not error', async () => {
      const { server, connection } = await connected();
      const errors: unknown[] = [];
      connection.on('error', (error) => errors.push(error));
      const closed = nextEvent(connection, 'close');

      server.sessions[0]?.socket.destroy();
      await closed;

      expect(errors).toEqual([]);
      expect(connection.getState()).toBe(SMTPState.CLOSED);
    });

    it('turns a socket write failure into a rejection', async () => {
      const { connection } = await connected();
      const socket = (connection as unknown as { socket: Socket }).socket;
      socket.write = ((
        _data: unknown,
        _encoding: unknown,
        callback: (error?: Error) => void,
      ): boolean => {
        callback(new Error('EPIPE'));
        return false;
      }) as Socket['write'];

      const error = await failure(connection.sendCommand('NOOP'));
      expect(error.message).toContain('EPIPE');
    });
  });

  describe('STARTTLS', () => {
    it('refuses to upgrade when the server does not offer STARTTLS', async () => {
      const { connection } = await connected();

      await expect(connection.upgradeToTLS()).rejects.toMatchObject({
        code: ErrorCodes.TLS_FAILED,
      });
    });

    it('upgrades, re-runs EHLO and replaces the capabilities', async () => {
      const { server, connection } = await connected(
        { extensions: ['STARTTLS', 'SIZE 10'], secureExtensions: ['AUTH PLAIN'] },
        { host: '127.0.0.1', tls: { ca: TLS_CERT, servername: 'localhost' } },
      );

      await within(connection.upgradeToTLS(), 3000);

      expect(connection.isSecure()).toBe(true);
      expect(connection.getCapabilities()).toEqual({ auth: ['PLAIN'] });
      expect(server.sessions[0]?.ehloNames).toEqual(['localhost']);
      await expect(connection.sendCommand('NOOP')).resolves.toBe('250 2.0.0 Ok');
    });

    it('fails with ETLS when the certificate is not trusted', async () => {
      const { connection } = await connected({ extensions: ['STARTTLS'] });

      const error = await failure(connection.upgradeToTLS());
      expect(error.code).toBe(ErrorCodes.TLS_FAILED);
      expect(connection.getState()).toBe(SMTPState.CLOSED);
    });

    it('fails with ETLS when the server hangs up during the handshake', async () => {
      const { connection } = await connected({
        extensions: ['STARTTLS'],
        onCommand: (line, session) => {
          if (line !== 'STARTTLS') return undefined;
          session.socket.end('220 Go ahead\r\n');
          return [];
        },
      });

      const error = await failure(connection.upgradeToTLS());
      expect(error.code).toBe(ErrorCodes.TLS_FAILED);
    });

    it('rejects when STARTTLS itself is refused', async () => {
      const { connection } = await connected({
        extensions: ['STARTTLS'],
        onCommand: (line) => (line === 'STARTTLS' ? '454 4.7.0 TLS not available' : undefined),
      });

      const error = await failure(connection.upgradeToTLS());
      expect(error.statusCode).toBe(454);
    });
  });

  describe('quit', () => {
    it('sends QUIT and closes the connection', async () => {
      const { server, connection } = await connected();

      await within(connection.quit(), 3000);

      expect(server.sessions[0]?.commands.slice(-1)).toEqual(['QUIT']);
      expect(connection.getState()).toBe(SMTPState.CLOSED);
      await expect(connection.quit()).resolves.toBeUndefined();
    });

    it('still closes when QUIT fails', async () => {
      const { connection } = await connected({
        onCommand: (line, session) => {
          if (line !== 'QUIT') return undefined;
          session.socket.destroy();
          return [];
        },
      });

      await within(connection.quit(), 3000);
      expect(connection.getState()).toBe(SMTPState.CLOSED);
    });
  });
});
