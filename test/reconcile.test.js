'use strict';

// Tests for docs/static/reconcile.js and tools/reconcile.js.
//
// All data here is invented. As with the statement fixtures, amounts are whole dollars
// so that nothing copied from a real statement passes unnoticed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const R = require('../docs/static/reconcile.js');
const {main} = require('../tools/reconcile.js');

const YNAB_HEADER = '"Account","Flag","Date","Payee","Category Group/Category","Category Group","Category","Memo","Outflow","Inflow","Cleared"';
const ynabRow = (account, date, payee, memo, outflow, inflow) =>
    `"${account}","","${date}","${payee}","Bills: Misc","Bills","Misc","${memo}",${outflow},${inflow},"Cleared"`;

test('parseCsv handles quotes, embedded commas and newlines, and a BOM', () => {
    const rows = R.parseCsv('\uFEFFa,b,c\r\n"x, y","say ""hi""","two\nlines"\n\n1,2,3');
    assert.deepStrictEqual(rows, [['a', 'b', 'c'], ['x, y', 'say "hi"', 'two\nlines'], ['1', '2', '3']]);
});

test('parseMoney reads the formats banks write', () => {
    assert.strictEqual(R.parseMoney('$1,234.00'), 123400);
    assert.strictEqual(R.parseMoney('-$5.00'), -500);
    assert.strictEqual(R.parseMoney('($7.00)'), -700);
    assert.strictEqual(R.parseMoney('8.5'), 850);
    assert.strictEqual(R.parseMoney('9.00-'), -900);
    assert.strictEqual(R.parseMoney('+3'), 300);
    assert.strictEqual(R.parseMoney(''), 0);
    assert.throws(() => R.parseMoney('abc'), /Not an amount/);
});

test('formatMoney writes cents back as dollars', () => {
    assert.strictEqual(R.formatMoney(123400), '$1,234.00');
    assert.strictEqual(R.formatMoney(-5), '-$0.05');
});

test('parseDate reads ISO, US, day-first and written-out dates', () => {
    assert.strictEqual(R.parseDate('2026-03-04'), '2026-03-04');
    assert.strictEqual(R.parseDate('3/4/2026'), '2026-03-04');
    assert.strictEqual(R.parseDate('03/04/26'), '2026-03-04');
    assert.strictEqual(R.parseDate('03/04/2026', 'dmy'), '2026-04-03');
    assert.strictEqual(R.parseDate('14 Jul 2026'), '2026-07-14');
    assert.strictEqual(R.parseDate('Jul 14, 2026'), '2026-07-14');
    assert.throws(() => R.parseDate('02/30/2026'), /Not a date/);
    assert.throws(() => R.parseDate('soon'), /Not a date/);
});

test('date arithmetic does not depend on the timezone', () => {
    assert.strictEqual(R.addDays('2026-12-31', 1), '2027-01-01');
    assert.strictEqual(R.addDays('2028-03-01', -1), '2028-02-29');
});

test('readRegister reads a YNAB register export and joins split transactions', () => {
    const csv = [
        YNAB_HEADER,
        ynabRow('Checking', '01/05/2026', 'Example Grocer', 'Split (1/2) food', '$30.00', '$0.00'),
        ynabRow('Checking', '01/05/2026', 'Example Grocer', 'Split (2/2) soap', '$10.00', '$0.00'),
        ynabRow('Checking', '01/06/2026', 'Example Employer', '', '$0.00', '$500.00'),
        ynabRow('Card', '01/07/2026', 'Example Cafe', '', '$4.00', '$0.00')
    ].join('\n');

    const {format, transactions} = R.readRegister(csv);
    assert.strictEqual(format, 'ynab');
    assert.deepStrictEqual(transactions.map(t => [t.account, t.date, t.payee, t.amount, t.memo]), [
        ['Checking', '2026-01-05', 'Example Grocer', -4000, 'food'],
        ['Checking', '2026-01-06', 'Example Employer', 50000, ''],
        ['Card', '2026-01-07', 'Example Cafe', -400, '']
    ]);
    assert.strictEqual(transactions[0].parts, 2);
    assert.deepStrictEqual(R.accounts(transactions), ['Card', 'Checking']);
});

test('readRegister reads the common bank layouts', async (t) => {
    await t.test('a signed Amount column', () => {
        const {format, transactions} = R.readRegister('Posting Date,Description,Amount\n01/02/2026,EXAMPLE SHOP,-12.00\n');
        assert.strictEqual(format, 'bank');
        assert.deepStrictEqual(transactions.map(t => [t.date, t.payee, t.amount]), [['2026-01-02', 'EXAMPLE SHOP', -1200]]);
    });

    await t.test('Debit and Credit columns, whichever sign the debit is written with', () => {
        const csv = 'Date,Description,Debit,Credit\n2026-01-02,SHOP,12.00,\n2026-01-03,SHOP,-5.00,\n2026-01-04,PAY,,100.00\n';
        assert.deepStrictEqual(R.readRegister(csv).transactions.map(t => t.amount), [-1200, -500, 10000]);
    });

    await t.test("this repo's Military Star CSV, where Outflow is the only amount column", () => {
        const csv = 'Date,Memo,Payee,Outflow\n2026-07-06,Charge: 1,EXAMPLE-STORE.com,$20.00\n2026-07-10,ACH Online Pymt,ECP Payment,-$100.00\n';
        assert.deepStrictEqual(R.readRegister(csv).transactions.map(t => t.amount), [-2000, 10000]);
    });

    await t.test('an export with no amount column is refused, not misread', () => {
        assert.throws(() => R.readRegister('Date,Description\n2026-01-01,X\n'), /No amount column/);
    });
});

// A bank's year and YNAB's, with one of each kind of difference
function sampleYear() {
    const bank = [
        {date: '2026-01-02', payee: 'EXAMPLE SHOP #1', amount: -1200},
        {date: '2026-01-10', payee: 'EXAMPLE PAYROLL', amount: 50000},
        {date: '2026-02-01', payee: 'EXAMPLE RENT CO', amount: -90000},  // YNAB has it 6 days later
        {date: '2026-03-03', payee: 'EXAMPLE CAFE', amount: -500},       // YNAB has $6
        {date: '2026-04-04', payee: 'FORGOTTEN STORE', amount: -3000},   // not in YNAB
        {date: '2026-05-05', payee: 'EXAMPLE SHOP #2', amount: -1200}
    ];
    const ynab = [
        {account: 'Checking', date: '2026-01-03', payee: 'Example Shop', amount: -1200},
        {account: 'Checking', date: '2026-01-10', payee: 'Example Payroll', amount: 50000},
        {account: 'Checking', date: '2026-02-07', payee: 'Rent', amount: -90000},
        {account: 'Checking', date: '2026-03-03', payee: 'Example Cafe', amount: -600},
        {account: 'Checking', date: '2026-05-05', payee: 'Example Shop', amount: -1200},
        {account: 'Checking', date: '2026-06-06', payee: 'Typo Entry', amount: -4000}, // not at the bank
        {account: 'Savings', date: '2026-01-10', payee: 'Elsewhere', amount: -100}
    ];
    return {bank, ynab};
}

test('compare sorts a year into matched, missing, extra and mismatched', () => {
    const {bank, ynab} = sampleYear();
    const result = R.compare(bank, ynab, {account: 'Checking', from: '2026-01-01', to: '2026-12-31'});

    assert.strictEqual(result.matched.length, 3);
    assert.deepStrictEqual(result.missing.map(t => t.payee), ['FORGOTTEN STORE']);
    assert.deepStrictEqual(result.extra.map(t => t.payee), ['Typo Entry']);
    assert.deepStrictEqual(result.mismatched.map(m => [m.kind, m.bank.payee, m.ynab.date]), [
        ['date', 'EXAMPLE RENT CO', '2026-02-07'],
        ['amount', 'EXAMPLE CAFE', '2026-03-03']
    ]);
    assert.strictEqual(result.flipped, false);
    assert.strictEqual(result.totals.difference, result.totals.bank - result.totals.ynab);
    assert.strictEqual(result.totals.difference, -3000 + 100 + 4000);
});

test('compare pairs two same-amount purchases with the closest dates', () => {
    const bank = [{date: '2026-01-02', payee: 'SHOP', amount: -1200}, {date: '2026-01-04', payee: 'SHOP', amount: -1200}];
    const ynab = [{date: '2026-01-04', payee: 'Shop', amount: -1200}, {date: '2026-01-02', payee: 'Shop', amount: -1200}];
    const result = R.compare(bank, ynab);
    assert.deepStrictEqual(result.matched.map(m => [m.bank.date, m.ynab.date]),
        [['2026-01-02', '2026-01-02'], ['2026-01-04', '2026-01-04']]);
});

test('compare reads a card issuer that writes purchases as positive', () => {
    const {bank, ynab} = sampleYear();
    const issuer = bank.map(t => Object.assign({}, t, {amount: -t.amount}));

    const auto = R.compare(issuer, ynab, {account: 'Checking'});
    assert.strictEqual(auto.flipped, true);
    assert.strictEqual(auto.matched.length, 3);

    const asGiven = R.compare(issuer, ynab, {account: 'Checking', sign: 'bank'});
    assert.strictEqual(asGiven.matched.length, 0);
});

test('compare looks past the end of the year for the other half of a pair', () => {
    const bank = [{date: '2026-01-01', payee: 'SHOP', amount: -1200}];
    const ynab = [{date: '2025-12-31', payee: 'Shop', amount: -1200},
                  {date: '2025-12-30', payee: 'Last year', amount: -800}];
    const result = R.compare(bank, ynab, {from: '2026-01-01', to: '2026-12-31'});
    assert.strictEqual(result.matched.length, 1);
    // Last year's unpaired YNAB entry belongs to last year's check, not this one
    assert.deepStrictEqual(result.extra, []);
});

test('compare needs to be told which account when the export holds several', () => {
    const {bank, ynab} = sampleYear();
    assert.throws(() => R.compare(bank, ynab), /holds 2 accounts/);
    assert.throws(() => R.compare(bank, ynab, {account: 'Nope'}), /No YNAB transactions/);
});

test('differenceRows lists each difference once, in date order', () => {
    const {bank, ynab} = sampleYear();
    const rows = R.differenceRows(R.compare(bank, ynab, {account: 'Checking'}));
    assert.deepStrictEqual(rows.map(r => [r.status, r.bank_date || r.ynab_date]), [
        ['date differs', '2026-02-01'],
        ['amount differs', '2026-03-03'],
        ['missing from YNAB', '2026-04-04'],
        ['not in bank records', '2026-06-06']
    ]);
    assert.strictEqual(rows[1].note, 'off by -$1.00');
    const csv = R.toCsv(R.DIFFERENCE_COLUMNS, rows);
    assert.strictEqual(R.parseCsv(csv).length, 5);
});

test('checkStatements', async (t) => {
    const statements = [
        {name: 'Feb', start: '2026-02-01', end: '2026-02-28', opening: 15000, closing: 12000, activity: -3000},
        {name: 'Jan', start: '2026-01-01', end: '2026-01-31', opening: 10000, closing: 15000, activity: 5000},
        {name: 'Mar', start: '2026-03-01', end: '2026-03-31', opening: 12000, closing: 12000}
    ];

    await t.test('passes a run that adds up and carries over, in any order', () => {
        const result = R.checkStatements(statements, {from: '2026-01-01', to: '2026-03-31'});
        assert.deepStrictEqual(result.problems, []);
        assert.deepStrictEqual(result.statements.map(s => [s.name, s.balanced]),
            [['Jan', true], ['Feb', true], ['Mar', undefined]]);
    });

    await t.test('reports activity that does not add up', () => {
        const wrong = statements.map(s => s.name === 'Feb' ? Object.assign({}, s, {activity: -2000}) : s);
        const {problems} = R.checkStatements(wrong);
        assert.deepStrictEqual(problems.map(p => p.kind), ['balance']);
        assert.match(problems[0].message, /\$10\.00 unexplained|-\$10\.00 unexplained/);
    });

    await t.test('reports a balance that does not carry over, and a missing month', () => {
        const {problems} = R.checkStatements([statements[1],
            {name: 'Apr', start: '2026-04-01', end: '2026-04-30', opening: 9000, closing: 9000}]);
        assert.deepStrictEqual(problems.map(p => p.kind), ['carryover', 'gap']);
        assert.match(problems[1].message, /2026-02-01 to 2026-03-31/);
    });

    await t.test('reports overlapping statements', () => {
        const {problems} = R.checkStatements([statements[1],
            {name: 'Feb', start: '2026-01-25', end: '2026-02-28', opening: 15000, closing: 15000}]);
        assert.deepStrictEqual(problems.map(p => p.kind), ['overlap']);
    });

    await t.test('reports a year the statements do not cover', () => {
        const {problems} = R.checkStatements(statements, {from: '2026-01-01', to: '2026-12-31'});
        assert.deepStrictEqual(problems.map(p => p.message), ['No statement covers 2026-04-01 to 2026-12-31']);
    });

    await t.test('treats a credit card balance as what is owed', () => {
        // $50 of purchases (activity -$50 YNAB's way) raises what is owed from $100 to $150
        const card = [{name: 'Jan', start: '2026-01-01', end: '2026-01-31', opening: 10000, closing: 15000, activity: -5000}];
        assert.strictEqual(R.checkStatements(card, {kind: 'credit'}).ok, true);
        assert.strictEqual(R.checkStatements(card).ok, false);
    });
});

// --- The command line -------------------------------------------------------------

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-test-'));
}

function run(args) {
    const lines = [];
    const code = main(args, line => lines.push(line));
    return {code, output: lines.join('\n')};
}

test('reconcile compare from the command line', () => {
    const dir = tempDir();
    const bank = path.join(dir, 'bank.csv');
    const ynab = path.join(dir, 'ynab.csv');
    const out = path.join(dir, 'differences.csv');

    fs.writeFileSync(bank, 'Date,Description,Amount\n01/02/2026,EXAMPLE SHOP,-12.00\n01/09/2026,FORGOTTEN STORE,-30.00\n12/31/2025,LAST YEAR,-1.00\n');
    fs.writeFileSync(ynab, [YNAB_HEADER,
        ynabRow('Checking', '01/03/2026', 'Example Shop', '', '$12.00', '$0.00'),
        ynabRow('Savings', '01/03/2026', 'Other', '', '$5.00', '$0.00')].join('\n'));

    const {code, output} = run(['compare', '--bank', bank, '--ynab', ynab, '--account', 'Checking',
                                '--year', '2026', '--out', out]);
    assert.strictEqual(code, 1, output);
    assert.match(output, /matched: +1/);
    assert.match(output, /missing from YNAB: +1/);
    const written = R.parseCsv(fs.readFileSync(out, 'utf8'));
    assert.deepStrictEqual(written[1].slice(0, 4), ['missing from YNAB', '2026-01-09', '-$30.00', 'FORGOTTEN STORE']);

    // Without the account, the two-account export is refused with a usable message
    const refused = run(['compare', '--bank', bank, '--ynab', ynab]);
    assert.strictEqual(refused.code, 2);
    assert.match(refused.output, /choose one/);
});

test('reconcile statements from the command line', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'jan.csv'), 'Date,Description,Amount\n2026-01-05,SHOP,-20.00\n2026-01-15,PAY,70.00\n');
    fs.writeFileSync(path.join(dir, 'statements.csv'), [
        'account,name,start,end,opening,closing,kind,transactions',
        'Checking,January,2026-01-01,2026-01-31,$100.00,$150.00,,jan.csv',
        'Checking,February,2026-02-01,2026-02-28,$150.00,$150.00,,',
        'Card,January,2026-01-01,2026-01-31,$0.00,$40.00,credit,',
        'Card,February,2026-02-01,2026-02-28,$45.00,$0.00,credit,'
    ].join('\n'));

    const {code, output} = run(['statements', '--manifest', path.join(dir, 'statements.csv'),
                                '--from', '2026-01-01', '--to', '2026-02-28']);
    assert.strictEqual(code, 1, output);
    assert.match(output, /Checking: 2 statements, 1 with transactions to add up — all reconcile/);
    assert.match(output, /Card: 2 statements, 0 with transactions to add up — 1 problem/);
    assert.match(output, /carryover +January closes at \$40\.00 but February opens at \$45\.00/);
});

test('reconcile explains how to use it when run without a command', () => {
    assert.strictEqual(run([]).code, 2);
    assert.match(run(['compare', '--bank']).output, /--bank needs a value/);
});

// The page script reads element ids and the page supplies them; a change to either
// alone breaks the page silently in the browser
test('the Bank vs YNAB page and its script still agree', () => {
    const docs = path.join(__dirname, '..', 'docs');
    const html = fs.readFileSync(path.join(docs, 'reconcile', 'index.html'), 'utf8');
    const script = fs.readFileSync(path.join(docs, 'static', 'reconcile_page.js'), 'utf8');

    const ids = [...script.matchAll(/getElementById\('([^']+)'\)/g)].map(match => match[1]);
    assert.ok(ids.length >= 9, `expected the page script to look up its elements, found ${ids.length}`);
    ids.forEach(id => assert.match(html, new RegExp(`id="${id}"`), `#${id} is missing from the page`));

    for (const [, src] of html.matchAll(/<script src="([^"]+)"/g)) {
        assert.ok(fs.existsSync(path.join(docs, 'reconcile', src)), `${src} does not exist`);
    }
    // Every Reconcile function the page calls is one the module provides
    for (const [, name] of script.matchAll(/Reconcile\.(\w+)/g)) {
        assert.ok(name in R, `reconcile.js has no ${name}`);
    }
});
