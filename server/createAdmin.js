import 'dotenv/config';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { createUser } from './users.js';

/**
 * Creates a super admin from the server's own terminal: `npm run create-admin`.
 *
 * The password is typed here and only its hash is stored, so it never sits in
 * .env, in the shell history or in a chat.
 */
if (!process.stdin.isTTY) {
  console.error('Run this in a terminal (over ssh, use ssh -t).');
  process.exit(1);
}

let hidden = false;
const output = new Writable({
  write(chunk, encoding, done) {
    if (!hidden) process.stdout.write(chunk, encoding);
    done();
  },
});
const rl = readline.createInterface({ input: process.stdin, output, terminal: true });

async function askHidden(question) {
  process.stdout.write(question);
  hidden = true;
  const answer = await rl.question('');
  hidden = false;
  process.stdout.write('\n');
  return answer;
}

try {
  const email = await rl.question('Email: ');
  const password = await askHidden('Password (stays hidden): ');
  if (password !== await askHidden('Password again: ')) throw new Error('The two passwords do not match.');
  const user = createUser({ email, password, role: 'superadmin' });
  console.log(`Created ${user.email}. You can log in now.`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  rl.close();
}
