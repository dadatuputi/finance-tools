// Reconciliation: check a year's statements and compare a bank's transactions with YNAB.
//
// Two questions a yearly records review has to answer:
//
//   1. Do the statements hold together? Each statement's opening balance plus its
//      activity should equal its closing balance, and each closing balance should be
//      the next statement's opening balance, with no days missing in between.
//   2. Does YNAB hold the same transactions as the bank? Every bank transaction should
//      have a YNAB transaction of the same amount on (about) the same date, and the
//      other way round.
//
// Everything here is plain data in, plain data out, with no DOM and no file access, so
// the same file runs in the browser (as window.Reconcile) and under Node (via require).
//
// Amounts are whole cents, signed the way YNAB signs them: money coming into the
// account is positive, money going out is negative.

(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.Reconcile = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // --- CSV ---------------------------------------------------------------------

    // RFC 4180: quoted fields may hold commas, newlines and doubled quotes
    function parseCsv(text) {
        const rows = [];
        let row = [];
        let field = '';
        let quoted = false;

        text = String(text).replace(/^\uFEFF/, '');

        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (quoted) {
                if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
                else if (c === '"') quoted = false;
                else field += c;
            } else if (c === '"') {
                quoted = true;
            } else if (c === ',') {
                row.push(field); field = '';
            } else if (c === '\n' || c === '\r') {
                if (c === '\r' && text[i + 1] === '\n') i++;
                row.push(field); field = '';
                rows.push(row); row = [];
            } else {
                field += c;
            }
        }
        if (field !== '' || row.length) { row.push(field); rows.push(row); }

        return rows.filter(r => r.some(cell => cell.trim() !== ''));
    }

    function csvField(value) {
        const text = value === undefined || value === null ? '' : String(value);
        return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }

    function toCsv(header, rows) {
        return [header, ...rows.map(row => header.map(key => row[key]))]
            .map(row => row.map(csvField).join(','))
            .join('\n') + '\n';
    }

    // --- Values ------------------------------------------------------------------

    // "$1,234.56", "-$5.00", "($5.00)", "1234.5", "5.00-". US-style separators only:
    // a comma is always a thousands separator. Empty is 0.
    function parseMoney(text) {
        let value = String(text === undefined || text === null ? '' : text).trim();
        if (value === '') return 0;

        let negative = false;
        if (/^\(.*\)$/.test(value)) { negative = true; value = value.slice(1, -1); }
        value = value.replace(/[\s$£€,]|USD/g, '');
        if (value.startsWith('-')) { negative = !negative; value = value.slice(1); }
        else if (value.startsWith('+')) value = value.slice(1);
        if (value.endsWith('-')) { negative = !negative; value = value.slice(0, -1); }

        if (!/^\d*\.?\d+$/.test(value)) throw new Error(`Not an amount: "${text}"`);
        const [whole, fraction = ''] = value.split('.');
        const cents = Number(whole || '0') * 100 + Number((fraction + '00').slice(0, 2)) +
            (fraction.length > 2 && Number(fraction[2]) >= 5 ? 1 : 0);
        return negative ? -cents : cents;
    }

    function formatMoney(cents) {
        const sign = cents < 0 ? '-' : '';
        const abs = Math.abs(cents);
        const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
    }

    const MONTHS = {jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
                    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12};

    const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

    // Dates are handled as YYYY-MM-DD strings and day numbers, never through Date's
    // local time, so that nothing shifts a day with the reader's timezone.
    function parseDate(text, order = 'mdy') {
        const value = String(text || '').trim();
        let match;

        if ((match = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) {
            return checked(+match[1], +match[2], +match[3], text);
        }
        if ((match = value.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/))) {
            let [, a, b, y] = match.map(Number);
            if (match[3].length === 2) y += 2000;
            return order === 'dmy' ? checked(y, b, a, text) : checked(y, a, b, text);
        }
        if ((match = value.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})$/))) {
            return checked(+match[3], MONTHS[match[2].slice(0, 3).toLowerCase()], +match[1], text);
        }
        if ((match = value.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/))) {
            return checked(+match[3], MONTHS[match[1].slice(0, 3).toLowerCase()], +match[2], text);
        }
        throw new Error(`Not a date: "${text}"`);
    }

    function checked(y, m, d, text) {
        if (!m || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
            throw new Error(`Not a date: "${text}"`);
        }
        return iso(y, m, d);
    }

    function daysInMonth(y, m) {
        return [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28,
                31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
    }

    // Days since 1970-01-01, computed in UTC so it is the same everywhere
    function dayNumber(isoDate) {
        const [y, m, d] = isoDate.split('-').map(Number);
        return Math.round(Date.UTC(y, m - 1, d) / 86400000);
    }

    function addDays(isoDate, days) {
        const date = new Date((dayNumber(isoDate) + days) * 86400000);
        return iso(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
    }

    // --- Reading a register ------------------------------------------------------

    // Header names each export has been seen to use, most preferred first
    const COLUMNS = {
        date: ['date', 'posted date', 'post date', 'posting date', 'transaction date', 'trans. date', 'trans date'],
        payee: ['payee', 'description', 'merchant', 'name', 'location'],
        memo: ['memo', 'notes', 'note'],
        amount: ['amount', 'transaction amount'],
        inflow: ['inflow'],
        outflow: ['outflow'],
        credit: ['credit', 'credits', 'deposit', 'deposits'],
        debit: ['debit', 'debits', 'withdrawal', 'withdrawals'],
        account: ['account', 'account name']
    };

    // A YNAB register export (Account > Export) has these columns; a bank download does not
    const YNAB_MARKERS = ['category group/category', 'cleared'];

    const SPLIT = /^\s*Split \((\d+)\/(\d+)\)\s*/i;

    // Turn a CSV export into transactions. Recognises YNAB register exports, the CSV this
    // repo's own converters write, and the common bank layouts: a signed Amount column,
    // Debit and Credit columns, or Outflow and Inflow columns.
    function readRegister(text, options = {}) {
        const rows = parseCsv(text);
        if (!rows.length) return {format: 'empty', transactions: []};

        const header = rows[0].map(name => name.trim().toLowerCase());
        const find = names => {
            for (const name of names) {
                const index = header.indexOf(name);
                if (index !== -1) return index;
            }
            return -1;
        };
        const col = Object.fromEntries(Object.entries(COLUMNS).map(([key, names]) => [key, find(names)]));

        const format = YNAB_MARKERS.every(name => header.includes(name)) ? 'ynab' : 'bank';
        if (col.date === -1) throw new Error('No date column found in the CSV header');

        let amountOf;
        if (col.inflow !== -1 || col.outflow !== -1) {
            amountOf = cells => parseMoney(cells[col.inflow]) - parseMoney(cells[col.outflow]);
        } else if (col.credit !== -1 || col.debit !== -1) {
            // Banks disagree on whether a debit is written as negative; it is money out either way
            amountOf = cells => Math.abs(parseMoney(cells[col.credit])) - Math.abs(parseMoney(cells[col.debit]));
        } else if (col.amount !== -1) {
            amountOf = cells => parseMoney(cells[col.amount]);
        } else {
            throw new Error('No amount column (Amount, Debit/Credit or Outflow/Inflow) found in the CSV header');
        }

        const transactions = [];
        rows.slice(1).forEach((cells, index) => {
            const get = key => col[key] === -1 ? '' : (cells[col[key]] || '').trim();
            if (!get('date')) return;
            transactions.push({
                line: index + 2,
                account: get('account'),
                date: parseDate(get('date'), options.dateOrder),
                payee: get('payee'),
                memo: get('memo'),
                amount: amountOf(cells)
            });
        });

        return {format, transactions: format === 'ynab' ? joinSplits(transactions) : transactions};
    }

    // YNAB exports a split transaction as one row per part, each memo starting
    // "Split (n/total)". The bank shows the whole, so put the parts back together.
    function joinSplits(transactions) {
        const joined = [];
        let open = null;

        for (const transaction of transactions) {
            const split = transaction.memo.match(SPLIT);
            if (!split) { open = null; joined.push(transaction); continue; }

            const part = Number(split[1]);
            const total = Number(split[2]);
            const sameParent = open && part === open.next && total === open.total &&
                open.row.date === transaction.date && open.row.account === transaction.account;

            if (!sameParent) {
                open = {total, next: part, row: Object.assign({}, transaction, {
                    memo: transaction.memo.replace(SPLIT, ''), amount: 0, parts: 0
                })};
                joined.push(open.row);
            }
            open.row.amount += transaction.amount;
            open.row.parts++;
            open.next = part + 1;
            if (part === total) open = null;
        }
        return joined;
    }

    function accounts(transactions) {
        return [...new Set(transactions.map(t => t.account).filter(Boolean))].sort();
    }

    // --- Comparing ---------------------------------------------------------------

    const tokens = text => new Set(String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []);

    // 0..1: how many words two payee descriptions share
    function similarity(a, b) {
        const left = tokens(a);
        const right = tokens(b);
        if (!left.size || !right.size) return 0;
        let shared = 0;
        for (const token of left) if (right.has(token)) shared++;
        return shared / Math.min(left.size, right.size);
    }

    const DEFAULTS = {
        days: 3,          // dates within this many days count as the same transaction
        dateSlack: 10,    // same amount further apart than days, up to this: a date mismatch
        payeeMatch: 0.5,  // shared payee words needed to call a different amount a mismatch
        sign: 'auto'      // 'bank' as given, 'flip' to invert the bank's signs, or 'auto'
    };

    // Pair off rows from two lists. accept(a, b) scores a pair (lower is better) or
    // returns null to rule it out; pairs are taken best first, each row at most once.
    function pairUp(left, right, accept) {
        const candidates = [];
        left.forEach((a, i) => right.forEach((b, j) => {
            const score = accept(a, b);
            if (score !== null) candidates.push({i, j, score});
        }));
        candidates.sort((x, y) => x.score - y.score || x.i - y.i || x.j - y.j);

        const usedLeft = new Set();
        const usedRight = new Set();
        const pairs = [];
        for (const {i, j} of candidates) {
            if (usedLeft.has(i) || usedRight.has(j)) continue;
            usedLeft.add(i); usedRight.add(j);
            pairs.push([left[i], right[j]]);
        }
        return {
            pairs,
            left: left.filter((_, i) => !usedLeft.has(i)),
            right: right.filter((_, j) => !usedRight.has(j))
        };
    }

    const inRange = (from, to) => t => (!from || t.date >= from) && (!to || t.date <= to);
    const byDate = (a, b) => a.date.localeCompare(b.date) || a.amount - b.amount;

    function compareOnce(bank, ynab, settings) {
        const gap = (a, b) => Math.abs(dayNumber(a.date) - dayNumber(b.date));

        // Same amount, close dates. Prefer the closest date, then the closer payee.
        const exact = pairUp(bank, ynab, (a, b) =>
            a.amount === b.amount && gap(a, b) <= settings.days
                ? gap(a, b) - similarity(a.payee, b.payee) / 2 : null);

        // Same amount, dates further apart
        const late = pairUp(exact.left, exact.right, (a, b) =>
            a.amount === b.amount && gap(a, b) <= settings.dateSlack ? gap(a, b) : null);

        // Close dates and the same payee, different amount
        const changed = pairUp(late.left, late.right, (a, b) =>
            gap(a, b) <= settings.days && similarity(a.payee, b.payee) >= settings.payeeMatch
                && Math.sign(a.amount) === Math.sign(b.amount)
                ? gap(a, b) + Math.abs(a.amount - b.amount) / 1e6 : null);

        return {
            matched: exact.pairs.map(([b, y]) => ({bank: b, ynab: y})),
            mismatched: [
                ...late.pairs.map(([b, y]) => ({kind: 'date', bank: b, ynab: y})),
                ...changed.pairs.map(([b, y]) => ({kind: 'amount', bank: b, ynab: y}))
            ].sort((x, y) => byDate(x.bank, y.bank)),
            missing: changed.left.slice().sort(byDate),
            extra: changed.right.slice().sort(byDate)
        };
    }

    // Compare a bank's transactions with YNAB's for one account.
    //
    //   missing     in the bank's records, not in YNAB
    //   extra       in YNAB, not in the bank's records
    //   mismatched  probably the same transaction, but the date or amount differs
    //
    // options: from, to (YYYY-MM-DD, inclusive), account (a YNAB account name, needed
    // when the YNAB export holds more than one account), and the DEFAULTS above.
    function compare(bankTransactions, ynabTransactions, options = {}) {
        const settings = Object.assign({}, DEFAULTS, options);

        let ynab = ynabTransactions;
        if (settings.account) {
            ynab = ynab.filter(t => t.account === settings.account);
            if (!ynab.length) throw new Error(`No YNAB transactions for account "${settings.account}"`);
        } else if (accounts(ynab).length > 1) {
            throw new Error(`The YNAB export holds ${accounts(ynab).length} accounts; choose one`);
        }

        const window = inRange(settings.from, settings.to);
        // Look a little past the edges of the period for YNAB's side of a pair, so that a
        // transaction the bank posted on Jan 1 and YNAB dated Dec 31 still pairs up
        const widened = inRange(settings.from && addDays(settings.from, -settings.dateSlack),
                                settings.to && addDays(settings.to, settings.dateSlack));

        const bankRows = bankTransactions.filter(window);
        const ynabRows = ynab.filter(widened);

        const run = sign => {
            const signed = bankRows.map(t => Object.assign({}, t, {amount: t.amount * sign}));
            const result = compareOnce(signed, ynabRows, settings);
            // YNAB rows from outside the period only count when they paired with something
            result.extra = result.extra.filter(window);
            return Object.assign(result, {sign});
        };

        let result;
        if (settings.sign === 'flip') result = run(-1);
        else if (settings.sign === 'bank') result = run(1);
        else {
            // Card issuers disagree on whether a purchase is positive. Use whichever
            // reading pairs up more transactions.
            const asGiven = run(1);
            const flipped = run(-1);
            result = flipped.matched.length > asGiven.matched.length ? flipped : asGiven;
        }

        const total = rows => rows.reduce((sum, t) => sum + t.amount, 0);
        result.totals = {
            bank: total(bankRows) * result.sign,
            ynab: total(ynabRows.filter(window)),
        };
        result.totals.difference = result.totals.bank - result.totals.ynab;
        result.flipped = result.sign === -1;
        return result;
    }

    // One row per difference, for a CSV someone can work through
    function differenceRows(result) {
        const row = (status, bank, ynab, note) => ({
            status,
            bank_date: bank ? bank.date : '',
            bank_amount: bank ? formatMoney(bank.amount) : '',
            bank_payee: bank ? bank.payee : '',
            ynab_date: ynab ? ynab.date : '',
            ynab_amount: ynab ? formatMoney(ynab.amount) : '',
            ynab_payee: ynab ? ynab.payee : '',
            ynab_memo: ynab ? ynab.memo : '',
            note
        });
        return [
            ...result.missing.map(t => row('missing from YNAB', t, null, '')),
            ...result.extra.map(t => row('not in bank records', null, t, '')),
            ...result.mismatched.map(m => row(`${m.kind} differs`, m.bank, m.ynab,
                m.kind === 'amount' ? `off by ${formatMoney(m.ynab.amount - m.bank.amount)}` : ''))
        ].sort((a, b) => (a.bank_date || a.ynab_date).localeCompare(b.bank_date || b.ynab_date));
    }

    const DIFFERENCE_COLUMNS = ['status', 'bank_date', 'bank_amount', 'bank_payee',
                                'ynab_date', 'ynab_amount', 'ynab_payee', 'ynab_memo', 'note'];

    // --- Statements --------------------------------------------------------------

    // Check a run of statements for one account.
    //
    // Each statement: {name, start, end, opening, closing, activity?}. Balances are as
    // the statement prints them. For a credit card (options.kind === 'credit') that is
    // what is owed, so spending raises the balance; activity is always signed YNAB's way.
    //
    // Reports, per statement, whether opening + activity = closing (when the activity is
    // known), and between statements, whether each closing balance carries over to the
    // next opening balance and whether any days fall between them or are covered twice.
    function checkStatements(statements, options = {}) {
        const direction = options.kind === 'credit' ? -1 : 1;
        const ordered = statements.slice().sort((a, b) => a.start.localeCompare(b.start));
        const problems = [];

        const results = ordered.map(statement => {
            const result = Object.assign({}, statement);
            if (statement.activity !== undefined && statement.activity !== null) {
                result.expectedClosing = statement.opening + direction * statement.activity;
                result.balanced = result.expectedClosing === statement.closing;
                if (!result.balanced) {
                    problems.push({
                        kind: 'balance', statement: statement.name,
                        message: `${statement.name}: opening ${formatMoney(statement.opening)} plus activity ` +
                            `${formatMoney(direction * statement.activity)} is ${formatMoney(result.expectedClosing)}, ` +
                            `but the statement closes at ${formatMoney(statement.closing)} ` +
                            `(${formatMoney(statement.closing - result.expectedClosing)} unexplained)`
                    });
                }
            }
            return result;
        });

        for (let i = 1; i < ordered.length; i++) {
            const previous = ordered[i - 1];
            const next = ordered[i];

            if (previous.closing !== next.opening) {
                problems.push({
                    kind: 'carryover', statement: next.name,
                    message: `${previous.name} closes at ${formatMoney(previous.closing)} but ` +
                        `${next.name} opens at ${formatMoney(next.opening)}`
                });
            }

            const expectedStart = addDays(previous.end, 1);
            if (next.start > expectedStart) {
                problems.push({
                    kind: 'gap', statement: next.name,
                    message: `No statement covers ${expectedStart} to ${addDays(next.start, -1)}`
                });
            } else if (next.start < expectedStart) {
                problems.push({
                    kind: 'overlap', statement: next.name,
                    message: `${previous.name} and ${next.name} both cover ${next.start} to ${previous.end}`
                });
            }
        }

        // Does the run cover the whole period asked about?
        if (ordered.length && options.from && ordered[0].start > options.from) {
            problems.push({kind: 'gap', statement: ordered[0].name,
                message: `No statement covers ${options.from} to ${addDays(ordered[0].start, -1)}`});
        }
        const last = ordered[ordered.length - 1];
        if (last && options.to && last.end < options.to) {
            problems.push({kind: 'gap', statement: last.name,
                message: `No statement covers ${addDays(last.end, 1)} to ${options.to}`});
        }
        if (!ordered.length) problems.push({kind: 'gap', statement: '', message: 'No statements'});

        return {statements: results, problems, ok: problems.length === 0};
    }

    // The activity a statement's transactions add up to, from a list of transactions
    function activityBetween(transactions, start, end) {
        return transactions.filter(inRange(start, end)).reduce((sum, t) => sum + t.amount, 0);
    }

    return {
        parseCsv, toCsv, parseMoney, formatMoney, parseDate, addDays, dayNumber,
        readRegister, accounts, similarity, compare, differenceRows, DIFFERENCE_COLUMNS,
        checkStatements, activityBetween, DEFAULTS
    };
});
