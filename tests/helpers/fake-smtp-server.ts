/**
 * A small, scriptable SMTP server for tests. It speaks enough of RFC 5321,
 * RFC 3207 (STARTTLS) and RFC 4954 (AUTH) to exercise the client against a
 * real socket on 127.0.0.1 — no external network is used.
 */
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { type AddressInfo, createServer, type Server, type Socket } from 'net';
import { join } from 'path';
import { createSecureContext, type SecureContext, TLSSocket } from 'tls';

export const TLS_CERT = readFileSync(join(__dirname, '../fixtures/localhost-cert.pem'), 'utf8');
export const TLS_KEY = readFileSync(join(__dirname, '../fixtures/localhost-key.pem'), 'utf8');

export interface ReceivedMessage {
  from: string;
  to: string[];
  /** Message content after dot-unstuffing, with CRLF line endings. */
  data: string;
  /** Lines as they were received on the wire (still dot-stuffed). */
  rawLines: string[];
  sessionId: number;
}

export type Reply = string | string[] | { close: true; reply?: string };

export interface Session {
  id: number;
  commands: string[];
  ehloNames: string[];
  secure: boolean;
  authenticatedAs: string | null;
  socket: Socket;
  write(text: string): void;
}

export interface FakeSmtpServerOptions {
  /** Greeting line; `null` never greets. */
  greeting?: string | null;
  /** EHLO keywords advertised before TLS. */
  extensions?: string[];
  /** EHLO keywords advertised after STARTTLS (defaults to `extensions` without STARTTLS). */
  secureExtensions?: string[];
  /** Speak TLS from the first byte (SMTPS / port 465 style). */
  implicitTls?: boolean;
  /** Accepted credentials (`user -> password`, or `user -> token` for XOAUTH2). */
  users?: Record<string, string>;
  /** Return a reply to override default handling of a command line. */
  onCommand?: (line: string, session: Session) => Reply | undefined;
  /** Final reply for a received message (default `250 2.0.0 Ok: queued as ABC123`). */
  onMessage?: (message: ReceivedMessage, session: Session) => Reply | undefined;
}

interface AuthState {
  mechanism: 'PLAIN' | 'LOGIN' | 'CRAM-MD5' | 'XOAUTH2';
  step: number;
  user?: string;
  challenge?: string;
}

const CRAM_CHALLENGE = '<1896.697170952@fake.test>';

export class FakeSmtpServer {
  public readonly messages: ReceivedMessage[] = [];
  public readonly sessions: Session[] = [];
  private readonly server: Server;
  private readonly secureContext: SecureContext;
  private readonly sockets = new Set<Socket>();
  private nextId = 1;

  private constructor(private readonly options: FakeSmtpServerOptions) {
    this.secureContext = createSecureContext({ cert: TLS_CERT, key: TLS_KEY });
    this.server = createServer((socket) => this.accept(socket));
  }

  public static async start(options: FakeSmtpServerOptions = {}): Promise<FakeSmtpServer> {
    const server = new FakeSmtpServer(options);
    await new Promise<void>((resolve) => server.server.listen(0, '127.0.0.1', resolve));
    return server;
  }

  public get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  public get openConnections(): number {
    return [...this.sockets].filter((socket) => !socket.destroyed).length;
  }

  public async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private accept(rawSocket: Socket): void {
    this.sockets.add(rawSocket);
    rawSocket.on('close', () => this.sockets.delete(rawSocket));
    rawSocket.on('error', () => undefined);

    const session: Session = {
      id: this.nextId++,
      commands: [],
      ehloNames: [],
      secure: false,
      authenticatedAs: null,
      socket: rawSocket,
      write: (text: string) => {
        if (!session.socket.destroyed) session.socket.write(text);
      },
    };
    this.sessions.push(session);

    let buffer = '';
    let transaction: { from: string; to: string[] } | null = null;
    let dataLines: string[] | null = null;
    let auth: AuthState | null = null;
    let upgrading = false;

    const send = (reply: Reply): void => {
      if (typeof reply === 'object' && !Array.isArray(reply)) {
        if (reply.reply) session.write(`${reply.reply}\r\n`);
        session.socket.end();
        return;
      }
      const lines = Array.isArray(reply) ? reply : [reply];
      session.write(lines.map((line) => `${line}\r\n`).join(''));
    };

    const ehloReply = (name: string): string[] => {
      const extensions = session.secure
        ? (this.options.secureExtensions ??
          (this.options.extensions ?? []).filter((e) => e !== 'STARTTLS'))
        : (this.options.extensions ?? []);
      const lines = [`fake.test greets ${name}`, ...extensions];
      return lines.map((line, index) => `250${index === lines.length - 1 ? ' ' : '-'}${line}`);
    };

    const credentials = this.options.users ?? {};

    const finishAuth = (user: string | undefined, secret: string | undefined): Reply => {
      if (user !== undefined && credentials[user] !== undefined && credentials[user] === secret) {
        session.authenticatedAs = user;
        return '235 2.7.0 Authentication successful';
      }
      return '535 5.7.8 Error: authentication failed';
    };

    const handleAuthContinuation = (line: string): Reply => {
      const state = auth as AuthState;
      if (line === '*') {
        auth = null;
        return '501 5.7.0 Authentication cancelled';
      }
      const decoded = Buffer.from(line, 'base64').toString('utf8');
      switch (state.mechanism) {
        case 'PLAIN': {
          auth = null;
          const [, user, pass] = decoded.split('\0');
          return finishAuth(user, pass);
        }
        case 'LOGIN':
          if (state.step === 0) {
            state.user = decoded;
            state.step = 1;
            return '334 UGFzc3dvcmQ6';
          }
          auth = null;
          return finishAuth(state.user, decoded);
        case 'CRAM-MD5': {
          auth = null;
          const [user, digest] = decoded.split(' ');
          const pass = user === undefined ? undefined : credentials[user];
          const expected =
            pass === undefined ? '' : createHmac('md5', pass).update(CRAM_CHALLENGE).digest('hex');
          return finishAuth(user, digest === expected ? pass : undefined);
        }
        case 'XOAUTH2':
        default:
          auth = null;
          return '535 5.7.8 Username and Password not accepted';
      }
    };

    const handleAuth = (args: string): Reply => {
      const [mechanism = '', initial] = args.split(' ');
      switch (mechanism.toUpperCase()) {
        case 'PLAIN':
          auth = { mechanism: 'PLAIN', step: 0 };
          return initial === undefined ? '334 ' : handleAuthContinuation(initial);
        case 'LOGIN':
          auth = { mechanism: 'LOGIN', step: 0 };
          return initial === undefined ? '334 VXNlcm5hbWU6' : handleAuthContinuation(initial);
        case 'CRAM-MD5':
          auth = { mechanism: 'CRAM-MD5', step: 0 };
          return `334 ${Buffer.from(CRAM_CHALLENGE).toString('base64')}`;
        case 'XOAUTH2': {
          const decoded = Buffer.from(initial ?? '', 'base64').toString('utf8');
          const [userField = '', authField = ''] = decoded.split('\u0001');
          const user = userField.startsWith('user=') ? userField.slice(5) : undefined;
          const token = authField.startsWith('auth=Bearer ') ? authField.slice(12) : undefined;
          if (
            user !== undefined &&
            credentials[user] !== undefined &&
            credentials[user] === token
          ) {
            session.authenticatedAs = user;
            return '235 2.7.0 Accepted';
          }
          // RFC 7628 style failure: a 334 challenge with an error, then 535.
          auth = { mechanism: 'XOAUTH2', step: 0 };
          return `334 ${Buffer.from('{"status":"401"}').toString('base64')}`;
        }
        default:
          return '504 5.5.4 Unrecognized authentication type';
      }
    };

    const handleCommand = (line: string): void => {
      session.commands.push(line);

      if (auth) {
        send(handleAuthContinuation(line));
        return;
      }

      const override = this.options.onCommand?.(line, session);
      if (override !== undefined) {
        send(override);
        return;
      }

      const [verb = '', ...rest] = line.split(' ');
      const args = rest.join(' ');
      switch (verb.toUpperCase()) {
        case 'EHLO':
          session.ehloNames.push(args);
          transaction = null;
          send(ehloReply(args));
          return;
        case 'HELO':
          session.ehloNames.push(args);
          send('250 fake.test');
          return;
        case 'STARTTLS':
          if (session.secure) {
            send('554 5.5.1 Error: TLS already active');
            return;
          }
          send('220 2.0.0 Ready to start TLS');
          upgrading = true;
          return;
        case 'AUTH':
          send(handleAuth(args));
          return;
        case 'MAIL':
          if (transaction) {
            send('503 5.5.1 Error: nested MAIL command');
            return;
          }
          transaction = { from: /<([^>]*)>/.exec(args)?.[1] ?? '', to: [] };
          send('250 2.1.0 Ok');
          return;
        case 'RCPT':
          if (!transaction) {
            send('503 5.5.1 Error: need MAIL command');
            return;
          }
          transaction.to.push(/<([^>]*)>/.exec(args)?.[1] ?? '');
          send('250 2.1.5 Ok');
          return;
        case 'DATA':
          if (!transaction || transaction.to.length === 0) {
            send('503 5.5.1 Error: need RCPT command');
            return;
          }
          dataLines = [];
          send('354 End data with <CR><LF>.<CR><LF>');
          return;
        case 'RSET':
          transaction = null;
          send('250 2.0.0 Ok');
          return;
        case 'NOOP':
          send('250 2.0.0 Ok');
          return;
        case 'QUIT':
          send({ close: true, reply: '221 2.0.0 Bye' });
          return;
        default:
          send('502 5.5.2 Error: command not recognized');
      }
    };

    const handleDataLine = (line: string): void => {
      const lines = dataLines as string[];
      if (line !== '.') {
        lines.push(line);
        return;
      }
      dataLines = null;
      const current = transaction as { from: string; to: string[] };
      transaction = null;
      const message: ReceivedMessage = {
        from: current.from,
        to: current.to,
        rawLines: lines,
        data: lines.map((l) => (l.startsWith('.') ? l.slice(1) : l)).join('\r\n'),
        sessionId: session.id,
      };
      this.messages.push(message);
      send(this.options.onMessage?.(message, session) ?? '250 2.0.0 Ok: queued as ABC123');
    };

    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      let index: number;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = Buffer.from(buffer.slice(0, index), 'latin1').toString('utf8');
        buffer = buffer.slice(index + 2);
        if (dataLines) handleDataLine(line);
        else handleCommand(line);
        if (upgrading) {
          upgrading = false;
          buffer = '';
          startTls();
          return;
        }
      }
    };

    const startTls = (): void => {
      const plain = session.socket;
      plain.removeListener('data', onData);
      const secure = new TLSSocket(plain, { isServer: true, secureContext: this.secureContext });
      secure.on('error', () => undefined);
      secure.on('secure', () => undefined);
      session.socket = secure;
      session.secure = true;
      session.ehloNames.length = 0;
      transaction = null;
      secure.on('data', onData);
    };

    const begin = (): void => {
      session.socket.on('data', onData);
      if (this.options.greeting !== null) {
        session.write(`${this.options.greeting ?? '220 fake.test ESMTP ready'}\r\n`);
      }
    };

    if (this.options.implicitTls) {
      const secure = new TLSSocket(rawSocket, {
        isServer: true,
        secureContext: this.secureContext,
      });
      secure.on('error', () => undefined);
      session.socket = secure;
      session.secure = true;
      secure.once('secure', begin);
    } else {
      begin();
    }
  }
}

/** Parses the header block of a received message (unfolding continuation lines). */
export function parseHeaders(data: string): Array<[string, string]> {
  const head = data.split('\r\n\r\n')[0] ?? '';
  const unfolded = head.replace(/\r\n([ \t])/g, '$1');
  return unfolded.split('\r\n').map((line) => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon), line.slice(colon + 1).trim()];
  });
}

export function header(data: string, name: string): string | undefined {
  return parseHeaders(data).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

/** Decodes RFC 2047 encoded-words (B and Q encodings). */
export function decodeWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, '$1')
    .replace(
      /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g,
      (_match, _charset, kind: string, text: string) => {
        if (kind.toUpperCase() === 'B') return Buffer.from(text, 'base64').toString('utf8');
        const bytes = text
          .replace(/_/g, ' ')
          .replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
        return Buffer.from(bytes, 'latin1').toString('utf8');
      },
    );
}

/** Rejects if `promise` does not settle within `ms` (keeps hanging bugs from stalling tests). */
export async function within<T>(promise: Promise<T>, ms: number, label = 'operation'): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
