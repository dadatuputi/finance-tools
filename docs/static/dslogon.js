// Generates passwords that meet the DS Logon rules. Ported from
// https://gist.github.com/dadatuputi/1f19e434514fe5278fea60890642dc39

const LOWERCASE = 'abcdefghijklmnopqrstuvwxyz';
const UPPERCASE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const NUMBERS = '0123456789';
const SPECIAL = '@_#/,;~`%&=\':!$*+().{}|?><^[]-"\\';
const CHAR_SETS = [LOWERCASE, UPPERCASE, NUMBERS, SPECIAL];
const ALL_CHARS = CHAR_SETS.join('');

const MIN_LENGTH = 15;
const MAX_LENGTH = 128;

// A new password needs this many characters that do not appear in the current one. See
// https://www.reddit.com/r/VeteransBenefits/comments/1avm2wf/satisfying_ds_logon_password_requirements/
const MIN_DIFFERENT = 8;

// Random integer in [0, max). Values past the last whole multiple of max are redrawn:
// taking the remainder of those would favor the lower numbers.
function randomInt(max) {
    const limit = Math.floor(2 ** 32 / max) * max;
    const buffer = new Uint32Array(1);
    do {
        crypto.getRandomValues(buffer);
    } while (buffer[0] >= limit);
    return buffer[0] % max;
}

function pickRandom(chars) {
    return chars[randomInt(chars.length)];
}

// Fisher-Yates shuffle of a string
function shuffle(text) {
    const chars = [...text];
    for (let i = chars.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}

function removeChars(source, toRemove) {
    return [...source].filter(ch => !toRemove.includes(ch)).join('');
}

// How many characters to leave out of the new password. A long password could otherwise
// use every character there is, leaving nothing different for the one after it.
function reserveCount(length) {
    const unreservedLength = ALL_CHARS.length - MIN_DIFFERENT;
    return Math.min(MIN_DIFFERENT, Math.max(0, length - unreservedLength));
}

function generatePassword(length, current = '') {
    if (!Number.isInteger(length) || length < MIN_LENGTH || length > MAX_LENGTH) {
        throw new Error(`Length must be a whole number from ${MIN_LENGTH} to ${MAX_LENGTH}.`);
    }

    let guaranteed = '';
    if (current) {
        const unused = removeChars(ALL_CHARS, current);
        if (unused.length < MIN_DIFFERENT) {
            throw new Error('Your current password uses too many different characters for any new password ' +
                            `to have ${MIN_DIFFERENT} that are not in it. You may have to reset it through "Forgot Password".`);
        }
        guaranteed = shuffle(unused).slice(0, MIN_DIFFERENT);
    }

    // Reserve only from what is not already guaranteed a place in this password
    const reserved = shuffle(removeChars(ALL_CHARS, guaranteed)).slice(0, reserveCount(length));
    const sets = CHAR_SETS.map(set => removeChars(set, reserved));

    let password = sets.map(pickRandom).join('') + guaranteed;
    const pool = sets.join('');
    while (password.length < length) {
        password += pickRandom(pool);
    }

    return {
        password: shuffle(password),
        reserved,
        different: new Set(removeChars(password, current)).size
    };
}

// DOM Elements
const form = document.getElementById('form');
const currentInput = document.getElementById('current');
const lengthInput = document.getElementById('length');
const passwordOutput = document.getElementById('password');
const copyButton = document.getElementById('copy');
const statusText = document.getElementById('status');

function showStatus(message, isError = false) {
    statusText.textContent = message;
    statusText.className = isError ? 'summary error' : 'summary';
}

form.addEventListener('submit', (e) => {
    e.preventDefault();
    passwordOutput.textContent = '';
    copyButton.disabled = true;

    try {
        const current = currentInput.value;
        const {password, reserved, different} = generatePassword(Number(lengthInput.value), current);
        passwordOutput.textContent = password;
        copyButton.disabled = false;

        const notes = [`${password.length} characters.`];
        if (current) notes.push(`${different} different characters that are not in your current password.`);
        if (reserved) notes.push(`Left out so your next password can differ: ${reserved}`);
        showStatus(notes.join(' '));
    } catch (error) {
        showStatus(error.message, true);
    }
});

copyButton.addEventListener('click', async () => {
    try {
        await navigator.clipboard.writeText(passwordOutput.textContent);
        showStatus('Password copied to clipboard.');
    } catch (error) {
        showStatus('Could not copy. Select the password and copy it yourself.', true);
    }
});
