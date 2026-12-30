// @covers TABSHEET-01
import { describe, expect, it } from 'bun:test';
import { clearOfNeighbours, fieldSpan, fieldTarget, seenPagesFirst } from './tabAddressField';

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

describe('the tabs beside a field', () => {
  const row = { left: 0, right: 1184 };
  it('stops before the tab it would cut, while it keeps its least width', () => {
    expect(clearOfNeighbours({ left: 0, width: 640 }, [at(0, 200), at(206, 200), at(500, 200)], row)).toEqual({ left: 0, width: 494 });
  });
  it('covers it whole when stopping would leave too little', () => {
    expect(clearOfNeighbours({ left: 0, width: 640 }, [at(206, 200), at(412, 320)], row)).toEqual({ left: 0, width: 732 });
  });
  it('covers the one cut on the left whole, never past the row', () => {
    expect(clearOfNeighbours({ left: 544, width: 640 }, [at(400, 200), at(606, 200)], row)).toEqual({ left: 400, width: 784 });
  });
  it('is left alone when it cuts nobody', () => {
    expect(clearOfNeighbours({ left: 0, width: 640 }, [at(206, 200), at(646, 200)], row)).toEqual({ left: 0, width: 640 });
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

describe('what comes first while a word is typed', () => {
  const web = { kind: 'web' };
  const orders = { kind: 'url', name: 'Ordini spediti', url: 'https://shop.test/ordini/spediti' };
  const returns = { kind: 'tab', name: 'Resi', url: 'https://shop.test/ordini/resi' };
  const other = { kind: 'url', name: 'Coordinate', url: 'https://maps.test/' };

  it('a page seen or open whose word begins with it, then the search', () => {
    expect(seenPagesFirst([web, returns, orders], 'ordini')).toEqual([returns, orders, web]);
  });
  it('a match in the middle of a word keeps the search first', () => {
    expect(seenPagesFirst([web, other], 'ordin')).toEqual([web, other]);
  });
  it('a looser match stays under the search', () => {
    expect(seenPagesFirst([web, other, orders], 'ordin')).toEqual([orders, web, other]);
  });
  it('an address is not a search: its order is left alone', () => {
    expect(seenPagesFirst([orders, returns], 'shop.test')).toEqual([orders, returns]);
  });
});
