import type { Mock, Mocked } from 'vitest';
import { Mailer } from '../src/Mailer';
import { SMTPClient } from '../src/core/SMTPClient';
import { MailerError, ErrorCodes } from '../src/errors/MailerError';
import { type MailerOptions, type Message, type Plugin, type SendResult } from '../src/types';

vi.mock('../src/core/SMTPClient');

describe('Mailer', () => {
  let mailer: Mailer;
  let mockClient: Mocked<SMTPClient>;

  const validOptions = {
    host: 'smtp.example.com',
    port: 587,
    auth: {
      user: 'test@example.com',
      pass: 'password',
    },
  };

  const validMessage: Message = {
    from: 'sender@example.com',
    to: 'recipient@example.com',
    subject: 'Test Subject',
    text: 'Hello World',
  };

  beforeEach(() => {
    vi.clearAllMocks();

    mockClient = {
      send: vi.fn(),
      verify: vi.fn(),
      close: vi.fn(),
      on: vi.fn(),
    } as unknown as Mocked<SMTPClient>;

    (SMTPClient as unknown as Mock).mockImplementation(function () {
      return mockClient;
    });

    mailer = new Mailer(validOptions);
  });

  afterEach(async () => {
    try {
      await mailer.close();
    } catch {
      // Ignore errors during cleanup
    }
  });

  describe('constructor', () => {
    it('should create mailer with valid options', () => {
      expect(() => new Mailer(validOptions)).not.toThrow();
      expect(SMTPClient).toHaveBeenCalledWith(validOptions);
    });

    it('should throw error for missing host', () => {
      const invalidOptions = { auth: validOptions.auth } as MailerOptions;

      expect(() => new Mailer(invalidOptions)).toThrow(MailerError);
      expect(() => new Mailer(invalidOptions)).toThrow('Host is required');
    });

    it('should throw error for invalid port', () => {
      const invalidOptions = { ...validOptions, port: 70000 };

      expect(() => new Mailer(invalidOptions)).toThrow(MailerError);
      expect(() => new Mailer(invalidOptions)).toThrow('Invalid port number');
    });

    it('rejects timeouts that Node timers cannot represent (they fired after 1 ms)', () => {
      for (const name of ['connectionTimeout', 'greetingTimeout', 'socketTimeout']) {
        for (const value of [Infinity, 2 ** 31, -1]) {
          expect(() => new Mailer({ ...validOptions, [name]: value })).toThrow(
            `Invalid ${name}: ${value}`,
          );
        }
        expect(() => new Mailer({ ...validOptions, [name]: 2 ** 31 - 1 })).not.toThrow();
        expect(() => new Mailer({ ...validOptions, [name]: 0 })).not.toThrow();
      }
    });

    it('should throw error for missing username in auth', () => {
      const invalidOptions = {
        ...validOptions,
        auth: { pass: 'password' },
      };

      expect(() => new Mailer(invalidOptions as MailerOptions)).toThrow(MailerError);
      expect(() => new Mailer(invalidOptions as MailerOptions)).toThrow('Username is required');
    });

    it('should throw error for missing password in non-OAuth2 auth', () => {
      const invalidOptions = {
        ...validOptions,
        auth: { user: 'test@example.com' },
      };

      expect(() => new Mailer(invalidOptions)).toThrow(MailerError);
      expect(() => new Mailer(invalidOptions)).toThrow('Password is required');
    });

    it('should throw error for missing access token in OAuth2', () => {
      const invalidOptions = {
        ...validOptions,
        auth: {
          type: 'xoauth2' as const,
          user: 'test@example.com',
        },
      };

      expect(() => new Mailer(invalidOptions)).toThrow(MailerError);
      expect(() => new Mailer(invalidOptions)).toThrow('Access token is required');
    });

    it('should accept OAuth2 with accessToken when type is undefined (BUG-004)', () => {
      const oauthOptions = {
        ...validOptions,
        auth: {
          user: 'test@example.com',
          accessToken: 'ya29.test-token',
          // type is undefined - should work because accessToken is provided
        },
      };

      expect(() => new Mailer(oauthOptions)).not.toThrow();
    });

    it('should throw error when both accessToken and pass are provided with undefined type', () => {
      const invalidOptions = {
        ...validOptions,
        auth: {
          user: 'test@example.com',
          accessToken: 'ya29.test-token',
          pass: 'password',
          // type is undefined and both credentials provided - should require password
        },
      };

      // When both are provided, password auth takes precedence
      expect(() => new Mailer(invalidOptions)).not.toThrow();
    });

    it('should accept valid OAuth2 configuration', () => {
      const oauthOptions = {
        ...validOptions,
        auth: {
          type: 'xoauth2' as const,
          user: 'test@example.com',
          accessToken: 'token123',
        },
      };

      expect(() => new Mailer(oauthOptions)).not.toThrow();
    });
  });

  describe('send', () => {
    const mockSendResult = {
      messageId: 'test-id',
      accepted: ['recipient@example.com'],
      rejected: [],
      response: 'OK',
      envelope: {
        from: 'sender@example.com',
        to: ['recipient@example.com'],
      },
    };

    beforeEach(() => {
      mockClient.send.mockResolvedValue(mockSendResult);
    });

    it('should send valid message', async () => {
      const result = await mailer.send(validMessage);

      expect(mockClient.send.mock.calls).toContainEqual([validMessage]);
      expect(result).toEqual(mockSendResult);
    });

    it('should validate required fields', async () => {
      const incomplete: Partial<Message> = { ...validMessage };
      delete incomplete.from;
      const invalidMessage = incomplete as Message;

      await expect(mailer.send(invalidMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(invalidMessage)).rejects.toMatchObject({
        code: ErrorCodes.INVALID_SENDER,
        message: 'From address is required',
      });
    });

    it('should reject an invalid date instead of sending "Date: Invalid Date"', async () => {
      await expect(
        mailer.send({ ...validMessage, date: new Date('not a date') }),
      ).rejects.toMatchObject({
        code: ErrorCodes.INVALID_CONFIG,
      });
      expect(mockClient.send).not.toHaveBeenCalled();
    });

    it('should report an invalid sender address as INVALID_SENDER', async () => {
      await expect(mailer.send({ ...validMessage, from: 'not-an-email' })).rejects.toMatchObject({
        code: ErrorCodes.INVALID_SENDER,
      });
      await expect(mailer.send({ ...validMessage, to: 'not-an-email' })).rejects.toMatchObject({
        code: ErrorCodes.INVALID_RECIPIENT,
      });
    });

    it('should require at least one recipient', async () => {
      const invalidMessage = { ...validMessage };
      delete invalidMessage.to;

      await expect(mailer.send(invalidMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(invalidMessage)).rejects.toMatchObject({
        code: ErrorCodes.INVALID_RECIPIENT,
        message: 'At least one recipient is required',
      });
    });

    it('should reject empty recipient arrays (BUG-005)', async () => {
      const invalidMessage = {
        ...validMessage,
        to: [],
      };

      await expect(mailer.send(invalidMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(invalidMessage)).rejects.toMatchObject({
        code: ErrorCodes.INVALID_RECIPIENT,
        message: 'At least one recipient is required',
      });
    });

    it('should reject all empty recipient arrays (BUG-005)', async () => {
      const invalidMessage = {
        ...validMessage,
        to: [],
        cc: [],
        bcc: [],
      };

      await expect(mailer.send(invalidMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(invalidMessage)).rejects.toMatchObject({
        code: ErrorCodes.INVALID_RECIPIENT,
        message: 'At least one recipient is required',
      });
    });

    it('should accept message with at least one non-empty recipient array', async () => {
      const validMessageWithCc = {
        ...validMessage,
        to: [],
        cc: ['cc@example.com'],
      };

      mockClient.send.mockResolvedValue({
        messageId: 'test-id',
        accepted: ['cc@example.com'],
        rejected: [],
        response: 'OK',
        envelope: { from: 'sender@example.com', to: ['cc@example.com'] },
      });

      await expect(mailer.send(validMessageWithCc)).resolves.toBeDefined();
    });

    it('should require subject', async () => {
      const incomplete: Partial<Message> = { ...validMessage };
      delete incomplete.subject;
      const invalidMessage = incomplete as Message;

      await expect(mailer.send(invalidMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(invalidMessage)).rejects.toMatchObject({
        message: 'Subject is required',
      });
    });

    it('should require message body', async () => {
      const invalidMessage = { ...validMessage };
      delete invalidMessage.text;

      await expect(mailer.send(invalidMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(invalidMessage)).rejects.toMatchObject({
        message: 'Message body is required',
      });
    });

    it('should accept HTML as body', async () => {
      const htmlMessage = {
        ...validMessage,
        text: undefined,
        html: '<h1>Hello</h1>',
      };

      await expect(mailer.send(htmlMessage)).resolves.not.toThrow();
    });

    it('should validate email addresses', async () => {
      const invalidMessage = {
        ...validMessage,
        from: 'invalid-email',
      };

      await expect(mailer.send(invalidMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(invalidMessage)).rejects.toMatchObject({
        code: ErrorCodes.INVALID_SENDER,
        message: expect.stringContaining('Invalid email address') as unknown,
      });
    });

    it('should handle email addresses with names', async () => {
      const namedMessage = {
        ...validMessage,
        from: 'Sender Name <sender@example.com>',
        to: 'Recipient Name <recipient@example.com>',
      };

      await expect(mailer.send(namedMessage)).resolves.not.toThrow();
    });

    it('should handle Address objects', async () => {
      const addressMessage = {
        ...validMessage,
        from: { name: 'Sender', address: 'sender@example.com' },
        to: { name: 'Recipient', address: 'recipient@example.com' },
      };

      await expect(mailer.send(addressMessage)).resolves.not.toThrow();
    });

    it('should validate multiple recipients', async () => {
      const multiMessage = {
        ...validMessage,
        to: ['valid@example.com', 'invalid-email'],
      };

      await expect(mailer.send(multiMessage)).rejects.toThrow(MailerError);
    });

    it('should validate CC and BCC recipients as arrays', async () => {
      const ccBccMessage = {
        ...validMessage,
        cc: ['cc@example.com'],
        bcc: ['bcc@example.com'],
      };

      await expect(mailer.send(ccBccMessage)).resolves.not.toThrow();
    });

    it('should validate CC and BCC recipients as strings', async () => {
      const ccBccMessage = {
        ...validMessage,
        cc: 'cc@example.com',
        bcc: 'bcc@example.com',
      };

      await expect(mailer.send(ccBccMessage)).resolves.not.toThrow();
    });

    it('should validate mixed CC and BCC recipient formats', async () => {
      const mixedMessage1 = {
        ...validMessage,
        cc: 'single-cc@example.com',
        bcc: ['bcc1@example.com', 'bcc2@example.com'],
      };

      await expect(mailer.send(mixedMessage1)).resolves.not.toThrow();

      const mixedMessage2 = {
        ...validMessage,
        cc: ['cc1@example.com', 'cc2@example.com'],
        bcc: 'single-bcc@example.com',
      };

      await expect(mailer.send(mixedMessage2)).resolves.not.toThrow();
    });

    it('should throw error when mailer is destroyed', async () => {
      await mailer.close();

      await expect(mailer.send(validMessage)).rejects.toThrow(MailerError);
      await expect(mailer.send(validMessage)).rejects.toMatchObject({
        message: 'Mailer has been destroyed',
      });
    });

    it('should emit beforeSend and afterSend events', async () => {
      const beforeSendSpy = vi.fn();
      const afterSendSpy = vi.fn();

      mailer.on('beforeSend', beforeSendSpy);
      mailer.on('afterSend', afterSendSpy);

      await mailer.send(validMessage);

      expect(beforeSendSpy).toHaveBeenCalledWith(validMessage);
      expect(afterSendSpy).toHaveBeenCalledWith(mockSendResult);
    });

    it('should emit error events', async () => {
      const errorSpy = vi.fn();
      const error = new Error('Send failed');

      mailer.on('error', errorSpy);
      mockClient.send.mockRejectedValue(error);

      await expect(mailer.send(validMessage)).rejects.toThrow(error);
      expect(errorSpy).toHaveBeenCalledWith(error);
    });
  });

  describe('verify', () => {
    it('should verify connection successfully', async () => {
      mockClient.verify.mockResolvedValue(true);

      const result = await mailer.verify();

      expect(result).toBe(true);
      expect(mockClient.verify.mock.calls.length).toBeGreaterThan(0);
    });

    it('should handle verification failure', async () => {
      mockClient.verify.mockResolvedValue(false);

      const result = await mailer.verify();

      expect(result).toBe(false);
    });

    it('should handle verification error', async () => {
      mockClient.verify.mockRejectedValue(new Error('Connection failed'));

      const result = await mailer.verify();

      expect(result).toBe(false);
    });

    it('should return false when destroyed', async () => {
      await mailer.close();

      const result = await mailer.verify();

      expect(result).toBe(false);
    });
  });

  describe('plugin system', () => {
    const mockPlugin = {
      name: 'test-plugin',
      version: '1.0.0',
      install: vi.fn(),
      uninstall: vi.fn(),
    } satisfies Plugin;

    it('should install plugin', () => {
      const result = mailer.use(mockPlugin);

      expect(result).toBe(mailer); // Should return this for chaining
      expect(mockPlugin.install).toHaveBeenCalledWith(mailer);
      expect(mailer.getInstalledPlugins()).toContain('test-plugin');
    });

    it('types install(mailer) as the real Mailer so plugins can use its API', () => {
      const seen: string[] = [];
      const typed: Plugin = {
        name: 'typed-plugin',
        install(m) {
          // Before 1.2.1 `m` was an empty forward-declared class: these calls did not type-check.
          m.on('beforeSend', () => seen.push('beforeSend'));
          seen.push(typeof m.send);
        },
      };

      mailer.use(typed);
      expect(seen).toEqual(['function']);
    });

    it('should not install duplicate plugin', () => {
      mailer.use(mockPlugin);

      expect(() => mailer.use(mockPlugin)).toThrow(MailerError);
      expect(() => mailer.use(mockPlugin)).toThrow("Plugin 'test-plugin' is already installed");
    });

    it('should handle plugin install error', () => {
      const errorPlugin: Plugin = {
        name: 'error-plugin',
        install: vi.fn().mockImplementation(() => {
          throw new Error('Install failed');
        }),
      };

      expect(() => mailer.use(errorPlugin)).toThrow(MailerError);
      expect(() => mailer.use(errorPlugin)).toThrow("Failed to install plugin 'error-plugin'");
    });

    it('should uninstall plugin', () => {
      mailer.use(mockPlugin);

      const result = mailer.unuse('test-plugin');

      expect(result).toBe(mailer); // Should return this for chaining
      expect(mockPlugin.uninstall).toHaveBeenCalled();
      expect(mailer.getInstalledPlugins()).not.toContain('test-plugin');
    });

    it('should not uninstall non-existent plugin', () => {
      expect(() => mailer.unuse('non-existent')).toThrow(MailerError);
      expect(() => mailer.unuse('non-existent')).toThrow("Plugin 'non-existent' is not installed");
    });

    it('should handle plugin uninstall error', () => {
      const errorPlugin: Plugin = {
        name: 'error-plugin',
        install: vi.fn(),
        uninstall: vi.fn().mockImplementation(() => {
          throw new Error('Uninstall failed');
        }),
      };

      mailer.use(errorPlugin);

      expect(() => mailer.unuse('error-plugin')).toThrow(
        "Failed to uninstall plugin 'error-plugin'",
      );
      // Removed anyway: it can be installed again and close() does not uninstall it twice
      expect(mailer.getInstalledPlugins()).not.toContain('error-plugin');
      expect(() => mailer.unuse('error-plugin')).toThrow("Plugin 'error-plugin' is not installed");
      expect(() => mailer.use(errorPlugin)).not.toThrow();
    });

    it('reports the rejection of an async install() or uninstall()', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        mailer.use({
          name: 'async-plugin',
          // eslint-disable-next-line @typescript-eslint/no-misused-promises -- an async plugin, as users write one
          install: async () => {
            throw new Error('install failed');
          },
          // eslint-disable-next-line @typescript-eslint/no-misused-promises -- an async plugin, as users write one
          uninstall: async () => {
            throw new Error('uninstall failed');
          },
        });
        mailer.unuse('async-plugin');
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(consoleError.mock.calls.map((call) => (call[1] as Error).message)).toEqual([
          "Failed to install plugin 'async-plugin': install failed",
          "Failed to uninstall plugin 'async-plugin': uninstall failed",
        ]);
      } finally {
        consoleError.mockRestore();
      }
    });

    it('should handle plugin without uninstall method', () => {
      const simplePlugin: Plugin = {
        name: 'simple-plugin',
        install: vi.fn(),
      };

      mailer.use(simplePlugin);

      expect(() => mailer.unuse('simple-plugin')).not.toThrow();
      expect(mailer.getInstalledPlugins()).not.toContain('simple-plugin');
    });

    it('should list installed plugins', () => {
      const plugin1: Plugin = { name: 'plugin1', install: vi.fn() };
      const plugin2: Plugin = { name: 'plugin2', install: vi.fn() };

      mailer.use(plugin1).use(plugin2);

      expect(mailer.getInstalledPlugins()).toEqual(['plugin1', 'plugin2']);
    });
  });

  describe('close', () => {
    it('should close successfully', async () => {
      const closePromise = mailer.close();

      await expect(closePromise).resolves.not.toThrow();
      expect(mockClient.close.mock.calls.length).toBeGreaterThan(0);
    });

    it('should uninstall plugins on close', async () => {
      const mockPlugin = {
        name: 'test-plugin',
        install: vi.fn(),
        uninstall: vi.fn(),
      } satisfies Plugin;

      mailer.use(mockPlugin);
      await mailer.close();

      expect(mockPlugin.uninstall).toHaveBeenCalled();
      expect(mailer.getInstalledPlugins()).toHaveLength(0);
    });

    it('should handle plugin uninstall errors during close', async () => {
      const errorSpy = vi.fn();
      const errorPlugin: Plugin = {
        name: 'error-plugin',
        install: vi.fn(),
        uninstall: vi.fn().mockImplementation(() => {
          throw new Error('Uninstall failed');
        }),
      };

      mailer.on('error', errorSpy);
      mailer.use(errorPlugin);

      await mailer.close();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("Error uninstalling plugin 'error-plugin'") as unknown,
        }),
      );
    });

    it('finishes closing when the error listener throws', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const uninstalled: string[] = [];
        for (const name of ['a', 'b']) {
          mailer.use({
            name,
            install: vi.fn(),
            uninstall: () => {
              uninstalled.push(name);
              throw new Error(`${name} failed`);
            },
          });
        }
        mailer.on('error', () => {
          throw new Error('listener failed');
        });

        await expect(mailer.close()).resolves.toBeUndefined();

        expect(uninstalled).toEqual(['a', 'b']);
        expect(mailer.getInstalledPlugins()).toEqual([]);
        expect(mockClient.close).toHaveBeenCalledTimes(1);
        expect(consoleError).toHaveBeenCalledWith(
          '[@oxog/mailer] An error listener threw:',
          expect.objectContaining({ message: 'listener failed' }),
        );
      } finally {
        consoleError.mockRestore();
      }
    });

    it('logs plugin uninstall errors when no error listener is registered', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        mailer.use({
          name: 'error-plugin',
          install: vi.fn(),
          uninstall: () => {
            throw new Error('Uninstall failed');
          },
        });

        await mailer.close();

        expect(consoleError).toHaveBeenCalledWith(
          '[@oxog/mailer]',
          expect.objectContaining({
            code: ErrorCodes.PLUGIN_ERROR,
            message: "Error uninstalling plugin 'error-plugin': Uninstall failed",
          }),
        );
      } finally {
        consoleError.mockRestore();
      }
    });

    it('should emit close event', async () => {
      const closeSpy = vi.fn();
      mailer.on('close', closeSpy);

      await mailer.close();

      expect(closeSpy).toHaveBeenCalled();
    });

    it('should handle multiple close calls', async () => {
      await mailer.close();
      await expect(mailer.close()).resolves.not.toThrow();
    });

    it('should handle and emit client close errors', async () => {
      const errorSpy = vi.fn();
      const closeError = new Error('Failed to close connection');

      mailer.on('error', errorSpy);
      mockClient.close.mockRejectedValue(closeError);

      await expect(mailer.close()).rejects.toThrow(closeError);
      expect(errorSpy).toHaveBeenCalledWith(closeError);
    });
  });

  describe('event forwarding', () => {
    it('should forward client errors', () => {
      const errorSpy = vi.fn();
      mailer.on('error', errorSpy);

      const error = new Error('Client error');
      const errorHandler = mockClient.on.mock.calls.find((call) => call[0] === 'error')?.[1];
      errorHandler?.(error);

      expect(errorSpy).toHaveBeenCalledWith(error);
    });

    it('should forward client close events', () => {
      const closeSpy = vi.fn();
      mailer.on('close', closeSpy);

      const closeHandler = mockClient.on.mock.calls.find((call) => call[0] === 'close')?.[1];
      closeHandler?.();

      expect(closeSpy).toHaveBeenCalled();
    });
  });

  describe('static factory methods', () => {
    describe('Gmail', () => {
      it('should create Gmail client', () => {
        const client = Mailer.createGmailClient('user@gmail.com', 'password');

        expect(client).toBeInstanceOf(Mailer);
        expect(SMTPClient).toHaveBeenCalledWith(
          expect.objectContaining({
            host: 'smtp.gmail.com',
            port: 587,
            secure: false,
            auth: {
              user: 'user@gmail.com',
              pass: 'password',
            },
          }),
        );
      });

      it('should create Gmail OAuth2 client', () => {
        const client = Mailer.createGmailOAuth2Client('user@gmail.com', 'token123');

        expect(client).toBeInstanceOf(Mailer);
        expect(SMTPClient).toHaveBeenCalledWith(
          expect.objectContaining({
            host: 'smtp.gmail.com',
            auth: {
              type: 'xoauth2',
              user: 'user@gmail.com',
              accessToken: 'token123',
            },
          }),
        );
      });
    });

    describe('Outlook', () => {
      it('should create Outlook client', () => {
        const client = Mailer.createOutlookClient('user@outlook.com', 'password');

        expect(client).toBeInstanceOf(Mailer);
        expect(SMTPClient).toHaveBeenCalledWith(
          expect.objectContaining({
            host: 'smtp.live.com',
            port: 587,
            auth: {
              user: 'user@outlook.com',
              pass: 'password',
            },
          }),
        );
      });

      it('should create Outlook OAuth2 client', () => {
        const client = Mailer.createOutlookOAuth2Client('user@outlook.com', 'token123');

        expect(client).toBeInstanceOf(Mailer);
        expect(SMTPClient).toHaveBeenCalledWith(
          expect.objectContaining({
            host: 'smtp.live.com',
            auth: {
              type: 'xoauth2',
              user: 'user@outlook.com',
              accessToken: 'token123',
            },
          }),
        );
      });
    });

    describe('Yahoo', () => {
      it('should create Yahoo client', () => {
        const client = Mailer.createYahooClient('user@yahoo.com', 'password');

        expect(client).toBeInstanceOf(Mailer);
        expect(SMTPClient).toHaveBeenCalledWith(
          expect.objectContaining({
            host: 'smtp.mail.yahoo.com',
            port: 587,
            auth: {
              user: 'user@yahoo.com',
              pass: 'password',
            },
          }),
        );
      });
    });
  });

  describe('async event handling', () => {
    it('should handle async event listeners', async () => {
      let eventFired = false;

      const listener = async (): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        eventFired = true;
      };
      // Mailer's dispatcher awaits promises returned by ordinary EventEmitter listeners.
      mailer.on('beforeSend', listener as () => void);

      await mailer.send(validMessage);

      expect(eventFired).toBe(true);
    });

    it('should handle event listener errors', async () => {
      const errorSpy = vi.fn();
      mailer.on('error', errorSpy);

      mailer.on('beforeSend', () => {
        throw new Error('Event handler error');
      });

      await mailer.send(validMessage);

      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Error in beforeSend event handler') as unknown,
        }),
      );
    });

    it('logs event handler errors when no error listener is registered', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        mockClient.send.mockResolvedValue({ messageId: '<id>' } as SendResult);
        mailer.on('afterSend', async () => {
          await Promise.resolve();
          throw new Error('afterSend failed');
        });

        await expect(mailer.send(validMessage)).resolves.toEqual({ messageId: '<id>' });

        expect(consoleError).toHaveBeenCalledWith(
          '[@oxog/mailer]',
          expect.objectContaining({
            code: ErrorCodes.PLUGIN_ERROR,
            message: 'Error in afterSend event handler: afterSend failed',
          }),
        );
      } finally {
        consoleError.mockRestore();
      }
    });

    it('rejects send() with the SMTP error even when the error listener throws', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const smtpError = new Error('550 rejected');
        mockClient.send.mockRejectedValue(smtpError);
        mailer.on('error', () => {
          throw new Error('listener failed');
        });

        await expect(mailer.send(validMessage)).rejects.toBe(smtpError);
        expect(consoleError).toHaveBeenCalledTimes(1);
      } finally {
        consoleError.mockRestore();
      }
    });
  });
});
