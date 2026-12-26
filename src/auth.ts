/** Optional login with a single password, set through `npm run set-password`. */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const COOKIE = 'videorekorder_session';
const SESSION_MS = 90 * 24 * 3_600_000;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 60_000;
export const MIN_PASSWORD_LENGTH = 8;

const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
/** Sessions are stored hashed, so a copy of the database does not contain usable logins. */
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export const isLoopback = (host: string) => host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);

export class Auth {
  #db: DatabaseSync;
  #localOnly: boolean;
  #failures = new Map<string, { count: number; since: number }>();

  constructor(db: DatabaseSync, host: string) {
    this.#db = db;
    this.#localOnly = isLoopback(host);
  }

  get hasPassword(): boolean {
    return this.#stored() !== undefined;
  }

  #stored(): string | undefined {
    return this.#db.prepare("SELECT value FROM meta WHERE key = 'password'").get()?.value as string | undefined;
  }

  /** Sets or removes the password and logs everyone out. */
  async setPassword(password: string | null): Promise<void> {
    if (password === null) {
      this.#db.prepare("DELETE FROM meta WHERE key = 'password'").run();
    } else {
      if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`The password needs at least ${MIN_PASSWORD_LENGTH} characters`);
      const salt = randomBytes(16);
      const key = await derive(password, salt, 32);
      this.#db.prepare("INSERT OR REPLACE INTO meta VALUES ('password', ?)").run(`${salt.toString('hex')}:${key.toString('hex')}`);
    }
    this.#db.exec('DELETE FROM sessions');
  }

  /** Without a password, access is limited to this computer. */
  isAllowed(request: IncomingMessage): boolean {
    if (!this.hasPassword) {
      // Checking the name as well keeps out websites that point their own domain at 127.0.0.1.
      const name = (request.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      return this.#localOnly && isLoopback(name);
    }
    const token = this.#token(request);
    return token !== undefined
      && this.#db.prepare('SELECT 1 FROM sessions WHERE token = ? AND expires > ?').get(hashToken(token), Date.now()) !== undefined;
  }

  /** Returns the session cookie, or a message saying why there is none. */
  async login(request: IncomingMessage, password: string): Promise<{ cookie: string } | { error: string; status: number }> {
    const stored = this.#stored();
    if (!stored) return { error: 'No password is set. Run “npm run set-password” on the server.', status: 403 };
    const now = Date.now();
    for (const [address, entry] of this.#failures) if (now - entry.since > LOCKOUT_MS) this.#failures.delete(address);
    const address = request.socket.remoteAddress ?? '';
    const attempts = this.#failures.get(address) ?? { count: 0, since: now };
    if (attempts.count >= MAX_FAILURES) return { error: 'Too many attempts. Try again in a minute.', status: 429 };
    // Counted before the slow check, so parallel guesses don't slip through.
    this.#failures.set(address, { count: attempts.count + 1, since: now });

    const [salt, key] = stored.split(':').map((part) => Buffer.from(part, 'hex')) as [Buffer, Buffer];
    if (!timingSafeEqual(await derive(password, salt, key.length), key)) return { error: 'Wrong password', status: 401 };
    this.#failures.delete(address);

    const token = randomBytes(32).toString('base64url');
    this.#db.prepare('DELETE FROM sessions WHERE expires < ?').run(now);
    this.#db.prepare('INSERT INTO sessions VALUES (?, ?)').run(hashToken(token), now + SESSION_MS);
    return { cookie: this.#cookie(request, token, SESSION_MS / 1000) };
  }

  /** Ends the session and returns a cookie that clears it in the browser. */
  logout(request: IncomingMessage): string {
    const token = this.#token(request);
    if (token) this.#db.prepare('DELETE FROM sessions WHERE token = ?').run(hashToken(token));
    return this.#cookie(request, '', 0);
  }

  #token(request: IncomingMessage): string | undefined {
    return request.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  }

  #cookie(request: IncomingMessage, value: string, maxAge: number): string {
    const secure = request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  }
}
