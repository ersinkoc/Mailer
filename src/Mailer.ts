import { EventEmitter } from 'events';
import { SMTPClient } from './core/SMTPClient';
import { type MailerOptions, type Message, type SendResult, type Plugin } from './types';
import { MailerError, ErrorCodes } from './errors/MailerError';
import { parseAddress } from './utils/mime';

/** The longest delay Node.js timers support (about 24.8 days). */
const MAX_TIMEOUT = 2 ** 31 - 1;

export class Mailer extends EventEmitter {
  private client: SMTPClient;
  private plugins: Map<string, Plugin> = new Map();
  private destroyed = false;

  constructor(options: MailerOptions) {
    super();

    this.validateOptions(options);
    this.client = new SMTPClient(options);
    this.setupEventForwarding();
  }

  private validateOptions(options: MailerOptions): void {
    if (!options.host) {
      throw new MailerError(
        'Host is required',
        ErrorCodes.INVALID_CONFIG,
        undefined,
        undefined,
        'Provide a valid SMTP host in options.host',
      );
    }

    if (options.port && (options.port < 1 || options.port > 65535)) {
      throw new MailerError(
        'Invalid port number',
        ErrorCodes.INVALID_CONFIG,
        undefined,
        undefined,
        'Port must be between 1 and 65535',
      );
    }

    // Node runs a timer longer than 2^31-1 ms (e.g. Infinity) after 1 ms and rejects
    // negative socket timeouts, so such a value would make every send fail.
    for (const name of ['connectionTimeout', 'greetingTimeout', 'socketTimeout'] as const) {
      const value = options[name];
      if (typeof value === 'number' && (value < 0 || value > MAX_TIMEOUT)) {
        throw new MailerError(
          `Invalid ${name}: ${value}`,
          ErrorCodes.INVALID_CONFIG,
          undefined,
          undefined,
          `${name} must be between 0 (default) and ${MAX_TIMEOUT} ms`,
        );
      }
    }

    if (options.auth) {
      if (!options.auth.user) {
        throw new MailerError(
          'Username is required when auth is specified',
          ErrorCodes.INVALID_CONFIG,
          undefined,
          undefined,
          'Provide auth.user in options',
        );
      }

      // BUG-004 fix: Handle undefined type by checking what credentials are provided
      const hasAccessToken = !!options.auth.accessToken;
      const hasPassword = !!options.auth.pass;
      const authType = options.auth.type;

      if (authType === 'xoauth2' || (!authType && hasAccessToken && !hasPassword)) {
        // XOAUTH2 auth or type is undefined but only accessToken is provided
        if (!hasAccessToken) {
          throw new MailerError(
            'Access token is required for XOAUTH2',
            ErrorCodes.INVALID_CONFIG,
            undefined,
            undefined,
            'Provide auth.accessToken for XOAUTH2',
          );
        }
      } else if (!hasPassword) {
        // For all other auth types (plain, login, cram-md5) or undefined with password
        throw new MailerError(
          'Password is required for non-XOAUTH2 authentication',
          ErrorCodes.INVALID_CONFIG,
          undefined,
          undefined,
          'Provide auth.pass in options',
        );
      }
    }
  }

  private setupEventForwarding(): void {
    // Re-emit only when someone listens: an unhandled 'error' event would
    // crash the process for a failure that is already reported elsewhere.
    this.client.on('error', (error) => {
      this.emitError(error);
    });

    this.client.on('close', () => {
      this.emit('close');
    });
  }

  public async send(message: Message): Promise<SendResult> {
    if (this.destroyed) {
      throw new MailerError('Mailer has been destroyed', ErrorCodes.INVALID_CONFIG);
    }

    this.validateMessage(message);

    // Emit beforeSend event for plugins
    await this.emitAsync('beforeSend', message);

    try {
      const result = await this.client.send(message);

      // Emit afterSend event for plugins
      await this.emitAsync('afterSend', result);

      return result;
    } catch (error) {
      this.emitError(error);
      throw error;
    }
  }

  /**
   * Emits `error` when someone listens. Without a listener, errors the caller also receives
   * (a rejected send or close) stay silent; `unheard: 'log'` marks errors nobody waits for
   * (user callbacks), which are then logged with console.error instead of being lost.
   */
  private emitError(error: unknown, unheard: 'silent' | 'log' = 'silent'): void {
    if (this.listenerCount('error') === 0) {
      if (unheard === 'log') console.error('[@oxog/mailer]', error);
      return;
    }
    try {
      this.emit('error', error);
    } catch (listenerError) {
      // A throwing error listener never replaces the original error or stops the caller's work.
      console.error('[@oxog/mailer] An error listener threw:', listenerError);
    }
  }

  /** Reports the rejection of a promise a plugin's install()/uninstall() returned (not awaited). */
  private reportPluginRejection(result: unknown, message: string): void {
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      (result as PromiseLike<unknown>).then(undefined, (error: unknown) => {
        this.emitError(
          new MailerError(
            `${message}: ${error instanceof Error ? error.message : String(error)}`,
            ErrorCodes.PLUGIN_ERROR,
          ),
          'log',
        );
      });
    }
  }

  private validateMessage(message: Message): void {
    if (!message.from) {
      throw new MailerError(
        'From address is required',
        ErrorCodes.INVALID_SENDER,
        undefined,
        undefined,
        'Provide message.from',
      );
    }

    // BUG-005 fix: Check for empty arrays as well as falsy values
    const hasTo = message.to && (Array.isArray(message.to) ? message.to.length > 0 : true);
    const hasCc = message.cc && (Array.isArray(message.cc) ? message.cc.length > 0 : true);
    const hasBcc = message.bcc && (Array.isArray(message.bcc) ? message.bcc.length > 0 : true);

    if (!hasTo && !hasCc && !hasBcc) {
      throw new MailerError(
        'At least one recipient is required',
        ErrorCodes.INVALID_RECIPIENT,
        undefined,
        undefined,
        'Provide at least one of: to, cc, or bcc',
      );
    }

    if (!message.subject) {
      throw new MailerError(
        'Subject is required',
        ErrorCodes.INVALID_CONFIG,
        undefined,
        undefined,
        'Provide message.subject',
      );
    }

    if (!message.text && !message.html) {
      throw new MailerError(
        'Message body is required',
        ErrorCodes.INVALID_CONFIG,
        undefined,
        undefined,
        'Provide either message.text or message.html',
      );
    }

    if (
      message.date !== undefined &&
      (!(message.date instanceof Date) || Number.isNaN(message.date.getTime()))
    ) {
      throw new MailerError(
        'Invalid message.date: it must be a valid Date',
        ErrorCodes.INVALID_CONFIG,
        undefined,
        undefined,
        'Pass a valid Date, or omit message.date to use the current time',
      );
    }

    // Validate email addresses
    this.validateAddresses('from', [message.from]);

    if (message.to) {
      const toArray = Array.isArray(message.to) ? message.to : [message.to];
      this.validateAddresses('to', toArray);
    }

    if (message.cc) {
      const ccArray = Array.isArray(message.cc) ? message.cc : [message.cc];
      this.validateAddresses('cc', ccArray);
    }

    if (message.bcc) {
      const bccArray = Array.isArray(message.bcc) ? message.bcc : [message.bcc];
      this.validateAddresses('bcc', bccArray);
    }
  }

  private validateAddresses(
    field: string,
    addresses: Array<string | { name?: string; address: string }>,
  ): void {
    const emailRegex = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

    for (const addr of addresses) {
      const email = typeof addr === 'string' ? this.extractEmail(addr) : addr.address;
      const text = typeof addr === 'string' ? addr : `${addr.name ?? ''}${addr.address}`;

      if (typeof email !== 'string' || !emailRegex.test(email) || /[\r\n]/.test(text)) {
        throw new MailerError(
          `Invalid email address in ${field}: ${email}`,
          field === 'from' ? ErrorCodes.INVALID_SENDER : ErrorCodes.INVALID_RECIPIENT,
          undefined,
          undefined,
          'Provide valid email addresses',
        );
      }
    }
  }

  /** The address the message is actually sent to (the last `<...>`, not the first). */
  private extractEmail(addr: string): string {
    return parseAddress(addr).address;
  }

  public async verify(): Promise<boolean> {
    if (this.destroyed) {
      return false;
    }

    try {
      return await this.client.verify();
    } catch {
      return false;
    }
  }

  public use(plugin: Plugin): this {
    if (this.plugins.has(plugin.name)) {
      throw new MailerError(
        `Plugin '${plugin.name}' is already installed`,
        ErrorCodes.PLUGIN_ERROR,
        undefined,
        undefined,
        'Use a different plugin name or uninstall the existing plugin first',
      );
    }

    try {
      const result: unknown = plugin.install(this);
      this.plugins.set(plugin.name, plugin);
      this.reportPluginRejection(result, `Failed to install plugin '${plugin.name}'`);
      return this;
    } catch (error) {
      throw new MailerError(
        `Failed to install plugin '${plugin.name}': ${(error as Error).message}`,
        ErrorCodes.PLUGIN_ERROR,
      );
    }
  }

  public unuse(pluginName: string): this {
    const plugin = this.plugins.get(pluginName);
    if (!plugin) {
      throw new MailerError(
        `Plugin '${pluginName}' is not installed`,
        ErrorCodes.PLUGIN_ERROR,
        undefined,
        undefined,
        'Check plugin name or install the plugin first',
      );
    }

    try {
      if (plugin.uninstall) {
        const result: unknown = plugin.uninstall();
        this.reportPluginRejection(result, `Failed to uninstall plugin '${pluginName}'`);
      }
    } catch (error) {
      throw new MailerError(
        `Failed to uninstall plugin '${pluginName}': ${(error as Error).message}`,
        ErrorCodes.PLUGIN_ERROR,
      );
    } finally {
      // Removed even when uninstall() throws, so it can be installed again and close()
      // does not uninstall it a second time.
      this.plugins.delete(pluginName);
    }
    return this;
  }

  public getInstalledPlugins(): string[] {
    return Array.from(this.plugins.keys());
  }

  public async close(): Promise<void> {
    if (this.destroyed) {
      return;
    }

    try {
      // Uninstall all plugins
      for (const [name, plugin] of this.plugins) {
        try {
          if (plugin.uninstall) {
            const result: unknown = plugin.uninstall();
            this.reportPluginRejection(result, `Error uninstalling plugin '${name}'`);
          }
        } catch (error) {
          this.emitError(
            new MailerError(
              `Error uninstalling plugin '${name}': ${(error as Error).message}`,
              ErrorCodes.PLUGIN_ERROR,
            ),
            'log',
          );
        }
      }
      this.plugins.clear();

      // Close SMTP client
      await this.client.close();

      this.destroyed = true;
      this.emit('close');
    } catch (error) {
      this.emitError(error);
      throw error;
    }
  }

  private async emitAsync(event: string, ...args: unknown[]): Promise<void> {
    const listeners = this.listeners(event);

    if (listeners.length === 0) {
      return;
    }

    const promises = listeners.map(async (listener) => {
      try {
        const result: unknown = listener.apply(this, args);
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          await (result as Promise<unknown>);
        }
      } catch (error) {
        this.emitError(
          new MailerError(
            `Error in ${event} event handler: ${(error as Error).message}`,
            ErrorCodes.PLUGIN_ERROR,
          ),
          'log',
        );
      }
    });

    await Promise.allSettled(promises);
  }

  // Static factory methods for common configurations (STARTTLS is required).
  public static createGmailClient(user: string, pass: string): Mailer {
    return new Mailer({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        user,
        pass,
      },
    });
  }

  public static createOutlookClient(user: string, pass: string): Mailer {
    return new Mailer({
      host: 'smtp.live.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        user,
        pass,
      },
    });
  }

  public static createYahooClient(user: string, pass: string): Mailer {
    return new Mailer({
      host: 'smtp.mail.yahoo.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        user,
        pass,
      },
    });
  }

  // OAuth2 factory methods
  public static createGmailOAuth2Client(user: string, accessToken: string): Mailer {
    return new Mailer({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        type: 'xoauth2',
        user,
        accessToken,
      },
    });
  }

  public static createOutlookOAuth2Client(user: string, accessToken: string): Mailer {
    return new Mailer({
      host: 'smtp.live.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: {
        type: 'xoauth2',
        user,
        accessToken,
      },
    });
  }
}
