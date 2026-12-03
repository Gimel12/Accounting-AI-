// Local operator only. No web route can create an accountant or import proxy accounts.
import { readFileSync } from 'node:fs';
import { importHtpasswd, provisionAccountant } from './auth.js';

try {
  const args = process.argv.slice(2);
  const offset = args.indexOf('--data');
  if (offset >= 0) args.splice(offset, 2);
  const [command, a, b, c] = args;
  if (command === 'accountant' && args.length === 2) {
    if (process.stdin.isTTY) throw new Error('Pass the password on standard input from a secure prompt or password manager.');
    const password = readFileSync(0,'utf8').replace(/\r?\n$/, '');
    const user = await provisionAccountant(a, password);
    console.log('Created accountant ' + user.username);
  } else if (command === 'import-htpasswd' && args.length === 4) {
    for (const user of importHtpasswd(readFileSync(a,'utf8'), b, c)) console.log(user.username + ': ' + user.status);
  } else throw new Error('Usage: node server/provision.js --data DIRECTORY accountant USERNAME | import-htpasswd FILE ACCOUNTANT CLIENT');
} catch (e) { console.error(e.message); process.exitCode = 1; }
