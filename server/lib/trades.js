// Trade math shared by the React app, the Express API and the tests.
// Everything here is pure: no I/O, no clocks except localISODate().

export const SIDES = ['buy', 'short'];
export const TERMS = ['short', 'mid', 'long'];
export const TERM_LABELS = { short: 'Short term', mid: 'Mid term', long: 'Long term' };
const TERM_LEVEL = { short: 1, mid: 2, long: 3 };

export const isOpen = (trade) => trade.exitPrice == null;

// Quantities may be fractional; trim float noise left over from subtraction.
export const roundQty = (n) => Math.round(n * 1e6) / 1e6;

const toCents = (dollars) => Math.round(dollars * 100);

// Profit from the price move alone, in whole cents. A buy earns when it exits
// higher, a short earns when it exits lower.
export function grossCents(trade, exitPrice = trade.exitPrice, quantity = trade.quantity) {
  if (exitPrice == null) return 0;
  const perShare =
    trade.side === 'short' ? trade.entryPrice - exitPrice : exitPrice - trade.entryPrice;
  return toCents(perShare * quantity);
}

export const marginCents = (trade) => toCents(trade.margin ?? 0);

// Calculated profit in cents: the price move minus margin, so margin deepens a
// loss and shrinks a profit. Open trades have realized nothing.
export function calculatedPnlCents(trade) {
  return isOpen(trade) ? 0 : grossCents(trade) - marginCents(trade);
}

// Realized profit in cents: the final amount typed in for the trade (pnlOverride),
// if there is one, since fractional shares and approximate prices can make the
// calculated amount a little off. Otherwise the calculated amount.
export function pnlCents(trade) {
  if (isOpen(trade)) return 0;
  return trade.pnlOverride != null ? toCents(trade.pnlOverride) : calculatedPnlCents(trade);
}

export const realizedPnl = (trade) => pnlCents(trade) / 100;

// True when exiting this many shares leaves nothing open.
export const closesPosition = (trade, quantity) => roundQty(trade.quantity - quantity) <= 0;

// How an exit splits the position's margin, in dollars. Every exit pays its share:
// exiting 10 of 20 shares charges half. `given` is the amount the person entered
// for this exit; without it the share comes from the position's margin, rounded up
// to the cent. What the open part keeps:
// - a typed (fixed) margin keeps the rest of it, so the parts add up to the whole
//   (a fixed $0 keeps $0: the trade's fixedMargin flag stays set);
// - an auto margin ($0 and not fixed, worked out at 6% a year by the dashboard) stays
//   auto and keeps accruing on the shares left.
export function marginSplit(trade, quantity, given) {
  const marginCentsNow = marginCents(trade);
  if (closesPosition(trade, quantity)) {
    return { charged: given ?? marginCentsNow / 100, kept: 0 };
  }
  const shareCents = Math.ceil(Number(((marginCentsNow * quantity) / trade.quantity).toFixed(6)));
  const charged = given ?? shareCents / 100;
  const kept = marginCentsNow > 0 ? Math.max(0, marginCentsNow - toCents(charged)) / 100 : 0;
  return { charged, kept };
}

// What an exit would realize: the price move on the exited shares minus the
// margin this exit pays (see marginSplit).
export function exitPnlCents(trade, { exitPrice, quantity, margin }) {
  const { charged } = marginSplit(trade, quantity, margin);
  return grossCents(trade, exitPrice, quantity) - toCents(charged);
}

// Net return on the money put in (entry price × shares).
export function returnPct(trade) {
  const cost = toCents(trade.entryPrice * trade.quantity);
  return cost ? (pnlCents(trade) / cost) * 100 : 0;
}

// Calendar dates travel as YYYY-MM-DD strings, so a trade's day never
// shifts with time zones. Arithmetic runs in UTC on those strings.
const DAY_MS = 86_400_000;
const FRIDAY = 5;
const toUTC = (iso) => Date.parse(`${iso}T00:00:00Z`);
const fromUTC = (ms) => new Date(ms).toISOString().slice(0, 10);

export function isISODate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = toUTC(value);
  return !Number.isNaN(ms) && fromUTC(ms) === value; // rejects 2026-02-30
}

export function localISODate(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export const addDays = (iso, days) => fromUTC(toUTC(iso) + days * DAY_MS);

// The same day `months` later (or earlier when negative); past the end of a shorter
// month it lands on that month's last day: Mar 31 − 1 month is Feb 28.
export function addMonths(iso, months) {
  const [year, month, day] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return fromUTC(target.getTime());
}

// Today's date in New York (EST or EDT, whichever is in effect), like 2026-11-26.
export const newYorkDate = (date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(date);
export const daysBetween = (from, to) => Math.round((toUTC(to) - toUTC(from)) / DAY_MS);

// Weeks run Friday through Thursday: a new week starts every Friday.
export function weekStart(today) {
  const weekday = new Date(toUTC(today)).getUTCDay();
  return addDays(today, -((weekday - FRIDAY + 7) % 7));
}
export const weekEnd = (today) => addDays(weekStart(today), 6);
export const monthStart = (today) => `${today.slice(0, 7)}-01`;
export const yearStart = (today) => `${today.slice(0, 4)}-01-01`;

export const filterByTerm = (trades, term) =>
  term === 'all' ? trades : trades.filter((trade) => trade.term === term);

// An amount as a percentage of the investment; null when nothing is invested.
export const pctOf = (amount, invested) => (invested > 0 ? (amount * 100) / invested : null);

// Realized profit for this week, month, year and overall. A trade counts in
// a period when its exit date falls in it; open trades never count.
export function summarize(trades, today) {
  const periods = {
    week: { from: weekStart(today), to: weekEnd(today) },
    month: { from: monthStart(today) },
    year: { from: yearStart(today) },
    overall: { from: null },
  };
  const cents = { week: 0, month: 0, year: 0, overall: 0 };
  const margins = { week: 0, month: 0, year: 0, overall: 0 };
  const counts = { week: 0, month: 0, year: 0, overall: 0 };
  let openCount = 0;
  let firstDate = null;

  for (const trade of trades) {
    if (!firstDate || trade.entryDate < firstDate) firstDate = trade.entryDate;
    if (isOpen(trade)) {
      openCount += 1;
      continue;
    }
    const tradeCents = pnlCents(trade);
    const tradeMargin = marginCents(trade);
    for (const [key, period] of Object.entries(periods)) {
      if (period.from && trade.exitDate < period.from) continue;
      cents[key] += tradeCents;
      margins[key] += tradeMargin;
      counts[key] += 1;
    }
  }

  const result = { openCount, firstDate };
  for (const [key, period] of Object.entries(periods)) {
    result[key] = {
      ...period,
      pnl: cents[key] / 100,
      margin: margins[key] / 100,
      count: counts[key],
    };
  }
  return result;
}

const createdMs = (trade) => (trade.createdAt ? new Date(trade.createdAt).getTime() : 0);
const newestFirst = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

// Open positions first, newest entry on top; then closed trades by exit date, newest first.
export function sortTrades(trades) {
  return [...trades].sort((a, b) => {
    const aOpen = isOpen(a);
    if (aOpen !== isOpen(b)) return aOpen ? -1 : 1;
    return (
      (aOpen ? 0 : newestFirst(a.exitDate, b.exitDate)) ||
      newestFirst(a.entryDate, b.entryDate) ||
      createdMs(b) - createdMs(a)
    );
  });
}

// Checks a sell (for a buy) or a buy-back (for a short) before it is saved.
// Returns a message for the person entering it, or null when it is fine.
export function exitProblem(trade, { quantity, exitPrice, exitDate, margin = trade.margin ?? 0 }) {
  if (!isOpen(trade)) return 'This position is already closed.';
  if (!(Number.isFinite(exitPrice) && exitPrice > 0)) {
    return trade.side === 'short' ? 'Enter the buy price.' : 'Enter the sell price.';
  }
  if (!(Number.isFinite(quantity) && quantity > 0)) return 'Enter how many shares to exit.';
  if (quantity > trade.quantity + 1e-9) {
    return `This position only has ${trade.quantity} shares.`;
  }
  if (!isISODate(exitDate)) return 'Enter the exit date.';
  if (exitDate < trade.entryDate) return 'The exit date can’t be before the entry date.';
  if (!(Number.isFinite(margin) && margin >= 0)) return 'Margin must be $0 or more.';
  return null;
}

// The term an open trade has grown into by `today`: held more than a month → mid term,
// more than a year → long term. Terms only move up, so a term set by hand stays unless
// age passes it, and closed trades keep theirs.
export function agedTerm(trade, today) {
  if (!isOpen(trade)) return trade.term;
  const age =
    trade.entryDate < addMonths(today, -12) ? 'long' : trade.entryDate < addMonths(today, -1) ? 'mid' : 'short';
  return TERM_LEVEL[age] > TERM_LEVEL[trade.term] ? age : trade.term;
}
