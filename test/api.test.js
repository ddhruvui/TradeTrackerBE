import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import mongoose from 'mongoose';
import '../server/env.js';
import { connectDb, disconnectDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { Trade } from '../server/models/Trade.js';
import { Investment } from '../server/models/Investment.js';
import { realizedPnl } from '../server/lib/trades.js';
import { lastPriceCollection } from '../server/models/LastPrice.js';
import { ageOpenTerms } from '../server/jobs/ageTerms.js';

// These tests write to MongoDB and clear it, so they force MONGO_DB_Test
// whatever TEST_DB says in .env. The broker list is pinned so edits to .env can't break them.
process.env.TEST_DB = 'true';
// Last prices are read from the test database too, never the real LastPrice upload.
process.env.LAST_PRICE_DB = process.env.MONGO_DB_Test;
process.env.BROKERS = '{"R":"Robinhood","F":"Fidelity","ML":"Merrill Lynch"}';
process.env.DEFAULT_BROKER = 'R';

let server;
let baseUrl;
// Yahoo Finance is stubbed: no network in the tests. Each test can swap the answer.
let livePrices = async () => ({});

before(async () => {
  const database = await connectDb();
  assert.equal(database.name, process.env.MONGO_DB_Test);
  assert.equal(mongoose.connection.db.databaseName, process.env.MONGO_DB_Test);
  server = createApp({ livePrices: () => livePrices() }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

const clearDatabase = () => {
  livePrices = async () => ({});
  return Promise.all([Trade.deleteMany({}), Investment.deleteMany({}), lastPriceCollection().deleteMany({})]);
};

beforeEach(clearDatabase);

after(async () => {
  if (mongoose.connection.readyState === 1) await clearDatabase();
  server?.close();
  await disconnectDb();
});

async function call(method, path, body) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

const addBuy = (overrides = {}) =>
  call('POST', '/trades', {
    symbol: 'NVDA',
    side: 'buy',
    quantity: 100,
    entryPrice: 50,
    entryDate: '2026-09-01',
    ...overrides,
  });

describe('trades API', () => {
  test('adds a buy with short term and $0 margin as the defaults', async () => {
    const { status, body } = await addBuy({ symbol: ' aapl ' });
    assert.equal(status, 201);
    assert.equal(body.symbol, 'AAPL');
    assert.equal(body.term, 'short');
    assert.equal(body.margin, 0);
    assert.equal(body.fixedMargin, false);
    assert.equal(body.exitPrice, null);
  });

  test('a fixed $0 margin stays fixed; switching back to auto clears the amount', async () => {
    const { body: position } = await addBuy({ quantity: 10, entryPrice: 100 });
    assert.equal(position.fixedMargin, false);

    const fixed = await call('PATCH', `/trades/${position.id}`, { margin: 0, fixedMargin: true });
    assert.deepEqual([fixed.body.margin, fixed.body.fixedMargin], [0, true]);

    // A partial exit of a fixed $0 lot pays nothing; both parts keep the flag.
    const split = await call('POST', `/trades/${position.id}/exit`, {
      quantity: 4,
      exitPrice: 101,
      exitDate: '2026-09-25',
    });
    assert.deepEqual([split.body.closed.margin, realizedPnl(split.body.closed)], [0, 4]);
    assert.deepEqual([split.body.remaining.margin, split.body.remaining.fixedMargin], [0, true]);

    const auto = await call('PATCH', `/trades/${position.id}`, { margin: 7, fixedMargin: false });
    assert.deepEqual([auto.body.margin, auto.body.fixedMargin], [0, false]);
  });

  test('a short added with a fixed $0 margin keeps it', async () => {
    const { body } = await addBuy({ side: 'short', margin: 0, fixedMargin: true });
    assert.deepEqual([body.side, body.margin, body.fixedMargin], ['short', 0, true]);
  });

  test('trades saved before the flag count a margin above $0 as fixed', async () => {
    const { body } = await addBuy({ margin: 12 });
    assert.equal(body.fixedMargin, true);
  });

  test('margin turns a $5 loss into a $15 loss', async () => {
    const { body: position } = await addBuy({ quantity: 1, entryPrice: 100, margin: 10 });
    const { body } = await call('POST', `/trades/${position.id}/exit`, {
      exitPrice: 95,
      exitDate: '2026-09-28',
    });
    assert.equal(body.closed.margin, 10);
    assert.equal(realizedPnl(body.closed), -15);
  });

  test('a partial exit pays its share of a typed margin; the open part keeps the rest', async () => {
    const { body: position } = await addBuy({ quantity: 100, entryPrice: 50, margin: 10 });
    const path = `/trades/${position.id}/exit`;

    // 40 of 100 shares pay 40% of the $10.
    const first = await call('POST', path, { quantity: 40, exitPrice: 51, exitDate: '2026-09-25' });
    assert.equal(first.body.closed.margin, 4);
    assert.equal(realizedPnl(first.body.closed), 40 - 4);
    assert.equal(first.body.remaining.margin, 6);

    // Final exit: the $6 left comes off this exit's profit.
    const last = await call('POST', path, { exitPrice: 51, exitDate: '2026-09-28' });
    assert.equal(last.body.closed.margin, 6);
    assert.equal(realizedPnl(last.body.closed), 60 - 6);
  });

  test('a partial exit pays the margin sent with it; an auto margin stays auto', async () => {
    const { body: position } = await addBuy({ quantity: 20, entryPrice: 50 }); // $0 = auto
    const path = `/trades/${position.id}/exit`;

    // The dashboard sends the exited shares' share of the 6%/yr margin.
    const first = await call('POST', path, {
      quantity: 10,
      exitPrice: 52,
      exitDate: '2026-09-25',
      margin: 3.5,
    });
    assert.equal(first.body.closed.margin, 3.5);
    assert.equal(realizedPnl(first.body.closed), 20 - 3.5);
    assert.equal(first.body.remaining.margin, 0);
  });

  test('rejects a negative margin', async () => {
    const bad = await addBuy({ margin: -1 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'Margin must be $0 or more.');

    const { body: position } = await addBuy();
    const exit = await call('POST', `/trades/${position.id}/exit`, {
      exitPrice: 60,
      exitDate: '2026-09-28',
      margin: -5,
    });
    assert.equal(exit.status, 400);
    assert.equal(exit.body.error, 'Margin must be $0 or more.');
  });

  test('explains what is wrong with a bad entry', async () => {
    const zero = await addBuy({ quantity: 0 });
    assert.equal(zero.status, 400);
    assert.equal(zero.body.error, 'Quantity must be greater than 0.');

    const bad = await call('POST', '/trades', {
      symbol: '',
      side: 'hold',
      quantity: 'ten',
      entryPrice: 5,
      entryDate: '2026-02-30',
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(Object.keys(bad.body.fields).sort(), ['entryDate', 'quantity', 'side', 'symbol']);
    assert.equal(bad.body.fields.quantity, 'Quantity must be a number.');
  });

  test('selling part of a buy splits it and leaves the rest open', async () => {
    const { body: position } = await addBuy({ term: 'mid' });
    const { status, body } = await call('POST', `/trades/${position.id}/exit`, {
      quantity: 40,
      exitPrice: 60,
      exitDate: '2026-09-25',
    });
    assert.equal(status, 200);
    assert.equal(body.closed.quantity, 40);
    assert.equal(body.closed.exitPrice, 60);
    assert.equal(body.closed.term, 'mid');
    assert.equal(body.closed.splitFrom, position.id);
    assert.equal(realizedPnl(body.closed), 400);
    assert.equal(body.remaining.id, position.id);
    assert.equal(body.remaining.quantity, 60);
    assert.equal(body.remaining.exitPrice, null);

    const { body: list } = await call('GET', '/trades');
    assert.deepEqual(
      list.map((t) => [t.quantity, t.exitPrice]),
      [
        [60, null],
        [40, 60],
      ],
    );
  });

  test('buying back part of a short works the same way', async () => {
    const { body: short } = await addBuy({ symbol: 'TSLA', side: 'short', quantity: 30, entryPrice: 250 });
    const { body } = await call('POST', `/trades/${short.id}/exit`, {
      quantity: 10,
      exitPrice: 230,
      exitDate: '2026-09-28',
    });
    assert.equal(body.closed.quantity, 10);
    assert.equal(body.remaining.quantity, 20);
    assert.equal(realizedPnl(body.closed), 200);
  });

  test('exiting every share closes the position in place', async () => {
    const { body: position } = await addBuy({ quantity: 10 });
    const { body } = await call('POST', `/trades/${position.id}/exit`, {
      exitPrice: 45,
      exitDate: '2026-09-28',
    });
    assert.equal(body.remaining, null);
    assert.equal(body.closed.id, position.id);
    assert.equal(realizedPnl(body.closed), -50);
  });

  test('refuses exits that do not add up', async () => {
    const { body: position } = await addBuy({ quantity: 10, entryDate: '2026-09-10' });
    const path = `/trades/${position.id}/exit`;

    const tooMany = await call('POST', path, { quantity: 11, exitPrice: 60, exitDate: '2026-09-28' });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.body.error, /only has 10 shares/);

    const early = await call('POST', path, { exitPrice: 60, exitDate: '2026-09-09' });
    assert.match(early.body.error, /before the entry date/);

    const noPrice = await call('POST', path, { exitDate: '2026-09-28' });
    assert.equal(noPrice.body.error, 'Enter the sell price.');

    await call('POST', path, { exitPrice: 60, exitDate: '2026-09-28' });
    const again = await call('POST', path, { exitPrice: 61, exitDate: '2026-09-28' });
    assert.equal(again.status, 409);
  });

  test('edits, reopens and deletes a transaction', async () => {
    const { body: position } = await addBuy();
    await call('POST', `/trades/${position.id}/exit`, { exitPrice: 55, exitDate: '2026-09-20' });

    const edited = await call('PATCH', `/trades/${position.id}`, {
      term: 'long',
      exitPrice: 56,
      margin: 3,
    });
    assert.equal(edited.status, 200);
    assert.deepEqual([edited.body.term, edited.body.exitPrice, edited.body.margin], ['long', 56, 3]);

    const clearedMargin = await call('PATCH', `/trades/${position.id}`, { margin: '' });
    assert.equal(clearedMargin.body.margin, 0);

    const halfCleared = await call('PATCH', `/trades/${position.id}`, { exitPrice: null });
    assert.equal(halfCleared.status, 400);

    const reopened = await call('PATCH', `/trades/${position.id}`, { exitPrice: null, exitDate: null });
    assert.equal(reopened.body.exitPrice, null);

    assert.equal((await call('DELETE', `/trades/${position.id}`)).status, 204);
    assert.equal((await call('DELETE', `/trades/${position.id}`)).status, 404);
    assert.deepEqual((await call('GET', '/trades')).body, []);
  });

  test('reports the test database and the broker list from .env', async () => {
    assert.deepEqual((await call('GET', '/info')).body, {
      testDb: true,
      brokers: [
        { code: 'R', name: 'Robinhood' },
        { code: 'F', name: 'Fidelity' },
        { code: 'ML', name: 'Merrill Lynch' },
      ],
      defaultBroker: 'R',
    });
  });

  test('a trade gets the default broker unless one is chosen', async () => {
    assert.equal((await addBuy()).body.broker, 'R');
    assert.equal((await addBuy({ broker: 'ml' })).body.broker, 'ML');

    const unknown = await addBuy({ broker: 'E' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'Broker must be one of R, F, ML.');
  });

  test('the broker can be changed and survives a partial exit', async () => {
    const { body: position } = await addBuy({ broker: 'F' });
    const moved = await call('PATCH', `/trades/${position.id}`, { broker: 'ML' });
    assert.equal(moved.body.broker, 'ML');

    const { body } = await call('POST', `/trades/${position.id}/exit`, {
      quantity: 10,
      exitPrice: 55,
      exitDate: '2026-09-28',
    });
    assert.equal(body.closed.broker, 'ML');
    assert.equal(body.remaining.broker, 'ML');

    const bad = await call('PATCH', `/trades/${position.id}`, { broker: 'XX' });
    assert.equal(bad.status, 400);
  });

  test('trades saved before brokers existed show the default broker', async () => {
    const legacy = await Trade.collection.insertOne({
      symbol: 'OLD',
      side: 'buy',
      term: 'short',
      quantity: 1,
      entryPrice: 10,
      entryDate: '2026-01-02',
      exitPrice: null,
      exitDate: null,
    });
    const { body: list } = await call('GET', '/trades');
    assert.equal(list.find((t) => t.id === String(legacy.insertedId)).broker, 'R');
  });

  test('lists one term at a time, with profit worked out on closed trades', async () => {
    const { body: open } = await addBuy({ symbol: 'AAA' });
    const { body: mid } = await addBuy({
      symbol: 'BBB',
      term: 'mid',
      quantity: 10,
      entryPrice: 50,
      margin: 5,
    });
    await call('POST', `/trades/${mid.id}/exit`, { exitPrice: 55, exitDate: '2026-09-11' });

    const midOnly = await call('GET', '/trades?term=mid');
    assert.deepEqual(midOnly.body.map((t) => t.symbol), ['BBB']);
    const [closed] = midOnly.body;
    assert.deepEqual([closed.realizedPnl, closed.returnPct, closed.daysHeld], [45, 9, 10]);

    const all = await call('GET', '/trades');
    const stillOpen = all.body.find((t) => t.id === open.id);
    assert.deepEqual([stillOpen.realizedPnl, stillOpen.returnPct, stillOpen.daysHeld], [null, null, null]);

    const bad = await call('GET', '/trades?term=weekly');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'term must be one of all, short, mid, long.');
  });

  test('totals realized profit per period for the viewer’s date', async () => {
    const { body: thisWeek } = await addBuy({ quantity: 10, entryPrice: 50 });
    await call('POST', `/trades/${thisWeek.id}/exit`, {
      exitPrice: 60,
      exitDate: '2026-09-25',
      margin: 4,
    }); // +$100 − $4 margin
    const { body: thisMonth } = await addBuy({ quantity: 10, entryPrice: 50, term: 'long' });
    await call('POST', `/trades/${thisMonth.id}/exit`, { exitPrice: 45, exitDate: '2026-09-10' }); // −$50
    await addBuy(); // open: never counted

    // Monday Sep 28 2026: the week runs Friday Sep 25 to Thursday Oct 1.
    const { status, body } = await call('GET', '/summary?today=2026-09-28');
    assert.equal(status, 200);
    assert.deepEqual([body.week.from, body.week.to], ['2026-09-25', '2026-10-01']);
    assert.deepEqual(
      ['week', 'month', 'year', 'overall'].map((period) => body[period].pnl),
      [96, 46, 46, 46],
    );
    assert.deepEqual([body.week.margin, body.week.count, body.openCount], [4, 1, 1]);

    const longTerm = await call('GET', '/summary?today=2026-09-28&term=long');
    assert.deepEqual([longTerm.body.week.pnl, longTerm.body.month.pnl], [0, -50]);

    assert.equal((await call('GET', '/summary?today=2026-02-30')).status, 400);
    assert.equal((await call('GET', '/summary?term=weekly')).status, 400);
  });

  test('the final profit or loss of a closed trade can be edited', async () => {
    const { body: position } = await addBuy({ quantity: 10, entryPrice: 50, margin: 2 });
    const path = `/trades/${position.id}`;
    await call('POST', `${path}/exit`, { exitPrice: 60, exitDate: '2026-09-25' }); // $100 − $2 = $98

    const edited = await call('PATCH', path, { pnlOverride: 97.35 });
    assert.equal(edited.status, 200);
    assert.deepEqual(
      [edited.body.realizedPnl, edited.body.calculatedPnl, edited.body.pnlOverride],
      [97.35, 98, 97.35],
    );

    // A later price change keeps the edited amount; clearing it goes back to the calculation.
    const repriced = await call('PATCH', path, { exitPrice: 61 });
    assert.deepEqual([repriced.body.realizedPnl, repriced.body.calculatedPnl], [97.35, 108]);
    const cleared = await call('PATCH', path, { pnlOverride: null });
    assert.deepEqual([cleared.body.realizedPnl, cleared.body.pnlOverride], [108, null]);

    await call('PATCH', path, { pnlOverride: -20 });
    const { body: summary } = await call('GET', '/summary?today=2026-09-28');
    assert.equal(summary.week.pnl, -20);

    // Reopening drops the edited amount: an open trade has realized nothing.
    const reopened = await call('PATCH', path, { exitPrice: null, exitDate: null });
    assert.deepEqual([reopened.body.pnlOverride, reopened.body.realizedPnl], [null, null]);

    const bad = await call('PATCH', path, {
      exitPrice: 60,
      exitDate: '2026-09-25',
      pnlOverride: 'lots',
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'Realized P&L must be a number.');
  });

  test('saves the one amount invested', async () => {
    assert.deepEqual((await call('GET', '/investment')).body, { amount: 0 });

    const saved = await call('PATCH', '/investment', { amount: 4000 });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { amount: 4000 });
    assert.deepEqual((await call('PATCH', '/investment', { amount: '' })).body, { amount: 0 });

    const negative = await call('PATCH', '/investment', { amount: -5 });
    assert.equal(negative.status, 400);
    assert.equal(negative.body.error, 'Investment must be $0 or more.');
    const text = await call('PATCH', '/investment', { amount: 'lots' });
    assert.equal(text.status, 400);
    assert.equal(text.body.error, 'Investment must be a number.');
  });

  test('reads per-term amounts saved before there was one amount as their sum', async () => {
    await Investment.collection.insertOne({ _id: 'investment', short: 1000, mid: 2500 });
    assert.deepEqual((await call('GET', '/investment')).body, { amount: 3500 });

    await call('PATCH', '/investment', { amount: 5000 });
    const doc = await Investment.collection.findOne({ _id: 'investment' });
    assert.deepEqual([doc.amount, doc.short, doc.mid], [5000, undefined, undefined]);
  });

  test('measures profit against the one investment in every view', async () => {
    await call('PATCH', '/investment', { amount: 4000 });
    const { body: shortTrade } = await addBuy({ quantity: 10, entryPrice: 50 });
    await call('POST', `/trades/${shortTrade.id}/exit`, { exitPrice: 60, exitDate: '2026-09-25' }); // +$100
    const { body: midTrade } = await addBuy({ quantity: 10, entryPrice: 50, term: 'mid' });
    await call('POST', `/trades/${midTrade.id}/exit`, { exitPrice: 44, exitDate: '2026-09-25' }); // −$60
    await addBuy(); // open: no percentage

    const all = await call('GET', '/trades');
    const pct = Object.fromEntries(all.body.map((t) => [t.id, t.pctOfInvestment]));
    assert.deepEqual([pct[shortTrade.id], pct[midTrade.id]], [2.5, -1.5]);
    assert.equal(all.body.find((t) => t.exitPrice == null).pctOfInvestment, null);

    // A term filter narrows the trades, not the investment.
    const shortOnly = await call('GET', '/trades?term=short');
    assert.equal(shortOnly.body.find((t) => t.id === shortTrade.id).pctOfInvestment, 2.5);

    const { body: summary } = await call('GET', '/summary?today=2026-09-28');
    assert.equal(summary.invested, 4000);
    assert.equal(summary.week.pctOfInvestment, 1); // +$40 of $4,000
    const mid = await call('GET', '/summary?today=2026-09-28&term=mid');
    assert.deepEqual([mid.body.invested, mid.body.week.pctOfInvestment], [4000, -1.5]);

    // Nothing invested: no percentage.
    await call('PATCH', '/investment', { amount: 0 });
    const none = await call('GET', '/summary?today=2026-09-28');
    assert.equal(none.body.week.pctOfInvestment, null);
  });

  test('the nightly job moves aged open trades up a term, and only those', async () => {
    const { body: young } = await addBuy({ symbol: 'YNG', entryDate: '2026-11-01' });
    const { body: month } = await addBuy({ symbol: 'MON', entryDate: '2026-10-01' });
    const { body: year } = await addBuy({ symbol: 'YR', entryDate: '2025-06-01', term: 'mid' });
    const { body: setLong } = await addBuy({ symbol: 'LNG', entryDate: '2026-11-10', term: 'long' });
    const { body: sold } = await addBuy({ symbol: 'OLD', entryDate: '2025-01-02' });
    await call('POST', `/trades/${sold.id}/exit`, { exitPrice: 60, exitDate: '2026-11-20' });

    const preview = await ageOpenTerms('2026-11-26', { dryRun: true });
    assert.deepEqual(preview.map((c) => [c.symbol, c.from, c.to]).sort(), [['MON', 'short', 'mid'], ['YR', 'mid', 'long']]);
    assert.equal((await Trade.findById(month.id).lean()).term, 'short');

    await ageOpenTerms('2026-11-26');
    const terms = Object.fromEntries((await call('GET', '/trades')).body.map((t) => [t.symbol, t.term]));
    assert.deepEqual(terms, { YNG: 'short', MON: 'mid', YR: 'long', LNG: 'long', OLD: 'short' });
    assert.equal(young.term, 'short');
    assert.equal(setLong.term, 'long');
    assert.equal(year.term, 'mid');

    assert.deepEqual(await ageOpenTerms('2026-11-26'), []); // running again changes nothing
  });

  test('unknown ids get a 404', async () => {
    assert.equal((await call('PATCH', '/trades/not-an-id', { term: 'mid' })).status, 404);
  });
});

describe('prices API', () => {
  test('no upload yet gives no prices', async () => {
    const { status, body } = await call('GET', '/prices');
    assert.equal(status, 200);
    assert.deepEqual(body, { uploadedAt: null, prices: {}, live: {} });
  });

  test('the latest upload comes back as ticker → price, skipping unusable rows', async () => {
    assert.equal(lastPriceCollection().conn.db.databaseName, process.env.MONGO_DB_Test);
    await lastPriceCollection().insertOne({
      _id: 'latest',
      uploadedAt: '2026-11-12T20:32:22.207Z',
      values: [
        { ticker: 'NVDA', price: 163.44 },
        { ticker: ' brk-b ', price: 589.92 },
        { ticker: 'BAD', price: null },
        { ticker: '', price: 10 },
      ],
    });
    const { body } = await call('GET', '/prices');
    assert.deepEqual(body, {
      uploadedAt: '2026-11-12T20:32:22.207Z',
      prices: { NVDA: 163.44, 'BRK-B': 589.92 },
      live: {},
    });
  });

  test('Yahoo prices are added on top of the upload and listed in live', async () => {
    await lastPriceCollection().insertOne({
      _id: 'latest',
      uploadedAt: '2026-11-12T20:32:22.207Z',
      values: [{ ticker: 'NVDA', price: 163.44 }, { ticker: 'WMT', price: 100 }],
    });
    livePrices = async () => ({
      VOO: { price: 658.87, at: '2026-11-24T21:00:00.000Z' },
      WMT: { price: 131.94, at: '2026-11-24T21:00:01.000Z' },
    });
    const { body } = await call('GET', '/prices');
    assert.deepEqual(body, {
      uploadedAt: '2026-11-12T20:32:22.207Z',
      prices: { NVDA: 163.44, WMT: 131.94, VOO: 658.87 },
      live: { VOO: '2026-11-24T21:00:00.000Z', WMT: '2026-11-24T21:00:01.000Z' },
    });
  });

  test('a Yahoo failure still returns the upload', async () => {
    livePrices = async () => {
      throw new Error('Yahoo is down');
    };
    const { status, body } = await call('GET', '/prices');
    assert.equal(status, 200);
    assert.deepEqual(body, { uploadedAt: null, prices: {}, live: {} });
  });
});
