/**
 * "Show in Finder" only where the Finder that opens is in front of whoever
 * clicked: the desktop shell on a loopback server.
 *
 * @covers FILE-03, FILE-31
 */
import { describe, expect, test } from 'bun:test';
import { revealLabelKey, revealOffered } from './revealInFinder';

describe('revealOffered', () => {
  test('the desktop shell on the same machine offers it', () => {
    expect(revealOffered('tauri', 'http://127.0.0.1:13333')).toBe(true);
    expect(revealOffered('tauri', 'http://localhost:3333')).toBe(true);
  });

  test('a web client (phone, other computer, LAN) does not: the server would open Finder on its own Mac', () => {
    expect(revealOffered('web', '')).toBe(false);
    expect(revealOffered('web', 'https://192.168.1.2:3333')).toBe(false);
  });

  test('a desktop shell reaching a server elsewhere does not', () => {
    expect(revealOffered('tauri', 'https://192.168.1.2:3333')).toBe(false);
    expect(revealOffered('tauri', 'not a url')).toBe(false);
  });
});

test('the row names the file manager of the system in front of the person', () => {
  expect(revealLabelKey('MacIntel')).toBe('files.menu.revealInFinder');
  expect(revealLabelKey('Win32')).toBe('files.menu.revealInExplorer');
  expect(revealLabelKey('Linux x86_64')).toBe('files.menu.revealInFileManager');
});
