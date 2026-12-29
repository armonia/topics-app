/**
 * @covers BROWSER-HISTORY-02
 */
import { describe, expect, test } from 'bun:test';
import { carriesSecret } from './urlSecrets';

describe('carriesSecret', () => {
  test('codes, tokens, keys and passwords, wherever they ride', () => {
    for (const url of [
      'https://a.test/callback?code=abc&state=1',
      'https://a.test/?access_token=abc',
      'https://a.test/?accessToken=abc',
      'https://a.test/?x-api-key=abc',
      'https://a.test/?key=abc',
      'https://a.test/?new_password=abc',
      'https://s3.test/f.pdf?X-Amz-Signature=abc',
      'https://a.test/#access_token=abc&token_type=bearer',
      'https://a.test/#/reset?token=abc',
      'https://ann:pw@a.test/',
      'https://a.test/v/eyJhbGciOiJI.eyJzdWIiOiIx.sig',
    ]) expect(carriesSecret(url), url).toBe(true);
  });

  test('an ordinary address is kept', () => {
    for (const url of [
      'https://a.test/keys/monkey?q=token',
      'https://a.test/?keyword=x&country_code=it&page=2',
      'https://a.test/?code=',
      'https://a.test/docs#code',
      'about:blank',
      'not an address',
    ]) expect(carriesSecret(url), url).toBe(false);
  });
});
