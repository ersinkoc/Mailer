// Type-only import: erased at runtime, so there is no circular module dependency.
import type { Mailer } from '../Mailer';

export interface Address {
  name?: string;
  address: string;
}

export interface Attachment {
  filename?: string;
  content?: string | Buffer | NodeJS.ReadableStream;
  path?: string;
  contentType?: string;
  contentDisposition?: 'attachment' | 'inline';
  cid?: string;
  encoding?: 'base64' | '7bit' | 'quoted-printable';
  headers?: Record<string, string>;
}

export interface Message {
  from: string | Address;
  to?: string | Address | Array<string | Address>;
  cc?: string | Address | Array<string | Address>;
  bcc?: string | Address | Array<string | Address>;
  subject: string;
  text?: string;
  html?: string;
  attachments?: Attachment[];
  headers?: Record<string, string>;
  priority?: 'high' | 'normal' | 'low';
  references?: string;
  inReplyTo?: string;
  messageId?: string;
  date?: Date;
  /** Not used: text and HTML bodies are always sent as UTF-8 quoted-printable. */
  encoding?: string;
}

export interface SendResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
  response: string;
  envelope: {
    from: string;
    to: string[];
  };
}

export interface TLSOptions {
  /** Verify the server certificate (default: `true`). */
  rejectUnauthorized?: boolean;
  minVersion?: SecureVersion;
  ciphers?: string;
  /** Extra trusted CA certificate(s), e.g. for a private mail server. */
  ca?: string | Buffer | Array<string | Buffer>;
  /** Server name for SNI and certificate checks (default: `host` unless it is an IP address). */
  servername?: string;
}

export interface MailerOptions {
  host: string;
  /**
   * SMTP server port (default: 587, or 465 with `secure`). A missing, `0` or `NaN` port
   * uses that default, so `Number(process.env.SMTP_PORT)` of an unset variable falls back
   * to it. A port outside 1-65535 is rejected with `INVALID_CONFIG`. A non-integer port
   * (e.g. `587.5`) is not rejected here, but every send then fails with Node's
   * `ERR_SOCKET_BAD_PORT` `RangeError`.
   */
  port?: number;
  /** Use implicit TLS from the first byte (usually port 465). */
  secure?: boolean;
  /**
   * Fail instead of continuing in plain text when the server does not offer
   * STARTTLS (default: `false`; the provider factory methods set it to `true`).
   */
  requireTLS?: boolean;
  auth?:
    | {
        type?: 'plain' | 'login' | 'cram-md5' | 'xoauth2';
        user: string;
        pass?: string;
        accessToken?: string;
      }
    | undefined;
  tls?: TLSOptions;
  /** Allow several connections (see `PoolOptions`); without it messages share one connection. */
  pool?: boolean | PoolOptions;
  connectionTimeout?: number;
  greetingTimeout?: number;
  socketTimeout?: number;
  /** Not used separately: DNS lookup time counts towards `connectionTimeout`. */
  dnsTimeout?: number;
  /** Connections allowed when `pool` is enabled (default: 5). */
  maxConnections?: number;
  /** Messages sent over one connection before it is replaced (default: 100). */
  maxMessages?: number;
  rateLimit?: number;
  logger?: boolean | Logger;
  debug?: boolean;
  name?: string;
}

export interface PoolOptions {
  /** Maximum number of connections (default: `maxConnections`). */
  max?: number;
  /** Not used: connections are opened on demand. */
  min?: number;
  /**
   * Close a pooled connection after it has been idle this many ms. Unset, `0`, or a
   * value above 2^31-1 (such as `Infinity`) keeps idle connections open.
   */
  idle?: number;
  /** Fail a send that waited this many ms for a free connection. */
  acquire?: number;
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface Plugin {
  name: string;
  version?: string;
  install(mailer: Mailer): void;
  uninstall?(): void;
}

import { type SecureVersion } from 'tls';

export interface ConnectionOptions {
  host: string;
  port: number;
  secure: boolean;
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  /** Client hostname sent with EHLO/HELO (default: `localhost`). */
  name?: string;
  tls?: TLSOptions;
}

export interface SMTPCapabilities {
  auth?: string[];
  size?: number;
  enhancedStatusCodes?: boolean;
  '8bitmime'?: boolean;
  pipelining?: boolean;
  starttls?: boolean;
  smtputf8?: boolean;
}
