import { type Socket, createConnection, isIP } from 'net';
import { TLSSocket, type ConnectionOptions as TLSConnectOptions, connect as tlsConnect } from 'tls';
import { EventEmitter } from 'events';
import { StringDecoder } from 'string_decoder';
import { type ConnectionOptions, type SMTPCapabilities } from '../types';
import { MailerError, ErrorCodes } from '../errors/MailerError';

export enum SMTPState {
  CONNECTING = 'CONNECTING',
  CONNECTED = 'CONNECTED',
  AUTHENTICATED = 'AUTHENTICATED',
  READY = 'READY',
  SENDING = 'SENDING',
  CLOSING = 'CLOSING',
  CLOSED = 'CLOSED',
  ERROR = 'ERROR',
}

export interface CommandOptions {
  /** Keep the command text out of the `command` event (credentials). */
  sensitive?: boolean;
}

interface PendingCommand {
  command: string;
  logCommand: string;
  callback: (error: Error | null, response?: string) => void;
}

/**
 * One SMTP session over a TCP or TLS socket. Commands are written one at a
 * time; each resolves with the server reply (`"<code> <text>"`) or rejects
 * with a `MailerError`. Every pending command is rejected when the socket
 * closes, errors or times out, so callers never wait forever.
 */
export class SMTPConnection extends EventEmitter {
  private socket: Socket | TLSSocket | null = null;
  private state: SMTPState = SMTPState.CLOSED;
  private capabilities: SMTPCapabilities = {};
  private decoder = new StringDecoder('utf8');
  private dataBuffer = '';
  private responseLines: string[] = [];
  private commandQueue: PendingCommand[] = [];
  private currentCommand: PendingCommand | null = null;
  private destroyed = false;
  private awaitingGreeting = false;
  private greetingTimer: NodeJS.Timeout | null = null;
  private pendingConnect: {
    resolve: () => void;
    reject: (error: MailerError) => void;
  } | null = null;
  private readonly clientName: string;

  constructor(private options: ConnectionOptions) {
    super();
    // RFC 5321 domain or address literal; anything else would corrupt the command line.
    const name = options.name ?? 'localhost';
    this.clientName = /^[A-Za-z0-9.\-[\]:_]+$/.test(name) ? name : 'localhost';
  }

  public connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.state !== SMTPState.CLOSED || this.destroyed) {
        reject(new MailerError('Connection already established', ErrorCodes.CONNECTION_FAILED));
        return;
      }

      this.state = SMTPState.CONNECTING;
      this.pendingConnect = { resolve, reject };

      const connectionTimer = setTimeout(() => {
        this.abort(
          new MailerError(
            `Connection timeout after ${this.options.connectionTimeout}ms`,
            ErrorCodes.CONNECTION_TIMEOUT,
            undefined,
            undefined,
            'Increase connectionTimeout in options or check network connectivity',
          ),
        );
      }, this.options.connectionTimeout);

      const onConnected = (): void => {
        clearTimeout(connectionTimer);
        if (this.destroyed) return;
        this.state = SMTPState.CONNECTED;
        this.awaitingGreeting = true;
        this.greetingTimer = setTimeout(() => {
          this.abort(
            new MailerError(
              `No greeting from the server after ${this.options.greetingTimeout}ms`,
              ErrorCodes.CONNECTION_TIMEOUT,
              undefined,
              undefined,
              'Check that host and port point to an SMTP server, or increase greetingTimeout',
            ),
          );
        }, this.options.greetingTimeout);
        this.emit('connect');
      };

      const socket = this.options.secure
        ? tlsConnect({ ...this.tlsOptions(), host: this.options.host, port: this.options.port })
        : createConnection({ host: this.options.host, port: this.options.port });
      this.socket = socket;
      socket.once(this.options.secure ? 'secureConnect' : 'connect', onConnected);
      socket.once('close', () => clearTimeout(connectionTimer));
      this.attachSocket(socket);
    });
  }

  private tlsOptions(): TLSConnectOptions {
    const tls = this.options.tls ?? {};
    const servername = tls.servername ?? (isIP(this.options.host) ? undefined : this.options.host);
    const options: TLSConnectOptions = { rejectUnauthorized: tls.rejectUnauthorized ?? true };
    if (servername) options.servername = servername;
    if (tls.minVersion) options.minVersion = tls.minVersion;
    if (tls.ciphers) options.ciphers = tls.ciphers;
    if (tls.ca) options.ca = tls.ca;
    return options;
  }

  private attachSocket(socket: Socket): void {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
    socket.on('timeout', this.onTimeout);
    if (this.options.socketTimeout) {
      socket.setTimeout(this.options.socketTimeout);
    }
  }

  private detachSocket(socket: Socket): void {
    socket.removeListener('data', this.onData);
    socket.removeListener('error', this.onError);
    socket.removeListener('close', this.onClose);
    socket.removeListener('timeout', this.onTimeout);
    socket.setTimeout(0);
  }

  private onData = (data: Buffer): void => {
    this.dataBuffer += this.decoder.write(data);
    const lines = this.dataBuffer.split('\r\n');
    this.dataBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (this.destroyed) return;
      this.processLine(line);
    }
  };

  private onError = (error: Error): void => {
    this.abort(
      new MailerError(
        `Connection failed: ${error.message}`,
        ErrorCodes.CONNECTION_FAILED,
        undefined,
        undefined,
        'Check host, port, TLS settings and firewall rules',
      ),
    );
  };

  private onClose = (): void => {
    this.abort(
      new MailerError(
        'Connection closed by the server',
        ErrorCodes.CONNECTION_FAILED,
        undefined,
        undefined,
        'The server closed the connection; retry the operation',
      ),
      false,
    );
  };

  private onTimeout = (): void => {
    this.abort(
      new MailerError(
        'Socket timeout',
        ErrorCodes.CONNECTION_TIMEOUT,
        undefined,
        undefined,
        'Increase socketTimeout in options',
      ),
    );
  };

  /**
   * Tears the session down and delivers `error` to whoever is waiting. When
   * nobody is waiting (an idle connection) the error is emitted, but only if
   * someone listens: an unhandled `error` event would crash the process.
   */
  private abort(error: MailerError, notifyIdle = true): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.awaitingGreeting = false;
    if (this.greetingTimer) clearTimeout(this.greetingTimer);
    this.greetingTimer = null;

    const pending = [...(this.currentCommand ? [this.currentCommand] : []), ...this.commandQueue];
    this.currentCommand = null;
    this.commandQueue = [];
    const connectWaiter = this.pendingConnect;
    this.pendingConnect = null;

    const socket = this.socket;
    this.socket = null;
    this.state = SMTPState.CLOSED;
    this.responseLines = [];
    this.dataBuffer = '';
    if (socket) {
      this.detachSocket(socket);
      socket.on('error', () => undefined);
      socket.destroy();
    }

    for (const command of pending) command.callback(error);
    connectWaiter?.reject(error);

    if (pending.length === 0 && !connectWaiter && notifyIdle && this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
    this.emit('close');
  }

  private processLine(line: string): void {
    // Reply-line = *( Reply-code "-" [ textstring ] CRLF ) Reply-code [ SP textstring ] CRLF
    const match = /^(\d{3})(?:([ -])(.*))?$/.exec(line);
    if (!match) return;

    const [, code = '', separator, text = ''] = match;
    this.responseLines.push(text);
    if (separator === '-') return;

    const message = this.responseLines.join('\n');
    this.responseLines = [];
    this.handleResponse(parseInt(code, 10), message);
  }

  private handleResponse(code: number, message: string): void {
    if (this.awaitingGreeting) {
      this.awaitingGreeting = false;
      if (this.greetingTimer) clearTimeout(this.greetingTimer);
      this.greetingTimer = null;
      this.onGreeting(code, message);
      return;
    }

    const command = this.currentCommand;
    if (!command) return; // Unsolicited reply (e.g. 421 before closing); the close follows.
    this.currentCommand = null;

    if (code >= 200 && code < 400) {
      command.callback(null, `${code} ${message}`);
    } else {
      command.callback(
        new MailerError(
          `SMTP Error: ${message}`,
          ErrorCodes.SMTP_ERROR,
          code,
          `${code} ${message}`,
        ),
      );
    }

    this.processCommandQueue();
  }

  private onGreeting(code: number, message: string): void {
    this.emit('greeting', message);
    if (code !== 220) {
      this.abort(
        new MailerError(
          `Server refused the connection: ${message}`,
          ErrorCodes.CONNECTION_FAILED,
          code,
          `${code} ${message}`,
          'The server is not accepting mail right now',
        ),
      );
      return;
    }

    this.sendEHLO().then(
      () => {
        const waiter = this.pendingConnect;
        this.pendingConnect = null;
        waiter?.resolve();
      },
      (error: unknown) => {
        const waiter = this.pendingConnect;
        this.pendingConnect = null;
        waiter?.reject(error as MailerError);
        this.abort(error as MailerError, false);
      },
    );
  }

  private async sendEHLO(): Promise<void> {
    this.capabilities = {};
    try {
      const response = await this.sendCommand(`EHLO ${this.clientName}`);
      this.parseEHLOResponse(response);
    } catch (error) {
      // Fall back to HELO only when the server does not understand EHLO.
      const status = error instanceof MailerError ? error.statusCode : undefined;
      if (status === undefined || status < 500) throw error;
      await this.sendCommand(`HELO ${this.clientName}`);
    }
    this.state = SMTPState.READY;
  }

  private parseEHLOResponse(response: string): void {
    const lines = response.split('\n');
    for (const line of lines.slice(1)) {
      const capability = line.trim().toUpperCase();
      const auth = /^AUTH[ =](.*)$/.exec(capability);

      if (auth) {
        const methods = (auth[1] ?? '').split(/\s+/).filter(Boolean);
        this.capabilities.auth = [...new Set([...(this.capabilities.auth ?? []), ...methods])];
      } else if (capability.startsWith('SIZE ')) {
        const size = parseInt(capability.substring(5).trim(), 10);
        if (!isNaN(size) && size > 0) {
          this.capabilities.size = size;
        }
      } else if (capability === 'STARTTLS') {
        this.capabilities.starttls = true;
      } else if (capability === '8BITMIME') {
        this.capabilities['8bitmime'] = true;
      } else if (capability === 'PIPELINING') {
        this.capabilities.pipelining = true;
      } else if (capability === 'ENHANCEDSTATUSCODES') {
        this.capabilities.enhancedStatusCodes = true;
      } else if (capability === 'SMTPUTF8') {
        this.capabilities.smtputf8 = true;
      }
    }
  }

  public sendCommand(command: string, options: CommandOptions = {}): Promise<string> {
    if (/[\r\n]/.test(command)) {
      return Promise.reject(
        new MailerError('SMTP commands must not contain line breaks', ErrorCodes.INVALID_CONFIG),
      );
    }
    let logCommand = command;
    if (options.sensitive) logCommand = '***';
    else if (command.split(' ')[0]?.toUpperCase() === 'AUTH') logCommand = 'AUTH ***';
    return this.enqueueCommand(command, logCommand);
  }

  /** Sends the message content after a 354 reply: CRLF line endings, dot-stuffing and terminator. */
  public sendMessageData(data: string): Promise<string> {
    const body = data.replace(/\r\n|\r|\n/g, '\r\n').replace(/^\./gm, '..');
    const terminator = body.endsWith('\r\n') ? '.' : '\r\n.';
    return this.enqueueCommand(body + terminator, 'DATA (message body omitted)');
  }

  private enqueueCommand(command: string, logCommand: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.destroyed || !this.socket) {
        reject(new MailerError('Connection destroyed', ErrorCodes.CONNECTION_FAILED));
        return;
      }

      this.commandQueue.push({
        command,
        logCommand,
        callback: (error, response) => {
          if (error) reject(error);
          else resolve(response ?? '');
        },
      });

      this.processCommandQueue();
    });
  }

  private processCommandQueue(): void {
    const socket = this.socket;
    if (this.currentCommand || !socket) return;

    const next = this.commandQueue.shift();
    if (!next) {
      // Idle: do not keep the process alive just for an open SMTP session.
      socket.unref();
      return;
    }

    socket.ref();
    this.currentCommand = next;
    this.emit('command', next.logCommand);

    socket.write(`${next.command}\r\n`, 'utf-8', (error) => {
      if (error) this.onError(error);
    });
  }

  public async upgradeToTLS(): Promise<void> {
    if (!this.capabilities.starttls || this.options.secure) {
      throw new MailerError('STARTTLS not supported or already using TLS', ErrorCodes.TLS_FAILED);
    }

    await this.sendCommand('STARTTLS');

    const plain = this.socket;
    if (!plain || this.destroyed) {
      throw new MailerError('No socket available', ErrorCodes.CONNECTION_FAILED);
    }

    // RFC 3207: discard anything buffered before the handshake and forget
    // what the server said in plain text.
    this.detachSocket(plain);
    this.dataBuffer = '';
    this.responseLines = [];
    this.decoder = new StringDecoder('utf8');
    this.capabilities = {};

    await new Promise<void>((resolve, reject) => {
      const tlsSocket = tlsConnect({ ...this.tlsOptions(), socket: plain });
      this.socket = tlsSocket;
      let settled = false;

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        const tlsError = new MailerError(
          `TLS upgrade failed: ${error.message}`,
          ErrorCodes.TLS_FAILED,
          undefined,
          undefined,
          'Check the server certificate, or trust its CA with tls.ca',
        );
        this.abort(tlsError, false);
        reject(tlsError);
      };

      tlsSocket.once('error', fail);
      tlsSocket.once('close', () => fail(new Error('connection closed during the TLS handshake')));
      tlsSocket.once('secureConnect', () => {
        if (settled) return;
        settled = true;
        tlsSocket.removeListener('error', fail);
        this.attachSocket(tlsSocket);
        resolve();
      });
    });

    await this.sendEHLO();
  }

  public getCapabilities(): SMTPCapabilities {
    return { ...this.capabilities };
  }

  public getState(): SMTPState {
    return this.state;
  }

  public isSecure(): boolean {
    return this.socket instanceof TLSSocket;
  }

  /** Sends QUIT (best effort) and closes the socket. */
  public async quit(): Promise<void> {
    if (this.destroyed || this.state === SMTPState.CLOSED || this.state === SMTPState.CLOSING) {
      this.close();
      return;
    }

    this.state = SMTPState.CLOSING;
    try {
      await this.sendCommand('QUIT');
    } catch {
      // The connection is going away either way.
    }
    this.close();
  }

  /** Closes the socket immediately; pending commands are rejected. */
  public close(): void {
    this.abort(new MailerError('Connection closed', ErrorCodes.CONNECTION_FAILED), false);
  }
}
