/** Sets the login password (or removes it with --remove). Works while the server is running. */
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { Auth } from '../src/auth.ts';
import { loadSettings } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';

const settings = loadSettings();
const auth = new Auth(openDatabase(settings.dataDir), settings.host);

if (process.argv.includes('--remove')) {
  await auth.setPassword(null);
  console.log('Password removed. The recorder can now only be used from this computer.');
  process.exit(0);
}

// Typed characters go to a sink, so the password never appears on screen.
const sink = new Writable({ write: (_chunk, _encoding, done) => done() });
const input = createInterface({ input: process.stdin, output: sink, terminal: process.stdin.isTTY });
const lines = input[Symbol.asyncIterator]();
async function ask(question: string): Promise<string> {
  process.stdout.write(question);
  const { value, done } = await lines.next();
  process.stdout.write('\n');
  if (done) process.exit(1);
  return value;
}

const password = await ask('New password: ');
if (password !== (await ask('Repeat it: '))) {
  console.error('The passwords differ, nothing was changed.');
  process.exit(1);
}
try {
  await auth.setPassword(password);
  console.log('Password set. All devices have to log in (again).');
  process.exit(0);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
