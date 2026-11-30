import { Socket } from 'net';
import { connect as connectTls, ConnectionOptions, TLSSocket } from 'tls';
import { EventEmitter } from 'events';
import { SMTPConnection, SMTPState } from '../../src/core/SMTPConnection';
import { MailerError, ErrorCodes } from '../../src/errors/MailerError';
import { SMTPCapabilities } from '../../src/types';

jest.mock('net');
jest.mock('tls');

const tlsConnect = connectTls as unknown as jest.Mock<
  jest.Mocked<Socket>,
  [options: ConnectionOptions, callback?: () => void]
>;

type MockWriteCallback = (error?: Error) => void;

function socketFixture(): jest.Mocked<Socket> {
  const socket = new EventEmitter() as jest.Mocked<Socket>;
  socket.connect = jest.fn();
  socket.write = jest
    .fn()
    .mockImplementation((_data: unknown, _encoding: unknown, callback?: MockWriteCallback) => {
      callback?.();
      return true;
    });
  socket.destroy = jest.fn();
  socket.setTimeout = jest.fn();
  return socket;
}

interface TestCommand {
  command: string;
  logCommand: string;
  callback: (error: Error | null, response?: string | null) => void;
}

interface ConnectionInternals {
  socket: Pick<Socket, 'write'> | null;
  state: SMTPState;
  capabilities: SMTPCapabilities;
  destroyed: boolean;
  commandQueue: (TestCommand | undefined)[];
  currentCommand: TestCommand | null;
  multilineResponse: boolean;
  setupSocketHandlers: () => void;
  processLine: (line: string) => void;
  processCommandQueue: () => void;
}

function internals(connection: SMTPConnection): ConnectionInternals {
  // These tests exercise defensive states that cannot occur through the public API.
  return connection as unknown as ConnectionInternals;
}

describe('SMTPConnection', () => {
  let connection: SMTPConnection;
  let mockSocket: jest.Mocked<Socket>;
  const defaultOptions = {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    connectionTimeout: 10000,
    greetingTimeout: 5000,
    socketTimeout: 60000,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.clearAllTimers();
    mockSocket = socketFixture();

    (Socket as unknown as jest.Mock).mockImplementation(() => mockSocket);
    connection = new SMTPConnection(defaultOptions);
  });

  afterEach(() => {
    connection.removeAllListeners();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  describe('connect', () => {
    it('should establish a non-secure connection', async () => {
      const connectPromise = connection.connect();

      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });

      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });

      await connectPromise;

      expect(mockSocket.connect.mock.calls).toContainEqual([587, 'smtp.example.com']);
      expect(connection.getState()).toBe(SMTPState.READY);
    });

    it('should establish a secure connection', async () => {
      const tlsMockSocket = socketFixture();
      tlsConnect.mockReturnValue(tlsMockSocket);

      const secureConnection = new SMTPConnection({ ...defaultOptions, secure: true });
      const connectPromise = secureConnection.connect();

      tlsMockSocket.emit('connect');
      process.nextTick(() => {
        tlsMockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });

      process.nextTick(() => {
        tlsMockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });

      await connectPromise;

      expect(tlsConnect).toHaveBeenCalledWith({
        host: 'smtp.example.com',
        port: 587,
        rejectUnauthorized: true,
        servername: 'smtp.example.com',
      });
      expect(secureConnection.getState()).toBe(SMTPState.READY);
    });

    it('should handle connection timeout', async () => {
      jest.useFakeTimers();

      const connectPromise = connection.connect();
      jest.advanceTimersByTime(10001);

      await expect(connectPromise).rejects.toThrow(MailerError);
      await expect(connectPromise).rejects.toMatchObject({
        code: ErrorCodes.CONNECTION_TIMEOUT,
      });

      jest.useRealTimers();
    });

    it('should handle connection error', async () => {
      // Add error handler to prevent unhandled error
      connection.on('error', () => {});

      const connectPromise = connection.connect();
      const error = new Error('Connection refused');

      // Emit error before connect to trigger connection failure
      process.nextTick(() => {
        mockSocket.emit('error', error);
      });

      await expect(connectPromise).rejects.toThrow(MailerError);
      await expect(connectPromise).rejects.toMatchObject({
        code: ErrorCodes.CONNECTION_FAILED,
      });
    });

    it('should reject if already connected', async () => {
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      await expect(connection.connect()).rejects.toThrow(MailerError);
    });
  });

  describe('EHLO/HELO handling', () => {
    it('should parse EHLO response with capabilities', async () => {
      const connectPromise = connection.connect();

      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });

      process.nextTick(() => {
        mockSocket.emit(
          'data',
          Buffer.from(
            '250-smtp.example.com\r\n' +
              '250-AUTH LOGIN PLAIN\r\n' +
              '250-SIZE 10485760\r\n' +
              '250-STARTTLS\r\n' +
              '250-8BITMIME\r\n' +
              '250-PIPELINING\r\n' +
              '250-ENHANCEDSTATUSCODES\r\n' +
              '250 SMTPUTF8\r\n',
          ),
        );
      });

      await connectPromise;

      const capabilities = connection.getCapabilities();
      expect(capabilities.auth).toEqual(['LOGIN', 'PLAIN']);
      expect(capabilities.size).toBe(10485760);
      expect(capabilities.starttls).toBe(true);
      expect(capabilities['8bitmime']).toBe(true);
      expect(capabilities.pipelining).toBe(true);
      expect(capabilities.enhancedStatusCodes).toBe(true);
      expect(capabilities.smtputf8).toBe(true);
    });

    it('should fall back to HELO if EHLO fails', async () => {
      const connectPromise = connection.connect();

      mockSocket.emit('connect');

      // Step 1: Server greeting
      await new Promise((resolve) => {
        process.nextTick(() => {
          mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
          resolve(undefined);
        });
      });

      // Step 2: EHLO fails
      await new Promise((resolve) => {
        process.nextTick(() => {
          mockSocket.emit('data', Buffer.from('502 Command not implemented\r\n'));
          resolve(undefined);
        });
      });

      // Step 3: HELO succeeds
      await new Promise((resolve) => {
        process.nextTick(() => {
          mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
          resolve(undefined);
        });
      });

      await connectPromise;

      expect(mockSocket.write.mock.calls).toContainEqual([
        expect.stringContaining('EHLO'),
        'utf-8',
        expect.any(Function),
      ]);
      expect(mockSocket.write.mock.calls).toContainEqual([
        expect.stringContaining('HELO'),
        'utf-8',
        expect.any(Function),
      ]);
      expect(connection.getState()).toBe(SMTPState.READY);
    });
  });

  describe('sendCommand', () => {
    beforeEach(async () => {
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;
    });

    it('should send command and receive response', async () => {
      const commandPromise = connection.sendCommand('NOOP');

      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 OK\r\n'));
      });

      const response = await commandPromise;
      expect(response).toBe('250 OK');
      expect(mockSocket.write.mock.calls).toContainEqual([
        'NOOP\r\n',
        'utf-8',
        expect.any(Function),
      ]);
    });

    it('sends the complete DATA frame before waiting for its reply', async () => {
      mockSocket.write.mockClear();
      const logged = jest.fn();
      connection.on('command', logged);

      const response = connection.sendMessageData('Subject: Test\r\n\r\n.First line\nSecond line');
      expect(mockSocket.write.mock.calls).toEqual([
        [
          'Subject: Test\r\n\r\n..First line\r\nSecond line\r\n.\r\n',
          'utf-8',
          expect.any(Function),
        ],
      ]);
      expect(logged.mock.calls).toEqual([['DATA (message body omitted)']]);

      mockSocket.emit('data', Buffer.from('250 Queued\r\n'));
      await expect(response).resolves.toBe('250 Queued');
    });

    it('should handle multiline responses', async () => {
      const commandPromise = connection.sendCommand('HELP');

      process.nextTick(() => {
        mockSocket.emit(
          'data',
          Buffer.from(
            '214-This is help text\r\n' + '214-Line 2 of help\r\n' + '214 End of help\r\n',
          ),
        );
      });

      const response = await commandPromise;
      expect(response).toBe('214 This is help text\nLine 2 of help\nEnd of help');
    });

    it('should handle SMTP errors', async () => {
      const commandPromise = connection.sendCommand('INVALID');

      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('500 Syntax error\r\n'));
      });

      await expect(commandPromise).rejects.toThrow(MailerError);
      await expect(commandPromise).rejects.toMatchObject({
        code: ErrorCodes.SMTP_ERROR,
        statusCode: 500,
      });
    });

    it('should queue multiple commands', async () => {
      const command1Promise = connection.sendCommand('NOOP');
      const command2Promise = connection.sendCommand('VRFY test@example.com');

      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 OK\r\n'));
      });

      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 test@example.com\r\n'));
      });

      const [response1, response2] = await Promise.all([command1Promise, command2Promise]);
      expect(response1).toBe('250 OK');
      expect(response2).toBe('250 test@example.com');
    });

    it('should mask AUTH commands in logs', async () => {
      const log = jest.fn();
      connection.on('command', log);
      const response = connection.sendCommand('AUTH LOGIN dXNlcm5hbWU=');
      mockSocket.emit('data', Buffer.from('235 Authentication successful\r\n'));
      await expect(response).resolves.toBe('235 Authentication successful');
      expect(log.mock.calls).toEqual([['AUTH ***']]);
    });
  });

  describe('upgradeToTLS', () => {
    beforeEach(async () => {
      const connectPromise = connection.connect();
      mockSocket.emit('connect');

      await new Promise((resolve) => {
        process.nextTick(() => {
          mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
          resolve(undefined);
        });
      });

      await new Promise((resolve) => {
        process.nextTick(() => {
          mockSocket.emit(
            'data',
            Buffer.from('250-smtp.example.com\r\n' + '250-STARTTLS\r\n' + '250 OK\r\n'),
          );
          resolve(undefined);
        });
      });

      await connectPromise;
    });

    it('should upgrade connection to TLS', async () => {
      const tlsMockSocket = socketFixture();
      tlsConnect.mockImplementation((_options, callback) => {
        process.nextTick(() => {
          callback?.();
        });
        return tlsMockSocket;
      });

      const upgradePromise = connection.upgradeToTLS();

      // STARTTLS response
      await new Promise((resolve) => {
        process.nextTick(() => {
          mockSocket.emit('data', Buffer.from('220 Ready to start TLS\r\n'));
          resolve(undefined);
        });
      });

      // EHLO response after TLS upgrade
      await new Promise((resolve) => {
        process.nextTick(() => {
          tlsMockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
          resolve(undefined);
        });
      });

      await upgradePromise;

      expect(tlsConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          socket: mockSocket,
          servername: 'smtp.example.com',
          rejectUnauthorized: true,
        }),
        expect.any(Function),
      );
    }, 10000);

    it('should throw error if STARTTLS not supported', async () => {
      const noTlsConnection = new SMTPConnection(defaultOptions);
      const connectPromise = noTlsConnection.connect();

      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });

      await connectPromise;

      await expect(noTlsConnection.upgradeToTLS()).rejects.toThrow(MailerError);
      await expect(noTlsConnection.upgradeToTLS()).rejects.toMatchObject({
        code: ErrorCodes.TLS_FAILED,
      });
    });
  });

  describe('quit', () => {
    it('should send QUIT command and close connection', async () => {
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      const quitPromise = connection.quit();

      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('221 Bye\r\n'));
      });

      await quitPromise;

      expect(mockSocket.write.mock.calls).toContainEqual([
        'QUIT\r\n',
        'utf-8',
        expect.any(Function),
      ]);
      expect(mockSocket.destroy.mock.calls.length).toBeGreaterThan(0);
    });

    it('should handle quit when already closed', async () => {
      await expect(connection.quit()).resolves.toBeUndefined();
    });
  });

  describe('error handling', () => {
    it('should handle socket errors', async () => {
      const errorHandler = jest.fn();
      connection.on('error', errorHandler);

      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      const error = new Error('Socket error');
      mockSocket.emit('error', error);

      expect(errorHandler).toHaveBeenCalledWith(error);
      expect(mockSocket.destroy.mock.calls.length).toBeGreaterThan(0);
    });

    it('should handle socket timeout', async () => {
      const errorHandler = jest.fn();
      connection.on('error', errorHandler);

      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      mockSocket.emit('timeout');

      expect(errorHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          code: ErrorCodes.CONNECTION_TIMEOUT,
        }),
      );
      expect(mockSocket.destroy.mock.calls.length).toBeGreaterThan(0);
    });

    it('should handle socket close', async () => {
      const close = jest.fn();
      connection.on('close', close);
      const connected = connection.connect();

      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connected;
      mockSocket.emit('close');
      expect(connection.getState()).toBe(SMTPState.CLOSED);
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  describe('state management', () => {
    it('should track connection state correctly', async () => {
      expect(connection.getState()).toBe(SMTPState.CLOSED);

      const connectPromise = connection.connect();
      expect(connection.getState()).toBe(SMTPState.CONNECTING);

      mockSocket.emit('connect');
      process.nextTick(() => {
        expect(connection.getState()).toBe(SMTPState.CONNECTED);
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });

      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });

      await connectPromise;
      expect(connection.getState()).toBe(SMTPState.READY);
    });
  });

  describe('isSecure', () => {
    it('should return false for non-TLS connection', async () => {
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      expect(connection.isSecure()).toBe(false);
    });

    it('should return true for TLS connection', () => {
      const secureConnection = new SMTPConnection({ ...defaultOptions, secure: true });
      internals(secureConnection).socket = new TLSSocket(new Socket());
      expect(secureConnection.isSecure()).toBe(true);
    });
  });

  describe('sendCommand edge cases', () => {
    it('should reject if connection is destroyed', async () => {
      // First establish connection
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      // Destroy the connection
      internals(connection).destroyed = true;

      await expect(connection.sendCommand('NOOP')).rejects.toThrow('Connection destroyed');
    });

    it('should handle null or undefined response in callback', async () => {
      // First establish connection
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      // Override processCommandQueue to call callback with null response
      const state = internals(connection);
      state.processCommandQueue = (): void => {
        const command = state.commandQueue.shift();
        if (!command) throw new Error('Expected one queued command');
        state.currentCommand = null;
        command.callback(null, null);
      };

      const result = await connection.sendCommand('TEST');
      expect(result).toBe(''); // Should resolve with empty string due to line 247
    });

    it('should reject if socket is null', async () => {
      // First establish connection
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      // Set socket to null
      internals(connection).socket = null;

      await expect(connection.sendCommand('NOOP')).rejects.toThrow('Connection destroyed');
    });

    it('should handle write errors', async () => {
      // First establish connection
      const connectPromise = connection.connect();
      mockSocket.emit('connect');
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('220 smtp.example.com ESMTP ready\r\n'));
      });
      process.nextTick(() => {
        mockSocket.emit('data', Buffer.from('250 smtp.example.com\r\n'));
      });
      await connectPromise;

      // Mock write to call callback with error
      const writeError = new Error('Write failed');
      mockSocket.write = jest
        .fn()
        .mockImplementation((_data: unknown, _encoding: unknown, callback?: MockWriteCallback) => {
          callback?.(writeError);
          return false;
        });

      await expect(connection.sendCommand('NOOP')).rejects.toThrow('Write failed');
    });
  });

  describe('upgradeToTLS edge cases', () => {
    it('should reject if socket is null during TLS upgrade', async () => {
      // Create a connection that will have STARTTLS capability
      const starttlsConnection = new SMTPConnection(defaultOptions);

      // Mock the internal state to simulate STARTTLS being available
      internals(starttlsConnection).capabilities = { starttls: true };
      internals(starttlsConnection).state = SMTPState.READY;

      // Mock sendCommand to succeed then set socket to null
      starttlsConnection.sendCommand = jest.fn().mockResolvedValue('220 Ready to start TLS');

      // Set socket to null to trigger the error
      internals(starttlsConnection).socket = null;

      await expect(starttlsConnection.upgradeToTLS()).rejects.toThrow('No socket available');
    });

    it('should handle TLS socket errors during upgrade', async () => {
      // Create a connection with proper setup
      const tlsConnection = new SMTPConnection(defaultOptions);

      // Set up internal state
      const state = internals(tlsConnection);
      state.capabilities = { starttls: true };
      state.state = SMTPState.READY;
      state.socket = mockSocket;

      // Mock sendCommand to succeed
      tlsConnection.sendCommand = jest.fn().mockResolvedValue('220 Ready to start TLS');

      // Create a mock TLS socket that will emit an error
      const mockTlsSocket = socketFixture();
      mockTlsSocket.write = jest.fn().mockReturnValue(true);
      mockTlsSocket.destroy = jest.fn();
      mockTlsSocket.setTimeout = jest.fn();
      mockTlsSocket.removeAllListeners = jest.fn();

      tlsConnect.mockImplementation(() => {
        // Call the callback to simulate connection
        setImmediate(() => {
          // Emit error before the secure event
          mockTlsSocket.emit('error', new Error('Certificate verification failed'));
        });
        return mockTlsSocket;
      });

      await expect(tlsConnection.upgradeToTLS()).rejects.toThrow(
        'TLS upgrade failed: Certificate verification failed',
      );
    });
  });

  describe('uncovered branch conditions', () => {
    const testOptions = {
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      connectionTimeout: 30000,
      greetingTimeout: 10000,
      socketTimeout: 300000,
    };

    it('should handle setupSocketHandlers with null socket', () => {
      const state = internals(new SMTPConnection(testOptions));
      expect(() => state.setupSocketHandlers()).not.toThrow();
    });

    it('should handle processLine with invalid format', () => {
      const state = internals(new SMTPConnection(testOptions));
      const callback = jest.fn();
      state.currentCommand = { command: 'NOOP', logCommand: 'NOOP', callback };
      state.processLine('Invalid line without code');
      expect(callback).not.toHaveBeenCalled();
    });

    it('should handle processCommandQueue with null currentCommand after shift', () => {
      const state = internals(new SMTPConnection(testOptions));
      const mockSocket = {
        write: jest.fn(),
      };
      state.socket = mockSocket;
      state.commandQueue = [undefined];
      state.processCommandQueue();
      expect(mockSocket.write.mock.calls).toHaveLength(0);
    });

    it('should handle processCommandQueue with an empty queue', () => {
      const state = internals(new SMTPConnection(testOptions));
      const mockSocket = {
        write: jest.fn(),
      };
      state.socket = mockSocket;
      state.processCommandQueue();
      expect(state.currentCommand).toBeNull();
      expect(mockSocket.write.mock.calls).toHaveLength(0);
    });
  });
});
