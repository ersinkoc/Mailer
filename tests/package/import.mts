import {
  ErrorCodes,
  Mailer,
  MailerError,
  SimpleEncoding,
  VERSION,
  type MailerOptions,
  type Message,
  type Plugin,
  type SendResult,
} from '@oxog/mailer';

const options: MailerOptions = {
  host: 'smtp.example.com',
  port: 587,
  auth: { user: 'u', pass: 'p' },
};
export const mailer = new Mailer(options);
const message: Message = { from: 'a@example.com', to: ['b@example.com'], subject: 's', text: 't' };
export const sent: Promise<SendResult> = mailer.send(message);
export const plugin: Plugin = {
  name: 'p',
  install(m) {
    m.on('send', () => undefined);
  },
};
export const isMailerError = (error: unknown): boolean =>
  error instanceof MailerError && error.code === ErrorCodes.INVALID_CONFIG;
export const encoded: string = SimpleEncoding.base64Encode('hi') + VERSION;
