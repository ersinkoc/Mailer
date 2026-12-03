import {
  assertSingleLine,
  encodeText,
  encodeWords,
  foldHeader,
  formatAddress,
  formatDisplayName,
  formatNameParameter,
  formatParameter,
  parseAddress,
} from '../../src/utils/mime';
import { MailerError, ErrorCodes } from '../../src/errors/MailerError';
import { decodeWords } from '../helpers/fake-smtp-server';

describe('mime helpers', () => {
  it('rejects CR and LF', () => {
    expect(() => assertSingleLine('a\rb', 'subject')).toThrow(MailerError);
    expect(() => assertSingleLine('a\nb', 'subject')).toThrow(/line breaks/);
    expect(() => assertSingleLine('a b\tc', 'subject')).not.toThrow();
  });

  it('splits encoded-words on character boundaries', () => {
    const text = '😀'.repeat(40);
    const words = encodeWords(text);

    expect(words.length).toBeGreaterThan(1);
    for (const word of words) expect(word.length).toBeLessThanOrEqual(75);
    expect(decodeWords(words.join(' '))).toBe(text);
    expect(encodeWords('')).toEqual(['=?UTF-8?B??=']);
  });

  it('leaves plain ASCII text alone and encodes the rest', () => {
    expect(encodeText('Hello world')).toBe('Hello world');
    expect(decodeWords(encodeText('Héllo'))).toBe('Héllo');
    expect(encodeText('bell\x07')).toMatch(/^=\?UTF-8\?B\?/);
    const unbreakable = 'x'.repeat(1200);
    expect(decodeWords(encodeText(unbreakable))).toBe(unbreakable);
  });

  it('formats display names as atoms, quoted strings or encoded-words', () => {
    expect(formatDisplayName('John Smith')).toBe('John Smith');
    expect(formatDisplayName('Smith, John')).toBe('"Smith, John"');
    expect(formatDisplayName('a "b" \\c')).toBe('"a \\"b\\" \\\\c"');
    expect(decodeWords(formatDisplayName('Jöhn'))).toBe('Jöhn');
  });

  it('parses long whitespace-only address strings in linear time', () => {
    const input = ' '.repeat(2000) + 'x';
    const start = performance.now();
    expect(parseAddress(input)).toEqual({ address: 'x' });
    expect(performance.now() - start).toBeLessThan(500);
    expect(parseAddress('  A  B \t<a@example.com>  ')).toEqual({
      name: 'A  B',
      address: 'a@example.com',
    });
    expect(parseAddress('A\nB <a@example.com>')).toEqual({ address: 'A\nB <a@example.com>' });
  });

  it('parses and formats address strings', () => {
    expect(parseAddress('a@example.com')).toEqual({ address: 'a@example.com' });
    expect(parseAddress(' <a@example.com> ')).toEqual({ address: 'a@example.com' });
    expect(parseAddress('"Doe, \\"J\\"" <a@example.com>')).toEqual({
      name: 'Doe, "J"',
      address: 'a@example.com',
    });
    expect(parseAddress({ name: 'N', address: 'a@example.com' })).toEqual({
      name: 'N',
      address: 'a@example.com',
    });
    expect(formatAddress('Doe, John <a@example.com>')).toBe('"Doe, John" <a@example.com>');
    expect(formatAddress({ name: '', address: 'a@example.com' })).toBe('a@example.com');
    expect(() => formatAddress({ name: 'x\r\nBcc: y', address: 'a@example.com' })).toThrow(
      expect.objectContaining({ code: ErrorCodes.INVALID_CONFIG }) as unknown,
    );
  });

  it('formats MIME parameters with quoting, RFC 2231 encoding and continuations', () => {
    expect(formatParameter('filename', 'a "b".txt')).toBe('filename="a \\"b\\".txt"');
    expect(formatParameter('filename', "it's (1).txt")).toBe('filename="it\'s (1).txt"');
    expect(formatParameter('filename', 'ü(1)*.txt')).toBe("filename*=UTF-8''%C3%BC%281%29%2A.txt");

    const long = `${'é'.repeat(40)}.txt`;
    const continued = formatParameter('filename', long);
    const pieces = continued.split('; ');
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces[0]).toMatch(/^filename\*0\*=UTF-8''/);
    expect(pieces[1]).toMatch(/^filename\*1\*=%/);
    const joined = pieces.map((piece) => piece.replace(/^filename\*\d+\*=(UTF-8'')?/, '')).join('');
    expect(decodeURIComponent(joined)).toBe(long);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(80);
  });

  it('formats a legacy name parameter', () => {
    expect(formatNameParameter('a.txt')).toBe('name="a.txt"');
    expect(decodeWords(formatNameParameter('ä.txt').slice(6, -1))).toBe('ä.txt');
  });

  it('folds long headers at spaces', () => {
    const value = Array.from({ length: 30 }, (_, i) => `token${i}`).join(' ');
    const folded = foldHeader('X-Long', value);

    for (const line of folded.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
    expect(folded.replace(/\r\n /g, ' ')).toBe(`X-Long: ${value}`);
    expect(foldHeader('X-Short', 'value')).toBe('X-Short: value');
    expect(foldHeader('X-Spaces', 'a  b')).toBe('X-Spaces: a  b');
  });
});

describe('internationalized domains', () => {
  it('converts the domain to ASCII and keeps everything else', () => {
    expect(parseAddress('user@münchen.de')).toEqual({ address: 'user@xn--mnchen-3ya.de' });
    expect(parseAddress('"Ä" <a@bücher.example>')).toEqual({
      name: 'Ä',
      address: 'a@xn--bcher-kva.example',
    });
    expect(parseAddress({ name: 'N', address: 'x@例え.jp' })).toEqual({
      name: 'N',
      address: 'x@xn--r8jz45g.jp',
    });
    expect(parseAddress('a@Example.COM')).toEqual({ address: 'a@Example.COM' });
  });
});
