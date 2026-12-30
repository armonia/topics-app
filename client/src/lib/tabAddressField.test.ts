// @covers TABSHEET-01
import { describe, expect, it } from 'bun:test';
import { fieldSpan, fieldTarget } from './tabAddressField';

const at = (left: number, width: number) => ({ left, right: left + width });

describe('the width of a tab while its address is edited', () => {
  const row = { left: 260, right: 1440 };

  it('grows to 640 to the right and keeps its left edge', () => {
    expect(fieldSpan(at(300, 181), row, row)).toEqual({ left: 300, width: 640 });
  });
  it('takes the room there is down to 420', () => {
    expect(fieldSpan(at(1000, 181), row, row)).toEqual({ left: 1000, width: 440 });
  });
  it('with less than that grows to the left, inside the row', () => {
    expect(fieldSpan(at(1200, 181), row, row)).toEqual({ left: 800, width: 640 });
  });
  it('never crosses the left edge of the row', () => {
    const narrow = { left: 300, right: 834 };
    expect(fieldSpan(at(700, 120), narrow, narrow)).toEqual({ left: 300, width: 534 });
  });
  it('a tab already wider keeps its width', () => {
    expect(fieldSpan(at(300, 969), { left: 260, right: 3440 }, row)).toEqual({ left: 300, width: 969 });
  });
  it('a row too narrow for the field borrows the rows beside it', () => {
    expect(fieldSpan(at(1100, 120), { left: 1080, right: 1440 }, row)).toEqual({ left: 800, width: 640 });
  });
  it('alone on a phone it takes the row', () => {
    const phone = { left: 48, right: 340 };
    expect(fieldSpan(at(48, 292), phone, phone)).toEqual({ left: 48, width: 292 });
  });
});

describe('where the text of the field goes', () => {
  const page = 'https://www.example.com/docs?a=1';

  it('left as it was, it is the whole address of the page', () => {
    expect(fieldTarget('example.com/docs?a=1', page)).toBe(page);
  });
  it('with only the path edited, the host stays the one of the page', () => {
    expect(fieldTarget('example.com/other', page)).toBe('https://www.example.com/other');
  });
  it('a port keeps the scheme that was written', () => {
    expect(fieldTarget('http://localhost:5173/b', 'http://localhost:5173/a')).toBe('http://localhost:5173/b');
  });
  it('a host that only begins the same is another host', () => {
    expect(fieldTarget('example.com.test/x', page)).toBe('https://example.com.test/x');
  });
  it('words are a search', () => {
    expect(fieldTarget('two words', page)).toContain('/search?q=two%20words');
  });
  it('without a page the text stands alone', () => {
    expect(fieldTarget('example.com', '')).toBe('https://example.com');
  });
});
