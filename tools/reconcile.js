#!/usr/bin/env node
'use strict';

// The yearly records check, from the command line. Uses docs/static/reconcile.js, the
// same file the browser page runs.
//
//   node tools/reconcile.js compare --bank bank.csv --ynab register.csv [options]
//       List bank transactions missing from YNAB, YNAB transactions the bank doesn't
//       have, and pairs whose date or amount differ.
//
//   node tools/reconcile.js statements --manifest statements.csv [options]
//       Check each statement's opening + activity = closing, that each closing balance
//       carries over to the next statement, and that no days are missing.
//
// Options:
//   --year 2026            limit to one calendar year (or --from / --to YYYY-MM-DD)
//   --account NAME         the YNAB account to compare, when the export holds several
//   --days 3               dates this close count as the same transaction
//   --sign auto|bank|flip  whether purchases in the bank CSV are negative (bank),
//                          positive (flip), or let the tool decide (auto, the default)
//   --date-order mdy|dmy   how to read dates like 03/04/2026 (default mdy)
//   --out FILE             write the differences as CSV
//
// The statements manifest is a CSV with one row per statement:
//
//   account,name,start,end,opening,closing,kind,transactions
//
// kind is "credit" for a card or loan (the balance is what is owed) and blank
// otherwise. transactions, if given, is a CSV of that statement's transactions (a path
// relative to the manifest); with it, the balance arithmetic is checked as well as the
// carry-over between statements.
//
// Exits 0 when everything reconciles, 1 when there are differences, 2 on bad input.

const fs = require('fs');
const path = require('path');
const R = require('../docs/static/reconcile.js');

function parseArgs(argv) {
    const [command, ...rest] = argv;
    const options = {};
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
        const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        const value = rest[i + 1];
        if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
        options[key] = value;
        i++;
    }
    if (options.year) {
        if (!/^\d{4}$/.test(options.year)) throw new Error('--year takes a year, like 2026');
        options.from = options.from || `${options.year}-01-01`;
        options.to = options.to || `${options.year}-12-31`;
    }
    if (options.days) options.days = Number(options.days);
    return {command, options};
}

const read = file => fs.readFileSync(file, 'utf8');

function compareCommand(options, out) {
    if (!options.bank || !options.ynab) throw new Error('compare needs --bank and --ynab');

    const bank = R.readRegister(read(options.bank), options);
    const ynab = R.readRegister(read(options.ynab), options);
    if (ynab.format !== 'ynab') {
        out(`Note: ${options.ynab} does not look like a YNAB register export; reading it anyway.`);
    }

    const result = R.compare(bank.transactions, ynab.transactions, options);
    const period = options.from || options.to ? ` (${options.from || '…'} to ${options.to || '…'})` : '';

    out(`Compared ${path.basename(options.bank)} with ${options.account || 'YNAB'}${period}`);
    if (result.flipped) out('  Bank amounts were read with the opposite sign (purchases positive).');
    out(`  matched:                 ${result.matched.length}`);
    out(`  missing from YNAB:       ${result.missing.length}`);
    out(`  in YNAB, not in bank:    ${result.extra.length}`);
    out(`  date or amount differs:  ${result.mismatched.length}`);
    out(`  bank total ${R.formatMoney(result.totals.bank)}, YNAB total ${R.formatMoney(result.totals.ynab)}, ` +
        `difference ${R.formatMoney(result.totals.difference)}`);

    const rows = R.differenceRows(result);
    for (const row of rows) {
        out(`  ${row.status.padEnd(20)} ${row.bank_date || row.ynab_date}  ` +
            `${(row.bank_amount || row.ynab_amount).padStart(12)}  ${row.bank_payee || row.ynab_payee}` +
            (row.note ? `  (${row.note})` : ''));
    }

    if (options.out) {
        fs.writeFileSync(options.out, R.toCsv(R.DIFFERENCE_COLUMNS, rows));
        out(`Wrote ${rows.length} difference${rows.length === 1 ? '' : 's'} to ${options.out}`);
    }
    return rows.length === 0;
}

function statementsCommand(options, out) {
    if (!options.manifest) throw new Error('statements needs --manifest');

    const base = path.dirname(options.manifest);
    const rows = R.parseCsv(read(options.manifest));
    const header = rows[0].map(name => name.trim().toLowerCase());
    for (const required of ['account', 'start', 'end', 'opening', 'closing']) {
        if (!header.includes(required)) throw new Error(`The manifest has no "${required}" column`);
    }

    const byAccount = new Map();
    rows.slice(1).forEach((cells, index) => {
        const get = key => (cells[header.indexOf(key)] || '').trim();
        const statement = {
            name: get('name') || `${get('account')} ${get('end')}`,
            start: R.parseDate(get('start'), options.dateOrder),
            end: R.parseDate(get('end'), options.dateOrder),
            opening: R.parseMoney(get('opening')),
            closing: R.parseMoney(get('closing'))
        };
        if (get('transactions')) {
            const register = R.readRegister(read(path.resolve(base, get('transactions'))), options);
            statement.activity = R.activityBetween(register.transactions, statement.start, statement.end);
        }
        const account = get('account');
        if (!byAccount.has(account)) byAccount.set(account, {kind: get('kind'), statements: []});
        byAccount.get(account).statements.push(statement);
        if (index === 0 && !account) throw new Error('Manifest row 2 has no account');
    });

    let ok = true;
    for (const [account, {kind, statements}] of byAccount) {
        const result = R.checkStatements(statements, {kind, from: options.from, to: options.to});
        const checked = result.statements.filter(s => s.balanced !== undefined).length;
        out(`${account}: ${statements.length} statement${statements.length === 1 ? '' : 's'}, ` +
            `${checked} with transactions to add up — ${result.ok ? 'all reconcile' : `${result.problems.length} problem(s)`}`);
        for (const problem of result.problems) out(`  ${problem.kind.padEnd(9)} ${problem.message}`);
        ok = ok && result.ok;
    }
    return ok;
}

function main(argv, out = console.log) {
    let parsed;
    try {
        parsed = parseArgs(argv);
        const commands = {compare: compareCommand, statements: statementsCommand};
        const command = commands[parsed.command];
        if (!command) {
            out('Usage: node tools/reconcile.js compare|statements [options] — see the top of this file');
            return 2;
        }
        return command(parsed.options, out) ? 0 : 1;
    } catch (error) {
        out(`Error: ${error.message}`);
        return 2;
    }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {main};
