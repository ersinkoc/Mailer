import mailer = require('@oxog/mailer');

const options: mailer.MailerOptions = { host: 'smtp.example.com' };
const instance = new mailer.Mailer(options);
const result: Promise<mailer.SendResult> = instance.send({
  from: 'a@example.com',
  to: 'b@example.com',
  subject: 's',
  text: 't',
});
const code: string = mailer.ErrorCodes.INVALID_CONFIG;
void [result, code, mailer.VERSION];
