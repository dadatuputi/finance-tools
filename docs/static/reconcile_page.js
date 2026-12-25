// The Bank vs YNAB Check page. The work is done by reconcile.js; this only reads the
// files and shows the result.

const ui = {
    bank: document.getElementById('bankInput'),
    ynab: document.getElementById('ynabInput'),
    account: document.getElementById('accountSelect'),
    year: document.getElementById('yearInput'),
    days: document.getElementById('daysInput'),
    compare: document.getElementById('compareButton'),
    download: document.getElementById('downloadButton'),
    summary: document.getElementById('summary'),
    differences: document.getElementById('differences')
};

const loaded = {bank: null, ynab: null, rows: []};
ui.year.value = new Date().getFullYear() - 1;

function readFile(input) {
    return input.files[0] ? input.files[0].text() : Promise.resolve(null);
}

function showError(message) {
    ui.summary.innerHTML = '';
    const line = document.createElement('div');
    line.className = 'warning';
    line.textContent = message;
    ui.summary.appendChild(line);
}

async function onFilesChanged() {
    try {
        const [bankText, ynabText] = await Promise.all([readFile(ui.bank), readFile(ui.ynab)]);
        loaded.bank = bankText === null ? null : Reconcile.readRegister(bankText).transactions;
        loaded.ynab = ynabText === null ? null : Reconcile.readRegister(ynabText).transactions;

        ui.account.innerHTML = '';
        const names = loaded.ynab ? Reconcile.accounts(loaded.ynab) : [];
        if (names.length <= 1) ui.account.appendChild(new Option(names[0] || '(only one account)', ''));
        names.forEach(name => { if (names.length > 1) ui.account.appendChild(new Option(name, name)); });

        ui.compare.disabled = !(loaded.bank && loaded.ynab);
        ui.summary.textContent = '';
    } catch (error) {
        ui.compare.disabled = true;
        showError(error.message);
    }
}

function compare() {
    try {
        const year = ui.year.value;
        const result = Reconcile.compare(loaded.bank, loaded.ynab, {
            account: ui.account.value || undefined,
            from: year ? `${year}-01-01` : undefined,
            to: year ? `${year}-12-31` : undefined,
            days: Number(ui.days.value)
        });
        loaded.rows = Reconcile.differenceRows(result);

        const money = Reconcile.formatMoney;
        ui.summary.innerHTML = '';
        [
            `${result.matched.length} matched, ${result.missing.length} missing from YNAB, ` +
                `${result.extra.length} in YNAB but not the bank, ${result.mismatched.length} with a different date or amount`,
            `Bank total ${money(result.totals.bank)}, YNAB total ${money(result.totals.ynab)}, ` +
                `difference ${money(result.totals.difference)}`,
            result.flipped ? 'This bank writes purchases as positive amounts, so its signs were flipped.' : ''
        ].filter(Boolean).forEach(text => {
            const line = document.createElement('div');
            line.textContent = text;
            ui.summary.appendChild(line);
        });

        renderTable(loaded.rows);
        ui.download.disabled = !loaded.rows.length;
    } catch (error) {
        showError(error.message);
    }
}

function renderTable(rows) {
    ui.differences.innerHTML = '';
    if (!rows.length) { ui.differences.textContent = 'No differences: everything matches.'; return; }

    const table = document.createElement('table');
    const header = document.createElement('tr');
    Reconcile.DIFFERENCE_COLUMNS.forEach(key => {
        const th = document.createElement('th');
        th.textContent = key.replace('_', ' ');
        header.appendChild(th);
    });
    table.appendChild(header);
    rows.forEach(row => {
        const tr = document.createElement('tr');
        Reconcile.DIFFERENCE_COLUMNS.forEach(key => {
            const td = document.createElement('td');
            td.textContent = row[key];
            tr.appendChild(td);
        });
        table.appendChild(tr);
    });
    ui.differences.appendChild(table);
}

function download() {
    const csv = Reconcile.toCsv(Reconcile.DIFFERENCE_COLUMNS, loaded.rows);
    const link = document.createElement('a');
    link.href = window.URL.createObjectURL(new Blob([csv], {type: 'text/csv'}));
    link.download = `bank-vs-ynab-${ui.year.value || 'all'}.csv`;
    link.click();
}

ui.bank.addEventListener('change', onFilesChanged);
ui.ynab.addEventListener('change', onFilesChanged);
ui.compare.addEventListener('click', compare);
ui.download.addEventListener('click', download);
