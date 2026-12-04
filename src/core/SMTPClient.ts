import { SMTPConnection, SMTPState } from './SMTPConnection';
import { SMTPAuth } from './SMTPAuth';
import {
  type MailerOptions,
  type Message,
  type SendResult,
  type Address,
  type Attachment,
  type PoolOptions,
} from '../types';
import { MailerError, ErrorCodes } from '../errors/MailerError';
import { SimpleEncoding } from '../utils/simple-encoding';
import {
  assertSingleLine,
  encodeText,
  foldHeader,
  formatAddress,
  formatNameParameter,
  formatParameter,
  parseAddress,
} from '../utils/mime';
import { EventEmitter } from 'events';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import { basename } from 'path';

/** The longest delay Node.js timers support (about 24.8 days). */
const MAX_TIMER_DELAY = 2 ** 31 - 1;

type NormalizedOptions = Required<Omit<MailerOptions, 'auth'>> & { auth?: MailerOptions['auth'] };

interface PooledConnection {
  connection: SMTPConnection;
  busy: boolean;
  messages: number;
  idleTimer: NodeJS.Timeout | null;
}

interface Envelope {
  from: string;
  to: string[];
}

/** The plain-text authentication warning is emitted once per process. */
let plaintextAuthWarned = false;

function warnPlaintextAuth(host: string): void {
  if (plaintextAuthWarned) return;
  plaintextAuthWarned = true;
  process.emitWarning(
    `@oxog/mailer: credentials for ${host} are sent without TLS because the server does not offer STARTTLS. ` +
      'Set requireTLS: true to refuse such sessions, or secure: true for implicit TLS.',
    { type: 'SecurityWarning', code: 'MAILER_PLAINTEXT_AUTH' },
  );
}

/** Header names that are generated from `Message` fields and cannot be overridden. */
const FORBIDDEN_HEADERS = ['from', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id'];
const HEADER_NAME = /^[A-Za-z0-9-]+$/;

export class SMTPClient extends EventEmitter {
  private options: NormalizedOptions;
  private connections: PooledConnection[] = [];
  private waiters: Array<() => void> = [];
  /** Bumped by close(): a send started before it must not open a new connection. */
  private closeCount = 0;
  private nextSendTime = 0;

  constructor(options: MailerOptions) {
    super();
    this.options = this.normalizeOptions(options);
  }

  private normalizeOptions(options: MailerOptions): NormalizedOptions {
    return {
      host: options.host,
      port: options.port || (options.secure ? 465 : 587),
      secure: options.secure || false,
      requireTLS: options.requireTLS || false,
      auth: options.auth,
      tls: options.tls || { rejectUnauthorized: true },
      pool: options.pool || false,
      connectionTimeout: options.connectionTimeout || 10000,
      greetingTimeout: options.greetingTimeout || 5000,
      socketTimeout: options.socketTimeout || 60000,
      dnsTimeout: options.dnsTimeout || 5000,
      maxConnections: options.maxConnections || 5,
      maxMessages: options.maxMessages || 100,
      rateLimit: options.rateLimit || 0,
      logger: options.logger || false,
      debug: options.debug || false,
      name: options.name || 'localhost',
    };
  }

  private get poolOptions(): PoolOptions {
    return typeof this.options.pool === 'object' ? this.options.pool : {};
  }

  private get maxConnections(): number {
    if (!this.options.pool) return 1;
    return Math.max(1, this.poolOptions.max || this.options.maxConnections);
  }

  /** Opens (or reuses) a connection: greeting, EHLO, STARTTLS and AUTH. */
  public async connect(): Promise<void> {
    const entry = await this.acquire();
    this.release(entry, true);
  }

  private createConnection(): SMTPConnection {
    const connection = new SMTPConnection({
      host: this.options.host,
      port: this.options.port,
      secure: this.options.secure,
      connectionTimeout: this.options.connectionTimeout,
      greetingTimeout: this.options.greetingTimeout,
      socketTimeout: this.options.socketTimeout,
      name: this.options.name,
      tls: this.options.tls,
    });

    connection.on('error', (error) => {
      if (this.listenerCount('error') > 0) this.emit('error', error);
    });
    connection.on('close', () => {
      this.emit('close');
    });
    if (this.options.debug) {
      connection.on('command', (command) => {
        this.log('debug', `> ${command}`);
      });
    }
    return connection;
  }

  private async open(connection: SMTPConnection): Promise<void> {
    try {
      await connection.connect();

      if (!this.options.secure) {
        if (connection.getCapabilities().starttls) {
          await connection.upgradeToTLS();
        } else if (this.options.requireTLS) {
          throw new MailerError(
            'The server does not offer STARTTLS but requireTLS is set',
            ErrorCodes.TLS_FAILED,
            undefined,
            undefined,
            'Use a server that supports STARTTLS, or connect with secure: true',
          );
        }
      }

      if (this.options.auth) {
        // Only when credentials will actually go out (the server offers AUTH)
        if (!connection.isSecure() && connection.getCapabilities().auth?.length) {
          warnPlaintextAuth(this.options.host);
        }
        await new SMTPAuth(connection).authenticate(this.options.auth);
      }
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  private async acquire(generation = this.closeCount): Promise<PooledConnection> {
    const deadline = this.poolOptions.acquire ? Date.now() + this.poolOptions.acquire : Infinity;

    for (;;) {
      if (this.closeCount !== generation) {
        throw new MailerError(
          'Connection closed',
          ErrorCodes.CONNECTION_FAILED,
          undefined,
          undefined,
          'The client was closed before a connection was available for this message',
        );
      }

      // Forget connections that died while idle.
      this.connections = this.connections.filter(
        (entry) => entry.busy || entry.connection.getState() === SMTPState.READY,
      );

      const idle = this.connections.find((entry) => !entry.busy);
      if (idle) {
        idle.busy = true;
        if (idle.idleTimer) clearTimeout(idle.idleTimer);
        idle.idleTimer = null;
        return idle;
      }

      if (this.connections.length < this.maxConnections) {
        const entry: PooledConnection = {
          connection: this.createConnection(),
          busy: true,
          messages: 0,
          idleTimer: null,
        };
        this.connections.push(entry);
        try {
          await this.open(entry.connection);
          return entry;
        } catch (error) {
          this.remove(entry);
          this.wakeWaiter();
          throw error;
        }
      }

      await this.waitForConnection(deadline);
    }
  }

  private waitForConnection(deadline: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const wake = (): void => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      this.waiters.push(wake);
      if (deadline !== Infinity) {
        timer = setTimeout(
          () => {
            this.waiters = this.waiters.filter((waiter) => waiter !== wake);
            reject(
              new MailerError(
                'Timed out waiting for a free connection',
                ErrorCodes.POOL_EXHAUSTED,
                undefined,
                undefined,
                'Increase pool.max or pool.acquire',
              ),
            );
          },
          Math.max(0, deadline - Date.now()),
        );
      }
    });
  }

  private wakeWaiter(): void {
    this.waiters.shift()?.();
  }

  private remove(entry: PooledConnection): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    this.connections = this.connections.filter((candidate) => candidate !== entry);
  }

  private release(entry: PooledConnection, reusable: boolean): void {
    entry.busy = false;
    const alive = entry.connection.getState() === SMTPState.READY;

    if (!reusable || !alive || entry.messages >= this.options.maxMessages) {
      this.remove(entry);
      void entry.connection.quit();
    } else if (
      this.options.pool &&
      this.poolOptions.idle &&
      // Node runs timers above 2^31-1 ms (e.g. Infinity) after 1 ms; such an
      // idle time means "keep the connection", like an unset one.
      this.poolOptions.idle <= MAX_TIMER_DELAY
    ) {
      entry.idleTimer = setTimeout(() => {
        if (entry.busy) return;
        this.remove(entry);
        void entry.connection.quit();
      }, this.poolOptions.idle);
      entry.idleTimer.unref();
    }

    this.wakeWaiter();
  }

  private async throttle(): Promise<void> {
    if (this.options.rateLimit <= 0) return;
    const interval = 1000 / this.options.rateLimit;
    const now = Date.now();
    const start = Math.max(now, this.nextSendTime);
    this.nextSendTime = start + interval;
    if (start > now) {
      await new Promise((resolve) => setTimeout(resolve, start - now));
    }
  }

  public async send(message: Message): Promise<SendResult> {
    // Build (and validate) the whole message before touching the network.
    const generation = this.closeCount;
    const envelope = this.createEnvelope(message);
    const messageId = this.normalizeMessageId(message.messageId) ?? this.generateMessageId();
    const data = await this.buildMessageData(message, messageId);

    await this.throttle();
    const entry = await this.acquire(generation);
    let reusable = true;

    try {
      const sizeLimit = entry.connection.getCapabilities().size;
      const messageSize = Buffer.byteLength(data, 'utf-8');
      if (sizeLimit && messageSize > sizeLimit) {
        throw new MailerError(
          `Message size (${messageSize} bytes) exceeds server limit (${sizeLimit} bytes)`,
          ErrorCodes.MESSAGE_REJECTED,
          undefined,
          undefined,
          'Reduce message size or remove attachments',
        );
      }

      const { accepted, rejected, response } = await this.transact(
        entry.connection,
        envelope,
        data,
      );
      entry.messages++;

      return {
        messageId,
        accepted,
        rejected,
        response,
        envelope,
      };
    } catch (error) {
      reusable = await this.reset(entry.connection);
      if (error instanceof MailerError) {
        throw error;
      }
      throw new MailerError(
        `Failed to send message: ${(error as Error).message}`,
        ErrorCodes.MESSAGE_REJECTED,
      );
    } finally {
      this.release(entry, reusable);
    }
  }

  /** Aborts an unfinished transaction (RSET) so the connection can be reused. */
  private async reset(connection: SMTPConnection): Promise<boolean> {
    if (connection.getState() !== SMTPState.READY) return false;
    try {
      await connection.sendCommand('RSET');
      return true;
    } catch {
      return false;
    }
  }

  private async transact(
    connection: SMTPConnection,
    envelope: Envelope,
    data: string,
  ): Promise<{ accepted: string[]; rejected: string[]; response: string }> {
    try {
      const response = await connection.sendCommand(`MAIL FROM:<${envelope.from}>`);
      this.log('debug', `< ${response}`);
    } catch (error) {
      if (error instanceof MailerError && error.code === ErrorCodes.SMTP_ERROR) {
        throw new MailerError(
          `Sender rejected: ${envelope.from}`,
          ErrorCodes.INVALID_SENDER,
          error.statusCode,
          error.response,
          'Check the sender address and that you may send as it',
        );
      }
      throw error;
    }

    const accepted: string[] = [];
    const rejected: string[] = [];

    for (const recipient of envelope.to) {
      try {
        const response = await connection.sendCommand(`RCPT TO:<${recipient}>`);
        this.log('debug', `< ${response}`);
        accepted.push(recipient);
      } catch (error) {
        if (!(error instanceof MailerError) || error.code !== ErrorCodes.SMTP_ERROR) {
          throw error;
        }
        rejected.push(recipient);
      }
    }

    if (accepted.length === 0) {
      throw new MailerError(
        'All recipients were rejected',
        ErrorCodes.INVALID_RECIPIENT,
        undefined,
        undefined,
        'Check recipient email addresses',
      );
    }

    try {
      await connection.sendCommand('DATA');
      const response = await connection.sendMessageData(data);
      this.log('debug', `< ${response}`);
      return { accepted, rejected, response };
    } catch (error) {
      if (error instanceof MailerError && error.code === ErrorCodes.SMTP_ERROR) {
        throw new MailerError(
          `Message rejected: ${error.response ?? error.message}`,
          ErrorCodes.MESSAGE_REJECTED,
          error.statusCode,
          error.response,
          'Check the server response for the reason',
        );
      }
      throw error;
    }
  }

  private createEnvelope(message: Message): Envelope {
    const from = this.extractAddress(message.from);
    const to: string[] = [];

    for (const field of [message.to, message.cc, message.bcc]) {
      if (!field) continue;
      const addresses = Array.isArray(field) ? field : [field];
      to.push(...addresses.map((addr) => this.extractAddress(addr)));
    }

    return { from, to: [...new Set(to)] };
  }

  private extractAddress(addr: string | Address): string {
    const { address } = parseAddress(addr);
    if (/[\s<>]/.test(address)) {
      throw new MailerError(
        `Invalid email address: ${JSON.stringify(address)}`,
        ErrorCodes.INVALID_RECIPIENT,
        undefined,
        undefined,
        'Provide valid email addresses',
      );
    }
    return address;
  }

  private normalizeMessageId(messageId: string | undefined): string | undefined {
    if (messageId === undefined || messageId === '') return undefined;
    const id = messageId.trim().replace(/^<(.*)>$/, '$1');
    if (/[\s<>]/.test(id)) {
      throw new MailerError(
        'Invalid messageId: it must not contain whitespace or angle brackets',
        ErrorCodes.INVALID_CONFIG,
      );
    }
    return id;
  }

  private formatAddressList(field: string | Address | Array<string | Address>): string {
    const addresses = Array.isArray(field) ? field : [field];
    return addresses.map((addr) => formatAddress(addr)).join(', ');
  }

  private async buildMessageData(message: Message, messageId: string): Promise<string> {
    const headers: string[] = [];
    const add = (name: string, value: string): void => {
      headers.push(foldHeader(name, value));
    };

    add('From', this.formatAddressList(message.from));
    if (message.to) add('To', this.formatAddressList(message.to));
    if (message.cc) add('Cc', this.formatAddressList(message.cc));

    assertSingleLine(message.subject, 'subject');
    add('Subject', encodeText(message.subject));
    add('Date', (message.date || new Date()).toUTCString());
    add('Message-ID', `<${messageId}>`);

    if (message.priority) {
      const priorityMap = {
        high: '1 (Highest)',
        normal: '3 (Normal)',
        low: '5 (Lowest)',
      };
      add('X-Priority', priorityMap[message.priority]);
    }

    if (message.references) add('References', message.references);
    if (message.inReplyTo) add('In-Reply-To', message.inReplyTo);

    if (message.headers) {
      for (const [key, value] of Object.entries(message.headers)) {
        if (FORBIDDEN_HEADERS.includes(key.toLowerCase())) {
          throw new MailerError(
            `Cannot override header: ${key}`,
            ErrorCodes.INVALID_CONFIG,
            undefined,
            undefined,
            'Remove forbidden header from custom headers',
          );
        }
        if (!HEADER_NAME.test(key)) {
          throw new MailerError(`Invalid header name: ${key}`, ErrorCodes.INVALID_CONFIG);
        }
        assertSingleLine(String(value), `${key} header`);
        add(key, encodeText(String(value)));
      }
    }

    add('MIME-Version', '1.0');

    const body = this.buildBody(message);

    if (!message.attachments || message.attachments.length === 0) {
      headers.push(...body.headers);
      return `${headers.join('\r\n')}\r\n\r\n${body.content}`;
    }

    const boundary = this.generateBoundary();
    add('Content-Type', `multipart/mixed; boundary="${boundary}"`);

    const parts: string[] = [`--${boundary}`, ...body.headers, '', body.content];
    for (const attachment of message.attachments) {
      parts.push(`--${boundary}`, await this.buildAttachment(attachment));
    }
    parts.push(`--${boundary}--`, '');

    return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
  }

  private buildBody(message: Message): { headers: string[]; content: string } {
    const textPart = (type: string, content: string): string[] => [
      `Content-Type: ${type}; charset=utf-8`,
      'Content-Transfer-Encoding: quoted-printable',
      '',
      SimpleEncoding.quotedPrintableEncode(content),
    ];

    if (message.html && message.text) {
      const boundary = this.generateBoundary();
      return {
        headers: [foldHeader('Content-Type', `multipart/alternative; boundary="${boundary}"`)],
        content: [
          `--${boundary}`,
          ...textPart('text/plain', message.text),
          `--${boundary}`,
          ...textPart('text/html', message.html),
          `--${boundary}--`,
          '',
        ].join('\r\n'),
      };
    }

    const [type, encoding, , content] = message.html
      ? textPart('text/html', message.html)
      : textPart('text/plain', message.text || '');
    return { headers: [type ?? '', encoding ?? ''], content: content ?? '' };
  }

  private async readAttachmentContent(attachment: Attachment): Promise<Buffer | undefined> {
    if (attachment.path) {
      try {
        return await fs.readFile(attachment.path);
      } catch {
        throw new MailerError(
          `Failed to read attachment file: ${attachment.path}`,
          ErrorCodes.INVALID_CONFIG,
          undefined,
          undefined,
          'Check file path and permissions',
        );
      }
    }

    const content = attachment.content;
    if (content === undefined || content === '') return undefined;
    if (typeof content === 'string') return Buffer.from(content, 'utf-8');
    if (Buffer.isBuffer(content)) return content;
    if (typeof (content as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
      const chunks: Buffer[] = [];
      for await (const chunk of content as AsyncIterable<string | Buffer>) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk);
      }
      return Buffer.concat(chunks);
    }
    throw new MailerError(
      'Attachment content must be a string, Buffer or readable stream',
      ErrorCodes.INVALID_CONFIG,
    );
  }

  private async buildAttachment(attachment: Attachment): Promise<string> {
    const content = await this.readAttachmentContent(attachment);
    const filename =
      attachment.filename ?? (attachment.path ? basename(attachment.path) : undefined);
    const contentType = attachment.contentType || 'application/octet-stream';
    const disposition = attachment.contentDisposition || 'attachment';
    const encoding = attachment.encoding || 'base64';

    if (!/^[\w.+-]+\/[\w.+-]+$/.test(contentType)) {
      throw new MailerError(
        `Invalid attachment contentType: ${contentType}`,
        ErrorCodes.INVALID_CONFIG,
      );
    }
    if (!['attachment', 'inline'].includes(disposition)) {
      throw new MailerError(
        `Invalid attachment contentDisposition: ${disposition}`,
        ErrorCodes.INVALID_CONFIG,
      );
    }
    if (!['base64', '7bit', 'quoted-printable'].includes(encoding)) {
      throw new MailerError(`Invalid attachment encoding: ${encoding}`, ErrorCodes.INVALID_CONFIG);
    }

    const lines: string[] = [
      foldHeader(
        'Content-Type',
        filename ? `${contentType}; ${formatNameParameter(filename)}` : contentType,
      ),
      foldHeader('Content-Transfer-Encoding', encoding),
      foldHeader(
        'Content-Disposition',
        filename ? `${disposition}; ${formatParameter('filename', filename)}` : disposition,
      ),
    ];

    if (attachment.cid) {
      if (/[\s<>]/.test(attachment.cid)) {
        throw new MailerError(
          'Invalid attachment cid: it must not contain whitespace or angle brackets',
          ErrorCodes.INVALID_CONFIG,
        );
      }
      lines.push(foldHeader('Content-ID', `<${attachment.cid}>`));
    }

    for (const [key, value] of Object.entries(attachment.headers ?? {})) {
      if (!HEADER_NAME.test(key)) {
        throw new MailerError(`Invalid header name: ${key}`, ErrorCodes.INVALID_CONFIG);
      }
      assertSingleLine(String(value), `${key} header`);
      lines.push(foldHeader(key, encodeText(String(value))));
    }

    lines.push('');
    if (content) lines.push(this.encodeAttachment(content, encoding));
    return lines.join('\r\n');
  }

  private encodeAttachment(content: Buffer, encoding: string): string {
    if (encoding === 'quoted-printable') {
      return SimpleEncoding.quotedPrintableEncode(content);
    }
    if (encoding === '7bit') {
      const text = content.toString('latin1');
      // eslint-disable-next-line no-control-regex
      if (/[^\x00-\x7f]/.test(text) || text.split(/\r?\n/).some((line) => line.length > 998)) {
        throw new MailerError(
          '7bit attachments must be ASCII with lines of at most 998 characters',
          ErrorCodes.ENCODING_ERROR,
          undefined,
          undefined,
          "Use encoding: 'base64' for this attachment",
        );
      }
      return text;
    }
    return (
      content
        .toString('base64')
        .match(/.{1,76}/g)
        ?.join('\r\n') ?? ''
    );
  }

  private generateMessageId(): string {
    const random = randomBytes(12).toString('hex');
    const hostname = this.options.name.replace(/[^A-Za-z0-9.-]/g, '_');
    return `${Date.now()}.${random}@${hostname}`;
  }

  private generateBoundary(): string {
    return `----=_Part_${randomBytes(12).toString('hex')}`;
  }

  private log(level: string, message: string, ...args: unknown[]): void {
    if (!this.options.logger) return;

    if (typeof this.options.logger === 'object') {
      const logger = this.options.logger as unknown as { [key: string]: unknown };
      if (typeof logger[level] === 'function') {
        // The logger only observes: its errors never fail the SMTP work that is being logged.
        const report = (error: unknown): void => {
          console.error('[@oxog/mailer] The logger threw:', error);
        };
        try {
          const result: unknown = (
            logger[level] as (message: string, ...args: unknown[]) => unknown
          )(message, ...args);
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            (result as PromiseLike<unknown>).then(undefined, report);
          }
        } catch (error) {
          report(error);
        }
      }
    } else if (this.options.debug) {
      // eslint-disable-next-line no-console
      console.log(`[${level.toUpperCase()}] ${message}`, ...args);
    }
  }

  public async verify(): Promise<boolean> {
    try {
      const entry = await this.acquire();
      let reusable = false;
      try {
        await entry.connection.sendCommand('NOOP');
        reusable = true;
      } finally {
        this.release(entry, reusable);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Sends QUIT on every open connection and closes them. */
  public async close(): Promise<void> {
    const entries = this.connections;
    this.connections = [];
    this.closeCount++;
    // Sends waiting for a free connection fail now instead of opening a new one.
    for (const wake of this.waiters.splice(0)) wake();
    for (const entry of entries) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
    }
    await Promise.all(entries.map((entry) => entry.connection.quit()));
  }
}
