/**
 * The plain-text authentication warning is emitted once per process, so each
 * test loads a fresh copy of the module.
 */
import type { Mailer as MailerType } from '../../src/Mailer';
import { FakeSmtpServer } from '../helpers/fake-smtp-server';

const message = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Hello',
  text: 'Hello world',
};

async function loadMailer(): Promise<typeof MailerType> {
  vi.resetModules();
  return (await import('../../src/Mailer')).Mailer;
}

describe('authentication without TLS', () => {
  let warnings: Array<[unknown, unknown]>;

  beforeEach(() => {
    warnings = [];
    vi.spyOn(process, 'emitWarning').mockImplementation((warning: unknown, options: unknown) => {
      warnings.push([warning, options]);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits one SecurityWarning when credentials are sent in plain text', async () => {
    const Mailer = await loadMailer();
    const server = await FakeSmtpServer.start({ extensions: ['AUTH PLAIN'], users: { u: 'p' } });
    try {
      for (let i = 0; i < 2; i++) {
        const mailer = new Mailer({
          host: '127.0.0.1',
          port: server.port,
          auth: { user: 'u', pass: 'p' },
        });
        await mailer.send(message);
        await mailer.close();
      }
    } finally {
      await server.stop();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[1]).toEqual({ type: 'SecurityWarning', code: 'MAILER_PLAINTEXT_AUTH' });
    expect(String(warnings[0]?.[0])).toContain('requireTLS');
  });

  it('does not warn without auth', async () => {
    const Mailer = await loadMailer();
    const server = await FakeSmtpServer.start();
    try {
      const mailer = new Mailer({ host: '127.0.0.1', port: server.port });
      await mailer.send(message);
      await mailer.close();
    } finally {
      await server.stop();
    }
    expect(warnings).toEqual([]);
  });
});
