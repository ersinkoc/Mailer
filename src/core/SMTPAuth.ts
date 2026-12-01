import { createHmac } from 'crypto';
import { type SMTPConnection } from './SMTPConnection';
import { MailerError, ErrorCodes } from '../errors/MailerError';

export interface AuthCredentials {
  type?: 'plain' | 'login' | 'cram-md5' | 'xoauth2';
  user: string;
  pass?: string;
  accessToken?: string;
}

export class SMTPAuth {
  constructor(private connection: SMTPConnection) {}

  public async authenticate(credentials: AuthCredentials): Promise<void> {
    const capabilities = this.connection.getCapabilities();

    if (!capabilities.auth || capabilities.auth.length === 0) {
      throw new MailerError(
        'Server does not support authentication',
        ErrorCodes.AUTH_FAILED,
        undefined,
        undefined,
        'Use a server that supports authentication or remove auth from options',
      );
    }

    const authType = this.selectAuthMethod(credentials, capabilities.auth);

    switch (authType) {
      case 'plain':
        await this.authPlain(credentials);
        break;
      case 'login':
        await this.authLogin(credentials);
        break;
      case 'cram-md5':
        await this.authCramMd5(credentials);
        break;
      case 'xoauth2':
        await this.authXOAuth2(credentials);
        break;
      default:
        throw new MailerError(
          `Unsupported authentication type: ${authType}`,
          ErrorCodes.AUTH_FAILED,
        );
    }
  }

  private selectAuthMethod(credentials: AuthCredentials, supportedMethods: string[]): string {
    const upperMethods = supportedMethods.map((m) => m.toUpperCase());

    if (credentials.type) {
      const requestedType = credentials.type.toUpperCase();
      const mappedType = requestedType === 'CRAM-MD5' ? 'CRAM-MD5' : requestedType;

      if (!upperMethods.includes(mappedType)) {
        throw new MailerError(
          `Requested auth type '${credentials.type}' not supported by server`,
          ErrorCodes.AUTH_FAILED,
          undefined,
          undefined,
          `Server supports: ${supportedMethods.join(', ')}`,
        );
      }
      return credentials.type;
    }

    // Select best available method
    if (credentials.accessToken && upperMethods.includes('XOAUTH2')) {
      return 'xoauth2';
    }

    if (upperMethods.includes('CRAM-MD5')) {
      return 'cram-md5';
    }

    if (upperMethods.includes('LOGIN')) {
      return 'login';
    }

    if (upperMethods.includes('PLAIN')) {
      return 'plain';
    }

    throw new MailerError(
      'No compatible authentication method found',
      ErrorCodes.AUTH_FAILED,
      undefined,
      undefined,
      `Server supports: ${supportedMethods.join(', ')}`,
    );
  }

  /** Throws unless `response` carries the expected reply code. */
  private expectCode(response: string, expected: number, message: string): void {
    const code = parseInt(response.slice(0, 3), 10);
    if (code !== expected) {
      throw new MailerError(
        message,
        ErrorCodes.AUTH_FAILED,
        isNaN(code) ? undefined : code,
        response,
        'Check username and password',
      );
    }
  }

  private wrapAuthError(error: unknown, message: string, solution: string): unknown {
    if (error instanceof MailerError && error.code !== ErrorCodes.AUTH_FAILED) {
      return new MailerError(
        message,
        ErrorCodes.AUTH_FAILED,
        error.statusCode,
        error.response,
        solution,
      );
    }
    return error;
  }

  private async authPlain(credentials: AuthCredentials): Promise<void> {
    if (!credentials.pass) {
      throw new MailerError('Password required for PLAIN authentication', ErrorCodes.AUTH_FAILED);
    }

    const authString = `\x00${credentials.user}\x00${credentials.pass}`;
    const base64Auth = Buffer.from(authString, 'utf-8').toString('base64');

    try {
      let response = await this.connection.sendCommand(`AUTH PLAIN ${base64Auth}`);
      if (response.startsWith('334')) {
        // The server ignored the initial response and asked for it again.
        response = await this.connection.sendCommand(base64Auth, { sensitive: true });
      }
      this.expectCode(response, 235, 'Authentication failed');
    } catch (error) {
      throw this.wrapAuthError(error, 'Authentication failed', 'Check username and password');
    }
  }

  private async authLogin(credentials: AuthCredentials): Promise<void> {
    if (!credentials.pass) {
      throw new MailerError('Password required for LOGIN authentication', ErrorCodes.AUTH_FAILED);
    }

    try {
      const usernamePrompt = await this.connection.sendCommand('AUTH LOGIN');
      this.expectCode(usernamePrompt, 334, 'Authentication failed');

      const usernameBase64 = Buffer.from(credentials.user, 'utf-8').toString('base64');
      const passwordPrompt = await this.connection.sendCommand(usernameBase64, { sensitive: true });
      this.expectCode(passwordPrompt, 334, 'Authentication failed');

      const passwordBase64 = Buffer.from(credentials.pass, 'utf-8').toString('base64');
      const result = await this.connection.sendCommand(passwordBase64, { sensitive: true });
      this.expectCode(result, 235, 'Authentication failed');
    } catch (error) {
      throw this.wrapAuthError(error, 'Authentication failed', 'Check username and password');
    }
  }

  private async authCramMd5(credentials: AuthCredentials): Promise<void> {
    if (!credentials.pass) {
      throw new MailerError(
        'Password required for CRAM-MD5 authentication',
        ErrorCodes.AUTH_FAILED,
      );
    }

    try {
      const challengeResponse = await this.connection.sendCommand('AUTH CRAM-MD5');
      const match = /^334 ([A-Za-z0-9+/=]+)\s*$/.exec(challengeResponse.trim());
      if (!match?.[1]) {
        throw new MailerError(
          'Invalid CRAM-MD5 challenge response',
          ErrorCodes.AUTH_FAILED,
          undefined,
          challengeResponse,
        );
      }

      const challenge = Buffer.from(match[1], 'base64').toString('utf-8');
      const digest = createHmac('md5', credentials.pass).update(challenge).digest('hex');
      const responseBase64 = Buffer.from(`${credentials.user} ${digest}`, 'utf-8').toString(
        'base64',
      );

      const result = await this.connection.sendCommand(responseBase64, { sensitive: true });
      this.expectCode(result, 235, 'Authentication failed');
    } catch (error) {
      throw this.wrapAuthError(error, 'Authentication failed', 'Check username and password');
    }
  }

  private async authXOAuth2(credentials: AuthCredentials): Promise<void> {
    if (!credentials.accessToken) {
      throw new MailerError(
        'Access token required for XOAUTH2 authentication',
        ErrorCodes.AUTH_FAILED,
      );
    }

    const authString = [
      `user=${credentials.user}`,
      `auth=Bearer ${credentials.accessToken}`,
      '',
      '',
    ].join('\x01');
    const base64Auth = Buffer.from(authString, 'utf-8').toString('base64');
    const solution = 'Check access token validity and scopes';

    try {
      const response = await this.connection.sendCommand(`AUTH XOAUTH2 ${base64Auth}`);
      if (response.startsWith('334')) {
        // RFC 7628: a 334 carries the error details; an empty line ends the
        // exchange and the server then answers with the final failure.
        const final = await this.connection.sendCommand('', { sensitive: true });
        throw new MailerError(
          'OAuth2 authentication failed',
          ErrorCodes.AUTH_FAILED,
          parseInt(final.slice(0, 3), 10),
          `${response}\n${final}`,
          solution,
        );
      }
      this.expectCode(response, 235, 'OAuth2 authentication failed');
    } catch (error) {
      throw this.wrapAuthError(error, 'OAuth2 authentication failed', solution);
    }
  }
}
