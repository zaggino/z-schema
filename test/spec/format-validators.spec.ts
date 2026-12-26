import { describe, expect, it } from 'vitest';

import { buildUriPredicates, UNRESERVED_CHARS_SRC } from '../../src/utils/rfc-3986.ts';
import { ZSchema } from '../../src/z-schema.ts';

const asyncValidator = (input: unknown): Promise<boolean> =>
  Promise.resolve(typeof input === 'string' && input.length > 3);

// Wraps a boundary code point between two ASCII letters so a lone surrogate half never pairs with
// adjacent content and the row still exercises "a boundary character mid-literal".
const atBoundary = (codePoint: number): string => `a${String.fromCodePoint(codePoint)}b`;

// literals = %x21 / %x23-24 / %x26-3B / %x3D / %x3F-5B / %x5D / %x5F / %x61-7A / %x7E,
// the %x26-3B range per Errata 6937. Everything else below %x80 is excluded — including
// "%" (%x25), which is legal only as the opening of a pct-encoded triplet.
const isLiteral = (code: number): boolean =>
  code === 0x21 ||
  (code >= 0x23 && code <= 0x24) ||
  (code >= 0x26 && code <= 0x3b) ||
  code === 0x3d ||
  (code >= 0x3f && code <= 0x5b) ||
  code === 0x5d ||
  code === 0x5f ||
  (code >= 0x61 && code <= 0x7a) ||
  code === 0x7e;

// Times repeated validation of an adversarial `[ userinfo "@" ] host` string. Firefox coarsens
// performance.now() to 1ms, so a single sub-millisecond run reads as 0 and makes any ratio
// meaningless — the repeat count lifts each measurement well clear of timer granularity in every
// browser project. Returns total elapsed ms, which is what the caller compares across sizes.
//
// Only the ratio between two sizes is ever asserted, never an absolute duration: the constant
// factor here is wildly engine-dependent. On the same input V8 is sub-millisecond while WebKit's
// backtracking engine is roughly three orders of magnitude slower — both linear, and an absolute
// bound that fits one is either vacuous or flaky on the other.
//
// The assertion runs under the node project only. It guards a property of the grammar, not of any
// engine, so one precise measurement environment is enough — and no single input size works
// everywhere: sizes large enough to clear Firefox's 1ms-coarsened timer take WebKit tens of
// seconds, and sizes small enough for WebKit quantize to noise in Firefox.
const ADVERSARIAL_SPLIT_RUNS = 5;
const hasPreciseTimer = typeof window === 'undefined';

const timeAdversarialSplit = (size: number): number => {
  const validator = ZSchema.create();
  const schema = { type: 'string', format: 'uri-reference' };
  const adversarial = `//${'a'.repeat(size)}@${'b'.repeat(size)}:!`;
  const started = performance.now();
  for (let run = 0; run < ADVERSARIAL_SPLIT_RUNS; run++) {
    if (validator.validateSafe(adversarial, schema).valid) {
      throw new Error('adversarial input must not validate');
    }
  }
  return performance.now() - started;
};

const slowValidator = async (): Promise<boolean> => {
  await new Promise((resolve) => {
    setTimeout(resolve, 50); // 50ms delay
  });
  return true;
};

describe('Format Validators', () => {
  describe('Async Format Validator Registration', () => {
    it('should register an async format validator', () => {
      const validator = ZSchema.create();

      validator.registerFormat('async-test', asyncValidator);

      const registered = validator.getRegisteredFormats();
      expect(registered).toContain('async-test');
    });
  });

  describe('Sync Format Validators Regression', () => {
    it('should validate with built-in sync format validators', () => {
      const validator = ZSchema.create();

      const schema = {
        type: 'string',
        format: 'email',
      };

      const result = validator.validate('test@example.com', schema);
      expect(result).toBe(true);
    });

    it('should fail validation with built-in sync format validators', () => {
      const validator = ZSchema.create();

      const schema = {
        type: 'string',
        format: 'email',
      };

      const result = validator.validateSafe('invalid-email', schema);
      expect(result.valid).toBe(false);
    });

    it('should skip format assertion when formatAssertions is false', () => {
      const validator = ZSchema.create({ formatAssertions: false });

      const schema = {
        type: 'string',
        format: 'email',
      };

      const result = validator.validateSafe('invalid-email', schema);
      expect(result.valid).toBe(true);
    });

    it('should ignore unknown format by default for draft2020-12', () => {
      const validator = ZSchema.create({ version: 'draft2020-12' });

      const schema = {
        format: 'definitely-unknown-format',
      };

      const result = validator.validateSafe('value', schema);
      expect(result.valid).toBe(true);
    });
  });

  describe('Async Timeout Handling', () => {
    it('should timeout async format validation', async () => {
      const validator = ZSchema.create({ async: true, safe: true, asyncTimeout: 10 }); // 10ms timeout

      validator.registerFormat('slow-async', slowValidator);

      const schema = {
        type: 'string',
        format: 'slow-async',
      };

      const result = await validator.validate('test', schema);
      expect(result.valid).toBe(false);
      expect(result.err!.details).toHaveLength(1);
      expect(result.err!.details![0].code).toBe('ASYNC_TIMEOUT');
    });
  });
  describe('Format Registration and Unregistration', () => {
    it('should unregister a format validator', () => {
      const validator = ZSchema.create();

      validator.registerFormat('test-format', (input) => typeof input === 'string');

      let registered = validator.getRegisteredFormats();
      expect(registered).toContain('test-format');

      validator.unregisterFormat('test-format');

      registered = validator.getRegisteredFormats();
      expect(registered).not.toContain('test-format');
    });

    it('should unregister a inbuilt format validator', () => {
      const validator = ZSchema.create();
      const before = validator.getSupportedFormats();
      expect(before).toContain('ipv4');
      expect(before).toContain('ipv6');
      validator.unregisterFormat('ipv4');
      validator.unregisterFormat('ipv6');
      const after = validator.getSupportedFormats();
      expect(after).not.toContain('ipv4');
      expect(after).not.toContain('ipv6');
    });

    it('should get supported formats', () => {
      const validator = ZSchema.create();

      const supported = validator.getSupportedFormats();
      expect(supported).toContain('email');
      expect(supported).toContain('uri');
      expect(Array.isArray(supported)).toBe(true);
    });

    it('should get default options', () => {
      const options = ZSchema.getDefaultOptions();
      expect(options).toBeDefined();
      expect(options.asyncTimeout).toBe(2000);
    });

    it('should clamp asyncTimeout to MAX_ASYNC_TIMEOUT (60 000 ms)', () => {
      const validator = ZSchema.create({ asyncTimeout: 999_999_999 });
      expect(validator.options.asyncTimeout).toBe(60_000);
    });

    it('should clamp negative asyncTimeout to 0', () => {
      const validator = ZSchema.create({ asyncTimeout: -500 });
      expect(validator.options.asyncTimeout).toBe(0);
    });

    it('should keep asyncTimeout when within allowed range', () => {
      const validator = ZSchema.create({ asyncTimeout: 5000 });
      expect(validator.options.asyncTimeout).toBe(5000);
    });
  });

  describe('URI Template Format Validator', () => {
    const uriTemplateSchema = { type: 'string', format: 'uri-template' };

    it.each([
      // literals only
      ['', 'empty string'],
      ['foo', 'plain literal'],
      ['a%41b', 'percent-encoded triplet in a literal'],
      ['a\u{1F600}b', 'supplementary plane character in a literal'],
      ['http://example.com/dictionary', 'absolute URI without expressions'],
      ['foo%bar', 'percent-encoded triplet mid-literal ("%ba" is a well-formed pct-encoded)'],
      ["foo'bar", 'apostrophe restored to the literal set by RFC 6570 Errata 6937 (Verified)'],
      // expressions
      ['http://example.com/dictionary/{term:1}/{term}', 'absolute URI with expressions'],
      ['dictionary/{term:1}/{term}', 'relative template with expressions'],
      ['{var}', 'bare varspec'],
      ['{+var}', 'reserved expansion operator'],
      ['{#var*}', 'fragment operator with explode modifier'],
      ['{.a}', 'label operator (op-level3), not a leading varname dot'],
      ['{/a,b}', 'path-segment operator with a variable list'],
      ['{;x,y}', 'path-style parameter operator'],
      ['{?x,y}', 'form-style query operator'],
      ['{&x}', 'form-style query continuation operator'],
      ['{,var}', 'op-reserve "," accepted for ABNF fidelity'],
      ['{=var}', 'op-reserve "=" accepted for ABNF fidelity'],
      ['{!var}', 'op-reserve "!" accepted for ABNF fidelity'],
      ['{@var}', 'op-reserve "@" accepted for ABNF fidelity'],
      ['{|var}', 'op-reserve "|" accepted for ABNF fidelity'],
      ['{a.b:3}', 'dotted varname with a prefix modifier'],
      ['{%41var}', 'varname starting with a percent-encoded triplet'],
      ['{v:1}', 'minimum prefix max-length'],
      ['{v:9999}', 'maximum prefix max-length'],
      ['{?x:1,y*}', 'variable list mixing a prefix and an explode modifier'],
      ['{var}{var}', 'two expressions with no literal between them'],
      ['{a}lit{b}', 'two expressions separated by a literal'],
      // ucschar / iprivate boundary code points (RFC 3987 §2.2, imported via RFC 6570 §1.5)
      [atBoundary(0x00_a0), 'ucschar floor (%xA0)'],
      [atBoundary(0xd7_ff), 'ucschar ceiling before the surrogate range'],
      [atBoundary(0xe0_00), 'iprivate floor (%xE000), just past the surrogate range'],
      [atBoundary(0xf8_ff), 'iprivate ceiling before ucschar resumes at %xF900'],
      [atBoundary(0xf9_00), 'ucschar resumes after the iprivate gap'],
      [atBoundary(0xfd_cf), 'ucschar ceiling before the %xFDD0-FDEF noncharacter block'],
      [atBoundary(0xfd_f0), 'ucschar resumes after the noncharacter block'],
      [atBoundary(0xff_ef), 'ucschar ceiling before the BMP noncharacters %xFFFE/%xFFFF'],
      [atBoundary(0x1_ff_fd), 'ucschar ceiling of the first supplementary-plane range'],
      [atBoundary(0xe_10_00), 'ucschar resumes after the plane-14 hole'],
      [atBoundary(0xf_00_00), 'iprivate resumes in plane 15'],
      [atBoundary(0x10_ff_fd), 'iprivate ceiling, the last valid Unicode code point'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(true);
    });

    it.each([
      // malformed expression bodies — the RFC 6570 §2 gap this block guards
      ['{}', 'empty expression'],
      ['{a,,b}', 'empty varspec inside the variable list'],
      ['{v:0}', 'zero prefix max-length'],
      ['{v:10000}', 'five-digit prefix max-length'],
      ['{v:01}', 'leading zero in prefix max-length'],
      ['{v:99999}', 'five-digit prefix max-length above the cap'],
      ['{var:}', 'prefix modifier without a max-length'],
      ['{*}', 'explode modifier without a varname'],
      ['{:3}', 'prefix modifier without a varname'],
      ['{a..b}', 'consecutive dots in a varname'],
      ['{a.}', 'trailing dot in a varname'],
      ['{a-b}', 'hyphen is not a varchar'],
      ['{a,b,}', 'trailing comma in the variable list'],
      ['{a,.b}', 'leading dot on a varspec after a comma'],
      ['{var=def}', 'variable default value syntax is not part of RFC 6570 varspec'],
      ['{,+var}', 'reserved operator "+" must be the first character after "{"'],
      ['{var*:3}', 'explode and prefix modifiers are mutually exclusive'],
      ['{var:3*}', 'prefix and explode modifiers are mutually exclusive, in either order'],
      // brace structure
      ['{a{b}', 'nested opening brace'],
      ['{a}}', 'trailing unmatched closing brace'],
      ['}{', 'closing brace before an opening brace'],
      ['foo}bar', 'unmatched closing brace in a literal'],
      ['http://example.com/dictionary/{term:1}/{term', 'unterminated expression'],
      // literal charset — RFC 6570 §2.1 starts literals at %x21, so no C0 control or DEL
      ['foo\u007Fbar', 'a delete character in a literal'],
      ['foo\u0000bar', 'a NUL character in a literal'],
      ['foo\u001Fbar', 'a unit-separator control character in a literal'],
      ['{foo\u007Fbar}', 'a delete character inside an expression body'],
      [atBoundary(0x00_80), "C1 control in a literal (below ucschar's %xA0 floor)"],
      [atBoundary(0x00_9f), "C1 control ceiling, just below ucschar's %xA0 floor"],
      [`a${String.fromCharCode(0xd8_00)}b`, 'lone high surrogate, unpaired'],
      [`a${String.fromCharCode(0xdf_ff)}b`, 'lone low surrogate, unpaired'],
      [atBoundary(0xfd_d0), 'noncharacter, start of the %xFDD0-FDEF block excluded from ucschar'],
      [atBoundary(0xfd_ef), 'noncharacter, end of the %xFDD0-FDEF block'],
      [atBoundary(0xff_fe), 'BMP noncharacter excluded from ucschar'],
      [atBoundary(0xff_ff), 'BMP noncharacter excluded from ucschar'],
      [atBoundary(0x1_ff_fe), 'supplementary-plane noncharacter excluded from ucschar'],
      [atBoundary(0xe_00_00), "plane-14 hole below ucschar's %xE1000 floor"],
      [atBoundary(0xe_0f_ff), "plane-14 hole, just below ucschar's %xE1000 floor"],
      // non-literal ASCII — excluded from LITERAL_CHARS_SRC and not an operator or modifier char
      ['a b', 'space is not a literal char'],
      ['a"b', 'double quote is not a literal char'],
      ['a\\b', 'backslash is not a literal char'],
      ['a<b', 'less-than is not a literal char'],
      ['a>b', 'greater-than is not a literal char'],
      ['a^b', 'caret is not a literal char'],
      ['a`b', 'backtick is not a literal char'],
      ['a|b', 'bare pipe outside an expression is not a literal char'],
      // malformed pct-encoded triplets
      ['a%', 'a bare percent with no hex digits following'],
      ['a%4', 'a percent with a single hex digit and nothing after'],
      ['a%GG', 'a percent followed by two non-hex characters'],
      ['a%b', 'a percent followed by a single hex digit and nothing after'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(false);
    });

    // LITERAL_CHARS_SRC compresses the ABNF's hex ranges into class ranges (`&-;`, `?-[`) — the
    // one fragment in the grammar that is not a 1:1 transcription of a production. Enumerating
    // the whole ASCII range against the ABNF makes that compression assertable, not sampled.
    it('accepts exactly the ASCII characters RFC 6570 §2.1 admits as literals', () => {
      const validator = ZSchema.create();
      const mismatches: string[] = [];
      for (let code = 0; code <= 0x7f; code++) {
        const { valid } = validator.validateSafe(atBoundary(code), uriTemplateSchema);
        if (valid !== isLiteral(code)) {
          mismatches.push(`0x${code.toString(16)} expected ${isLiteral(code)} got ${valid}`);
        }
      }
      expect(mismatches).toEqual([]);
    });

    // Format validators apply to strings only; every other type is vacuously valid.
    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'uri-template' }).valid).toBe(true);
    });
  });

  describe('URI Format Validator', () => {
    const uriSchema = { type: 'string', format: 'uri' };

    it.each([
      ['http://foo.bar/?baz=qux#quux', 'a valid URL with anchor'],
      ['http://foo.com/blah_(wikipedia)_blah#cite-1', 'parentheses in a path'],
      ['http://foo.bar/?q=Test%20URL-encoded%20stuff', 'percent-encoded query'],
      ['http://xn--nw2a.xn--j6w193g/', 'punycode host'],
      ["http://-.~_!$&'()*+,;=:%40:80%2f::::::@example.com", 'userinfo of sub-delims, colons and pct-encoded'],
      ['http://223.255.255.254', 'IPv4 host'],
      ['ftp://ftp.is.co.za/rfc/rfc1808.txt', 'ftp scheme'],
      ['ldap://[2001:db8::7]/c=GB?objectClass?one', 'IPv6 IP-literal host'],
      ['mailto:John.Doe@example.com', 'path-rootless with an at-sign'],
      ['news:comp.infosystems.www.servers.unix', 'path-rootless'],
      ['tel:+1-816-555-1212', 'plus is a sub-delim'],
      ['urn:oasis:names:specification:docbook:dtd:xml:4.1.2', 'colons are pchar in a rootless path'],
      // RFC 3986 §3.2.2 orders `host` as `IP-literal / IPv4address / reg-name`, and every
      // IPv4address is also a well-formed reg-name, so a quad that fails `dec-octet` falls
      // through to reg-name and is still a valid host.
      ['http://087.10.0.1/', 'leading-zero quad is a valid reg-name'],
      ['http://999.999.999.999/', 'out-of-bounds quad is a valid reg-name'],
      ['http://x.com/?arr%5B%5D=1', 'percent-encoded brackets in a query'],
      // Structural productions the grammar supports but the upstream suite never exercises.
      ['mailto:', 'path-empty — the hier-part alternation is optional'],
      ['urn:/a/b', 'path-absolute under a scheme'],
      ['http://', 'reg-name accepts zero repetitions, so the authority may be empty'],
      ['http://example.com:/path', 'port = *DIGIT, so an empty port is well-formed'],
      // IPvFuture accepts either case of the version letter; only "V" was covered before.
      ['http://[v1.fe]', 'lowercase IPvFuture version letter'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, uriSchema).valid).toBe(true);
    });

    it.each([
      ['//foo.bar/?baz=qux#quux', 'protocol-relative reference is not a URI'],
      ['/abc', 'relative reference is not a URI'],
      ['abc', 'bare word is not a URI'],
      ['\\\\WINDOWS\\fileshare', 'backslashes are in no production'],
      ['http:// shouldfail.com', 'space in the authority'],
      [':// should fail', 'missing scheme'],
      ['bar,baz:foo', 'comma is not a scheme character'],
      ['1http://example.com', 'scheme must start with a letter'],
      ['ht_tp://example.com', 'underscore is not a scheme character'],
      ['https://[@example.org/test.txt', 'unterminated IP-literal'],
      ['https://example.org/foobar®.txt', 'non-ASCII is rejected by the URI grammar itself'],
      ['https://example.org/foobar\\.txt', 'backslash in a path'],
      ['https://example.org/foobar".txt', 'double quote in a path'],
      ['https://example.org/foobar<>.txt', 'angle brackets in a path'],
      ['https://example.org/foobar{}.txt', 'braces in a path'],
      ['https://example.org/foobar^.txt', 'caret in a path'],
      ['https://example.org/foobar`.txt', 'backtick in a path'],
      ['https://example.org/foo bar.txt', 'space in a path'],
      ['https://example.org/foobar|.txt', 'pipe in a path'],
      ['http://example.com/%6G', 'percent-encoding with a non-hex digit'],
      ['http://example.com/%A', 'incomplete percent-encoding triplet'],
      ['http://example.com/%', 'lone percent sign'],
      ['http://example.com:abc/path', 'non-numeric port'],
      ['http://[::ffff:01.2.3.4]', 'leading zero in an IPv6-embedded IPv4 quad'],
      // A single slash makes this `path-absolute`, so there is no authority for an
      // IP-literal to sit in — the brackets are just characters in a path segment.
      ['http:/[::1]', 'brackets in a path segment, not an authority'],
      // `[` and `]` are gen-delims admitted only by `IP-literal`, so raw brackets in a
      // query are not RFC 3986 conformant even though they are common in the wild —
      // callers percent-encode them.
      ['http://x.com/?arr[]=1', 'raw brackets in a query'],
      // IP-literal bracket contents are checked semantically after the grammar matches.
      ['http://[]', 'empty IP-literal'],
      ['http://[fe80::1%eth0]', 'RFC 4007 zone id is not part of RFC 3986 IPv6address'],
      // IPvFuture = "v" 1*HEXDIG "." 1*( unreserved / sub-delims / ":" ). Every part of that is
      // load-bearing; without these the regex is only ever exercised in the accept direction.
      ['http://[v1]', 'IPvFuture without the separating dot'],
      ['http://[v.1]', 'IPvFuture with no hex digit before the dot'],
      ['http://[vZZ.1]', 'IPvFuture with a non-hex version'],
      ['http://[v1.]', 'IPvFuture with an empty trailer'],
      // Brackets are gen-delims: no production but IP-literal admits them. This is the invariant
      // the whole-string bracket scan in isValidAuthorityIpLiteral depends on.
      ['http://us[er@example.com/', 'bracket in userinfo'],
      ['http://example.com/#fr[ag]', 'bracket in a fragment'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, uriSchema).valid).toBe(false);
    });

    // Format validators apply to strings only; every other type is vacuously valid.
    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'uri' }).valid).toBe(true);
    });
  });

  describe('URI Reference Format Validator', () => {
    const uriReferenceSchema = { type: 'string', format: 'uri-reference' };

    it.each([
      ['http://foo.bar/?baz=qux#quux', 'a full URI is also a URI-reference'],
      ['//foo.bar/?baz=qux#quux', 'network-path reference'],
      ['/abc', 'absolute-path reference'],
      ['abc', 'relative-path reference'],
      ['#fragment', 'fragment-only reference'],
      ['', 'empty reference is path-empty'],
      ['?query=1', 'query-only reference'],
      ['//', 'network-path reference with an empty authority'],
      // RFC 3986 §3.3 `path-noscheme` begins with `segment-nz-nc`, which exists solely to
      // forbid a colon in the first segment; later segments are plain `segment = *pchar`,
      // which does admit one. Contrast with the rejected `1:b` below.
      ['./this:that', 'a colon is legal after a first segment that has none'],
      ['http://087.10.0.1/', 'leading-zero quad is a valid reg-name'],
      ['http://999.999.999.999/', 'out-of-bounds quad is a valid reg-name'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, uriReferenceSchema).valid).toBe(true);
    });

    it.each([
      ['\\\\WINDOWS\\fileshare', 'backslashes are in no production'],
      ['#frag\\ment', 'backslash in a fragment'],
      ['/foobar®.txt', 'non-ASCII'],
      ['https://example.org/foobar\\.txt', 'backslash in a path'],
      ['/%zz', 'incomplete percent-encoding'],
      ['/a"b', 'double quote in a path'],
      ['/[::1]', 'brackets outside an authority'],
      ['//example.com:abc/p', 'non-numeric port'],
      ['//a@b@example.com/', 'more than one at-sign in the authority'],
      ['//[::ffff:192.168.0.01]/p', 'leading zero in the IPv4 part of an IPv6 literal'],
      // Mirror image of the accepted `./this:that` above: `path-noscheme`'s first segment
      // is `segment-nz-nc`, which forbids a colon. `1:b` cannot be read as a scheme either,
      // since a scheme must start with ALPHA.
      ['1:b', 'colon in the first segment of a relative-path reference'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, uriReferenceSchema).valid).toBe(false);
    });

    // Format validators apply to strings only; every other type is vacuously valid.
    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'uri-reference' }).valid).toBe(true);
    });

    // The [ userinfo "@" ] host split is the one place the grammar's character classes overlap:
    // userinfo's class is a superset of reg-name's, and only the "@" disambiguates where the
    // split falls. This is the construct most likely to degrade if the authority production is
    // ever edited, so assert the scaling rather than a single wall-clock ceiling — a
    // linear-to-quadratic regression at one input size can still land under a fixed bound.
    it.runIf(hasPreciseTimer)('rejects an adversarial userinfo/host split without super-linear blowup', () => {
      const small = timeAdversarialSplit(25_000);
      const large = timeAdversarialSplit(100_000);
      // 4x the input. Linear predicts ~4x, quadratic ~16x. The bound sits between the two so it
      // catches a genuine complexity change while tolerating timer noise on a loaded machine.
      expect(large / small).toBeLessThan(10);
    });
  });

  describe('IRI Format Validator', () => {
    const iriSchema = { type: 'string', format: 'iri' };

    it.each([
      ['http://ƒøø.ßår/?∂éœ=πîx#πîüx', 'non-ASCII in host, query and fragment'],
      ['http://ƒøø.com/blah_(wîkïpédiå)_blah#ßité-1', 'parentheses and non-ASCII'],
      ['http://ƒøø.ßår/?q=Test%20URL-encoded%20stuff', 'percent-encoding in an IRI'],
      ['http://[2001:0db8:85a3:0000:0000:8a2e:0370:7334]', 'full IPv6 literal'],
      ['http://[2001:db8::1]', 'compressed IPv6 literal'],
      // RFC 5234 §2.3 makes ABNF string literals case-insensitive, so the "v" of
      // IPvFuture matches "V" too.
      ['http://[V1.fe]', 'uppercase IPvFuture version letter'],
      ['http://192.168.0.1/p', 'IPv4 host'],
      ['urn:example:resource', 'path-rootless'],
      ['file:/etc/hosts', 'path-absolute'],
      ['http://ƒøø.ßår/\u{10300}', 'supplementary-plane ucschar in a path'],
      ['http://ƒøø.ßår/?q=\u{F0000}', 'supplementary-plane iprivate in a query'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, iriSchema).valid).toBe(true);
    });

    it.each([
      ['/abc', 'relative reference is not an IRI'],
      ['\\\\WINDOWS\\filëßåré', 'backslashes'],
      ['âππ', 'bare word is not an IRI'],
      ['http://2001:0db8:85a3:0000:0000:8a2e:0370:7334', 'IPv6 without enclosing brackets'],
      ['http://[::ffff:192.168.0.01]', 'leading zero in an IPv6-embedded IPv4 quad'],
      ['http://ƒøø.ßår/\n', 'trailing newline'],
      // The important asymmetry: RFC 3987 §2.2 widens `iquery` with `iprivate` but leaves
      // `ipath` and `ifragment` alone, so the same code point is valid after `?` and invalid
      // after `#` (see the accepted supplementary-plane iprivate query case above).
      ['http://ƒøø.ßår/#\u{F0000}', 'iprivate is not permitted in a fragment'],
      ['http://ƒøø.ßår/\u{F0000}', 'iprivate is not permitted in a path'],
      // ucschar starts at U+00A0; the code point just below it must still be rejected.
      ['http://\u009F.example.com/', 'U+009F sits just below the ucschar range'],
      // The widened classes do not relax percent-encoding, which stays shared with RFC 3986.
      ['http://example.com/%ZZ', 'percent-encoding with non-hex digits in an IRI'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, iriSchema).valid).toBe(false);
    });

    // Format validators apply to strings only; every other type is vacuously valid.
    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'iri' }).valid).toBe(true);
    });
  });

  describe('IRI Reference Format Validator', () => {
    const iriReferenceSchema = { type: 'string', format: 'iri-reference' };

    it.each([
      ['http://ƒøø.ßår/?∂éœ=πîx#πîüx', 'a full IRI is also an IRI-reference'],
      ['//ƒøø.ßår/?∂éœ=πîx#πîüx', 'network-path reference'],
      ['/âππ', 'absolute-path reference'],
      ['âππ', 'relative-path reference'],
      ['#ƒrägmênt', 'fragment-only reference'],
      // The segment-colon rule must survive the widened iunreserved class — same discriminator
      // as the uri-reference block, with a non-ASCII segment.
      ['./this:β', 'colon after a first segment that has none'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, iriReferenceSchema).valid).toBe(true);
    });

    it.each([
      ['\\\\WINDOWS\\filëßåré', 'backslashes'],
      ['#ƒräg\\mênt', 'backslash in a fragment'],
      ['1:β', 'colon in the first segment of a relative-path reference'],
      ['/à[1]', 'bracket outside an authority'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, iriReferenceSchema).valid).toBe(false);
    });

    // Format validators apply to strings only; every other type is vacuously valid.
    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'iri-reference' }).valid).toBe(true);
    });
  });

  describe('Email Format Validator', () => {
    const emailSchema = { type: 'string', format: 'email' };

    it.each([
      ['test@io', 'a single-label domain is a valid address (RFC 5321)'],
      ['test@255.255.255.255', 'an unbracketed IPv4 domain'],
      ['"test"@iana.org', 'a quoted local part'],
      ['a@[IPv6:::1]', 'an IPv6 address literal, which uses the bracketed-literal path'],
      ['a@[ipv6:::1]', 'a lowercase IPv6 tag in an address literal'],
      ['a@[IPV6:::1]', 'an upper-case IPv6 tag in an address literal'],
      ['a@[iPv6:::1]', 'a mixed-case IPv6 tag in an address literal'],
      ['a@[IPv6:fe80::1%eth0]', 'an IPv6 address with a zone id'],
      ['"a b"@[IPv6:::1]', 'a quoted local part in an address literal'],
      ['a.b@[IPv6:2001:db8::1]', 'a longer IPv6 address in an address literal'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, emailSchema).valid).toBe(true);
    });

    // The ASCII `email` format is ASCII-only (RFC 5321/5322); Unicode addresses are
    // `idn-email`. The first three rows are each accepted by validator.js on their own,
    // so together they pin the up-front non-ASCII rejection rather than any isEmail option.
    it.each([
      ['a\u00E9@iana.org', 'a non-ASCII character in the local part'],
      ['a@\u00E9.org', 'a non-ASCII character in the domain'],
      ['"test\\\u00A9"@iana.org', 'a non-ASCII character in a quoted pair'],
      ['a\uFF20iana.org', 'a fullwidth commercial at is not a separator'],
      ['test@.iana.org', 'a domain starting with a dot is still rejected without require_tld'],
      ['test@iana.org.', 'a domain ending with a dot is still rejected without require_tld'],
      ['test@iana..com', 'two subsequent dots in the domain are still rejected'],
      ['test@-iana.org', 'a domain label starting with a hyphen'],
      ['a@[1.2.3]', 'an IPv4 address literal with three octets'],
      ['@[IPv6:::1]', 'an address literal without a local part'],
      ['a@[IPv6:]', 'an address literal with an empty address'],
      ['a@[IPv6:::1]]', 'a bracket after the address literal'],
      ['a@[IPv6:::1', 'an address literal without a closing bracket'],
      ['a@[IPv6:::g]', 'an address literal that is not an IPv6 address'],
      ['"a\nb"@[IPv6:::1]', 'a line feed inside a quoted local part'],
      ['"a\rb"@[IPv6:::1]', 'a carriage return inside a quoted local part'],
      ['a@[IPv6:::1]@[IPv6:::1]', 'two address literals'],
      ['a@[IPv6:::1@[IPv6:]', 'an empty address literal after an address literal'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, emailSchema).valid).toBe(false);
    });

    // Format validators apply to strings only; every other type is vacuously valid.
    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'email' }).valid).toBe(true);
    });
  });

  describe('IDN Email Format Validator', () => {
    const idnEmailSchema = { type: 'string', format: 'idn-email' };

    it('accepts only atext, and a dot between atoms, among ASCII characters in an unquoted local part', () => {
      const validator = ZSchema.create();
      const atext = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'*+-/=?^_`{|}~";
      const letter = String.fromCharCode(0x3_b4);
      const mismatches: string[] = [];
      for (let code = 0; code < 128; code++) {
        const char = String.fromCharCode(code);
        const cases = [
          ['start', `${char}${letter}${letter}`],
          ['middle', `${letter}${char}${letter}`],
          ['end', `${letter}${letter}${char}`],
        ];
        for (const [position, localPart] of cases) {
          const expected = atext.includes(char) || (char === '.' && position === 'middle');
          if (validator.validateSafe(`${localPart}@example.com`, idnEmailSchema).valid !== expected) {
            mismatches.push(`code ${code} at the ${position}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
    });

    it('rejects a long dot-string with two consecutive dots near the end', () => {
      const validator = ZSchema.create();
      const data = `${'a.'.repeat(100_000)}.a@example.com`;
      expect(validator.validateSafe(data, idnEmailSchema).valid).toBe(false);
    });
  });

  describe('Relative JSON Pointer Format Validator', () => {
    const relativeSchema = { type: 'string', format: 'relative-json-pointer' };

    it.each([
      ['0', 'zero'],
      ['1', 'a single non-zero digit'],
      ['120', 'a multi-digit integer'],
      ['0#', 'zero followed by a hash'],
      ['12#', 'an integer followed by a hash'],
      ['0/a', 'zero followed by a JSON Pointer'],
      ['10/a~0b~1c', 'a JSON Pointer with escaped tildes and slashes'],
      ['1/', 'a JSON Pointer with an empty token'],
      ['0//', 'a JSON Pointer with two empty tokens'],
      ['0/a\nb', 'a line feed inside a token'],
      [`0/a${String.fromCharCode(0x20_28)}`, 'a line separator after a token'],
      ['0/\n', 'a token that is only a line feed'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, relativeSchema).valid).toBe(true);
    });

    it.each([
      ['', 'the empty string'],
      ['01', 'a leading zero'],
      ['01/a', 'a leading zero before a JSON Pointer'],
      ['0123', 'several leading digits after a zero'],
      ['-1', 'a negative integer'],
      ['+1/a', 'a plus sign before the integer'],
      ['0##', 'two hashes'],
      ['1#/a', 'a hash followed by a JSON Pointer'],
      ['0/~', 'a tilde without an escape digit'],
      ['0/~2', 'a tilde followed by an invalid escape digit'],
      ['a', 'no integer prefix'],
      ['1\n', 'a line feed after the integer'],
      ['0#\n', 'a line feed after the hash'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, relativeSchema).valid).toBe(false);
    });

    // Format validators apply to strings only; every other type is vacuously valid.
    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'relative-json-pointer' }).valid).toBe(true);
    });
  });

  describe('Hostname Format Validator', () => {
    const hostnameSchema = { type: 'string', format: 'hostname' };

    it.each([
      ['www.example.com', 'a plain hostname'],
      ['xn--nxasmq6b', 'an A-label whose decoded U-label is valid'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, hostnameSchema).valid).toBe(true);
    });

    // The UTS 46 mapping step belongs to `idn-hostname` only: the plain `hostname`
    // format rejects every non-ASCII code point outright, so neither the fullwidth
    // full stop nor the KELVIN SIGN may be mapped into an ASCII hostname here.
    it.each([
      ['example\uFF0Ecom', 'a fullwidth full stop is not mapped to a label separator'],
      ['\u212Aelvin.example.com', 'the KELVIN SIGN is not case-mapped to "k"'],
      ['-hostname', 'a label starting with a hyphen'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, hostnameSchema).valid).toBe(false);
    });

    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'hostname' }).valid).toBe(true);
    });
  });

  describe('IDN Hostname Format Validator', () => {
    const idnHostnameSchema = { type: 'string', format: 'idn-hostname' };

    it.each([
      // UTS 46 mapping step (section 4 step 1), nontransitional.
      ['a\u200Bb', 'an ignored ZERO WIDTH SPACE is deleted by the mapping'],
      ['a\u00ADb', 'an ignored SOFT HYPHEN is deleted by the mapping'],
      // U+FFA0 is ignored, so it must be deleted before the compatibility fold --
      // NFKC would otherwise turn it into U+1160 instead of removing it.
      ['a\uFFA0b', 'HALFWIDTH HANGUL FILLER is ignored, not width-folded'],
      ['\uFF41'.repeat(63), 'a label of 63 fullwidth letters is 63 octets after mapping'],
      ['\uFF58\uFF4E--nxasmq6b', 'an ACE prefix produced by the mapping decodes as an A-label'],
      ['\uFF11\uFF12\uFF13', 'fullwidth digits map to ASCII digits'],
      ['cafe\u0301.com', 'a non-NFC U-label is normalised to NFC'],
      // Per-code-point NFKC leaves a combining mark behind; the final NFC composes it.
      ['\uFF76\uFF9E', 'halfwidth katakana plus a sound mark compose to U+30AC'],
      ['\u212Aelvin', 'the KELVIN SIGN case-maps to "k"'],
      ['\u337F.com', 'SQUARE CORPORATION maps to its four-ideograph sequence'],
      ['Example.COM', 'uppercase ASCII takes the ASCII case-mapping fast path'],
      ['xn--NXASMQ6B', 'an A-label with an uppercase Punycode body'],
      // Nontransitional processing: these deviations must survive the mapping. Case
      // *folding* would turn U+00DF into "ss" and U+03C2 into sigma.
      ['\u00DF\u03C2\u0F0B\u3007', 'the U+00DF and U+03C2 deviations are preserved'],
      ['\u0915\u094D\u200C\u0937', 'ZWNJ is a deviation, not ignored, so CONTEXTJ still sees it'],
      ['\u0915\u094D\u200D\u0937', 'ZWJ is a deviation, not ignored, so CONTEXTJ still sees it'],
      // U+FF61 and U+FF0E are the only two UTS 46 `mapped` code points whose fold
      // output contains a label separator, so the separator guard must not swallow
      // them -- IDN_SEPARATOR_REGEX turns both into '.'.
      ['a\uFF61b', 'a fullwidth halfwidth ideographic full stop separates labels'],
      ['a\uFF0Eb', 'a fullwidth full stop separates labels'],
      ['a\u3002b', 'an ideographic full stop separates labels'],
      ['\u1FB3', 'U+1FB3 maps to alpha + iota via the U+0345 rule'],
    ])('should accept %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, idnHostnameSchema).valid).toBe(true);
    });

    it.each([
      // These four guard against deriving the ignored set from the
      // Default_Ignorable_Code_Point property: 3880 Default_Ignorable code points are
      // DISALLOWED rather than ignored, and deleting the bidi controls below would
      // accept spoofed hostnames. No JSON-Schema-Test-Suite case covers this, so
      // these rows are the only thing that fails if the set is ever "simplified".
      ['a\u202Eb', 'RIGHT-TO-LEFT OVERRIDE is DISALLOWED, not ignored'],
      ['a\u202Ab', 'LEFT-TO-RIGHT EMBEDDING is DISALLOWED, not ignored'],
      ['a\u200Eb', 'LEFT-TO-RIGHT MARK is DISALLOWED, not ignored'],
      ['a\u061Cb', 'ARABIC LETTER MARK is DISALLOWED, not ignored'],
      // The compatibility fold must never introduce a label separator.
      ['a\u2024b', 'ONE DOT LEADER must not be folded into a label separator'],
      ['a\uFE52b', 'SMALL FULL STOP must not be folded into a label separator'],
      ['a\u2026b', 'HORIZONTAL ELLIPSIS must not be folded into label separators'],
      ['\uFDFA.com', 'an Arabic ligature folding to a sequence containing spaces'],
      ['a\uFFE3b', 'FULLWIDTH MACRON folds to a space, which is DISALLOWED'],
      // A label the mapping empties is invalid (UTS 46 VerifyDnsLength).
      ['\u200B', 'a hostname that is empty after mapping'],
      ['a.\u200B.b', 'a label that is empty after mapping'],
      ['\uFF41'.repeat(64), 'a label of 64 fullwidth letters exceeds 63 octets after mapping'],
      // The fold must not introduce a NON-ASCII separator either: U+FE12 is
      // DISALLOWED but folds to U+3002, which IDN_SEPARATOR_REGEX would then treat
      // as a label break. Guarding only the ASCII '.' let this through.
      ['a\uFE12b', 'U+FE12 must not forge an ideographic full stop separator'],
      // UTS 46 maps U+0345 to U+03B9; leaving it in place understates both its Bidi
      // class (NSM where an L letter belongs) and the label length.
      ['\u05D0\u0345', 'alef + U+0345 is R+L and must fail the Bidi rule'],
      ['\u1FB3'.repeat(29), '29 x U+1FB3 expands to a 65-octet A-label'],
      // RFC 5891 section 5.4 -- a decoded U-label must be in NFC form. The mapping
      // step cannot catch this: an A-label is pure ASCII and passes through untouched.
      ['xn--u-ccb.com', 'an A-label decoding to U+0075 U+0308 rather than U+00FC'],
      ['XN--aa---o47jg78q', 'lowercasing does not rescue hyphens in positions 3 and 4'],
    ])('should reject %j (%s)', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, idnHostnameSchema).valid).toBe(false);
    });

    it.each([12, 13.7, {}, [], false, null])('should ignore non-string input %j', (data) => {
      const validator = ZSchema.create();
      expect(validator.validateSafe(data, { format: 'idn-hostname' }).valid).toBe(true);
    });
  });

  // Reaches into src/utils/rfc-3986.ts on purpose, unlike every block above: this pins a property
  // of the grammar sources themselves, not the behaviour of a registered format.
  describe('URI Grammar Source Invariants', () => {
    // The `u` flag is derived from the class bodies rather than passed in. Getting that wrong is
    // silent rather than loud: outside `u` mode a `\u{...}` escape is an identity escape, so the
    // range would compile as the literal characters "u{...}" and simply match less. Assert the
    // derivation behaviourally, since there is no exception to catch.
    it('derives the u flag from the class bodies', () => {
      const astral = buildUriPredicates({
        unreservedChars: `${UNRESERVED_CHARS_SRC}\\u{10000}-\\u{1FFFD}`,
      });
      expect(astral.isAbsolute('http://example.com/\u{10300}')).toBe(true);
      // The unextended ASCII grammar must not accept the same input.
      const ascii = buildUriPredicates({ unreservedChars: UNRESERVED_CHARS_SRC });
      expect(ascii.isAbsolute('http://example.com/\u{10300}')).toBe(false);
    });

    it('keeps the shared ASCII class bodies safe to compile under the u flag', () => {
      expect(() => new RegExp(`[${UNRESERVED_CHARS_SRC}]`, 'u')).not.toThrow();
    });

    it('pairs the IP-literal check with the grammar in both predicates', () => {
      const { isAbsolute, isReference } = buildUriPredicates({ unreservedChars: UNRESERVED_CHARS_SRC });
      // Matches the grammar (bracketed host) but is not a valid IPv6address, so only the paired
      // semantic check can reject it.
      expect(isAbsolute('http://[::ffff:01.2.3.4]')).toBe(false);
      expect(isReference('//[::ffff:01.2.3.4]/p')).toBe(false);
    });
  });

  // The only regression net for backtracking linearity in src/utils/rfc-6570.ts: that grammar is
  // deliberately not gated behind safe-regex2 (see the rationale at the top of that file), so these
  // adversarial inputs completing inside the default vitest timeout is the signal being asserted —
  // no wall-clock assertion, since an absolute bound is either vacuous or flaky across engines.
  describe('URI Template Grammar Backtracking Linearity', () => {
    const uriTemplateSchema = { type: 'string', format: 'uri-template' };

    it('accepts a long run of literal characters', () => {
      const validator = ZSchema.create();
      const data = 'a'.repeat(100_000);
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(true);
    });

    it('rejects a long unterminated variable list (comma-separated)', () => {
      const validator = ZSchema.create();
      const data = `{${'a,'.repeat(50_000)}`;
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(false);
    });

    it('rejects a long unterminated dotted varname', () => {
      const validator = ZSchema.create();
      const data = `{${'a.'.repeat(50_000)}a`;
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(false);
    });

    it('rejects a long run of bare percent signs', () => {
      const validator = ZSchema.create();
      const data = '%'.repeat(100_000);
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(false);
    });

    it('rejects a long run of pct-encoded triplets followed by a truncated one', () => {
      const validator = ZSchema.create();
      const data = `${'%41'.repeat(50_000)}%4`;
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(false);
    });

    it('rejects a long run of expressions followed by a malformed one', () => {
      const validator = ZSchema.create();
      const data = `${'{a}'.repeat(50_000)}{a,a,a`;
      expect(validator.validateSafe(data, uriTemplateSchema).valid).toBe(false);
    });
  });

  describe('Email Format Validator: long values', () => {
    const emailSchema = { type: 'string', format: 'email' };

    it('rejects a long run of address-literal tags', () => {
      const validator = ZSchema.create();
      const data = `a${'@[IPv6:'.repeat(60_000)}`;
      expect(validator.validateSafe(data, emailSchema).valid).toBe(false);
    });

    it('rejects a long run of address-literal tags with a closing bracket', () => {
      const validator = ZSchema.create();
      const data = `a${'@[IPv6:'.repeat(60_000)}]`;
      expect(validator.validateSafe(data, emailSchema).valid).toBe(false);
    });

    it('rejects a long address literal', () => {
      const validator = ZSchema.create();
      const data = `a@[IPv6:${'1:'.repeat(200_000)}]`;
      expect(validator.validateSafe(data, emailSchema).valid).toBe(false);
    });

    it('rejects a long local part', () => {
      const validator = ZSchema.create();
      const data = `${'a'.repeat(400_000)}@[IPv6:::1]`;
      expect(validator.validateSafe(data, emailSchema).valid).toBe(false);
    });
  });

  describe('Relative JSON Pointer Format Validator: long values', () => {
    const relativeSchema = { type: 'string', format: 'relative-json-pointer' };

    it('rejects a long integer prefix followed by a line feed', () => {
      const validator = ZSchema.create();
      const data = `${'1'.repeat(400_000)}\n`;
      expect(validator.validateSafe(data, relativeSchema).valid).toBe(false);
    });

    it('accepts a long integer prefix followed by a pointer', () => {
      const validator = ZSchema.create();
      const data = `${'1'.repeat(400_000)}/a`;
      expect(validator.validateSafe(data, relativeSchema).valid).toBe(true);
    });
  });
});
