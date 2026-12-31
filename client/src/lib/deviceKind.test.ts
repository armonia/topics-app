/** @covers SETPAGE-11 */
import { describe, expect, test } from 'bun:test';
import { deviceKind } from './deviceKind';

const WEBKIT = 'AppleWebKit/605.1.15 (KHTML, like Gecko)';
const IPHONE = `Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) ${WEBKIT}`;
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0';

describe('SETPAGE-11: a device says what it is', () => {
  for (const [ua, says] of [
    [`${IPHONE} Version/18.5 Mobile/15E148 Safari/604.1`, 'Safari, iOS'],
    [`${IPHONE} CriOS/140.0 Mobile/15E148 Safari/604.1`, 'Chrome, iOS'],
    [`${IPHONE} Mobile/15E148`, 'App, iOS'],
    [`${MAC} ${WEBKIT}`, 'App, macOS'],
    [`${MAC} ${WEBKIT} Version/18.5 Safari/605.1.15`, 'Safari, macOS'],
    [`${MAC} ${CHROME} Safari/537.36`, 'Chrome, macOS'],
    [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36 Edg/140.0`, 'Edge, Windows'],
    [`Mozilla/5.0 (Linux; Android 15) ${CHROME} Mobile Safari/537.36`, 'Chrome, Android'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0', 'Firefox, Linux'],
    ['Mozilla/5.0 (Linux; Android 15) Mobile', 'Android'],
    ['curl/8.0', null],
    ['Topics/9.9.9 (studio)', null],
    [null, null],
  ] as const) test(`${ua ?? 'nothing'} is ${says}`, () => expect(deviceKind(ua, 'App')).toBe(says));
});
