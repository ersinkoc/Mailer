/**
 * Header helpers: CR/LF injection checks, RFC 2047 encoded-words, RFC 2231
 * parameters, address formatting and RFC 5322 folding.
 */
import { domainToASCII } from 'url';
import { type Address } from '../types';
import { MailerError, ErrorCodes } from '../errors/MailerError';

/** Printable US-ASCII plus space and tab: safe to put in a header as-is. */
const PLAIN_TEXT = /^[\x20-\x7e\t]*$/;
/** RFC 5322 atext plus spaces: a display name that needs no quoting. */
const PLAIN_PHRASE = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]*$/;
const MAX_LINE = 78;
/** A token longer than this cannot be folded below the 998-octet limit safely. */
const MAX_TOKEN = 900;

export function assertSingleLine(value: string, field: string): void {
  if (/[\r\n]/.test(value)) {
    throw new MailerError(
      `Invalid ${field}: line breaks are not allowed`,
      ErrorCodes.INVALID_CONFIG,
      undefined,
      undefined,
      `Remove CR and LF characters from ${field}`,
    );
  }
}

/** Splits text into RFC 2047 "B" encoded-words of at most 75 characters each. */
export function encodeWords(text: string): string[] {
  const words: string[] = [];
  let chunk = '';
  for (const char of text) {
    // 39 bytes encode to 52 base64 characters: a 64-character word, so even
    // "Subject: <word>" stays within 78 characters (RFC 2047 allows 75).
    if (chunk && Buffer.byteLength(chunk + char, 'utf8') > 39) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk || words.length === 0) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`);
}

/** Encodes an unstructured header value (e.g. Subject) when it is not plain, foldable ASCII. */
export function encodeText(value: string): string {
  const foldable = value.split(' ').every((token) => token.length <= MAX_TOKEN);
  if (PLAIN_TEXT.test(value) && foldable) return value;
  return encodeWords(value).join(' ');
}

export function formatDisplayName(name: string): string {
  if (!PLAIN_TEXT.test(name)) return encodeWords(name).join(' ');
  if (PLAIN_PHRASE.test(name)) return name;
  return `"${name.replace(/[\\"]/g, '\\$&')}"`;
}

/**
 * Converts an internationalized domain (`user@münchen.de`) to its ASCII form
 * (`user@xn--mnchen-3ya.de`): raw UTF-8 is not allowed in SMTP commands or
 * headers without SMTPUTF8. The local part is left as it is.
 */
function asciiDomain(address: string): string {
  const at = address.lastIndexOf('@');
  const domain = address.slice(at + 1);
  if (at === -1 || PLAIN_TEXT.test(domain)) return address;
  const ascii = domainToASCII(domain);
  return ascii ? `${address.slice(0, at)}@${ascii}` : address;
}

/** Normalises `"Name" <a@b>`, `Name <a@b>`, `a@b` or an `Address` object. */
export function parseAddress(input: string | Address): Address {
  if (typeof input !== 'string') {
    return typeof input.address === 'string'
      ? { ...input, address: asciiDomain(input.address) }
      : input;
  }
  // Same language as /^\s*(.*?)\s*<([^<>]*)>\s*$/, but linear: the overlapping
  // quantifiers of that pattern took cubic time on long whitespace runs.
  const match = /<([^<>]*)>\s*$/.exec(input);
  let name = match ? input.slice(0, match.index).trim() : '';
  if (!match || /[\n\r\u2028\u2029]/.test(name)) return { address: asciiDomain(input.trim()) };

  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  const address = asciiDomain((match[1] ?? '').trim());
  return name ? { name, address } : { address };
}

export function formatAddress(input: string | Address): string {
  const { name, address } = parseAddress(input);
  assertSingleLine(address, 'address');
  if (name === undefined || name === '') return address;
  assertSingleLine(name, 'display name');
  return `${formatDisplayName(name)} <${address}>`;
}

/** Formats a MIME parameter, using RFC 2231 encoding for non-ASCII or very long values. */
export function formatParameter(key: string, value: string): string {
  assertSingleLine(value, `${key} parameter`);
  if (PLAIN_TEXT.test(value) && value.length <= MAX_TOKEN - 100) {
    return `${key}="${value.replace(/[\\"]/g, '\\$&')}"`;
  }

  const encoded = encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  if (encoded.length <= 60) return `${key}*=UTF-8''${encoded}`;

  const pieces: string[] = [];
  let rest = encoded;
  while (rest) {
    let size = Math.min(60, rest.length);
    // Never split a %XX escape.
    const lastPercent = rest.lastIndexOf('%', size - 1);
    if (lastPercent !== -1 && lastPercent > size - 3) size = lastPercent;
    pieces.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  return pieces
    .map((piece, index) => `${key}*${index}*=${index === 0 ? "UTF-8''" : ''}${piece}`)
    .join('; ');
}

/** A legacy `name=` value for Content-Type: encoded-words inside quotes for non-ASCII names. */
export function formatNameParameter(value: string): string {
  assertSingleLine(value, 'name parameter');
  if (PLAIN_TEXT.test(value) && value.length <= MAX_TOKEN - 100) {
    return `name="${value.replace(/[\\"]/g, '\\$&')}"`;
  }
  return `name="${encodeWords(value).join(' ')}"`;
}

/** Builds `Name: value`, folding at spaces so lines stay within 78 characters where possible. */
export function foldHeader(name: string, value: string): string {
  assertSingleLine(name, 'header name');
  assertSingleLine(value, `${name} header`);

  const lines: string[] = [];
  let line = `${name}:`;
  for (const token of value.split(' ')) {
    if (token !== '' && line.length + 1 + token.length > MAX_LINE && line.trim() !== `${name}:`) {
      lines.push(line);
      line = ` ${token}`;
    } else {
      line += ` ${token}`;
    }
  }
  lines.push(line);
  return lines.join('\r\n');
}
