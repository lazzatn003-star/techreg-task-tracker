// Настоящий PostgreSQL 17 для тестов статусов: запуск временного сервера и
// постоянные соединения через psql. Каждое соединение — отдельный процесс
// сервера, поэтому два запроса действительно выполняются одновременно.
// Сервер слушает только 127.0.0.1, данные — во временной папке, после тестов
// они удаляются. Рабочая база не используется.
//
//   python -I tests/status/fetch_postgres.py   # 1 раз

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('./vendor/postgresql-17.11-1/pgsql/bin/', import.meta.url));
const exe = (name) => join(BIN, name + '.exe');
const SEP = '\x1f';

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

export async function startServer() {
  if (!existsSync(exe('pg_ctl'))) {
    throw new Error('Нет PostgreSQL. Сначала: python -I tests/status/fetch_postgres.py');
  }
  const dir = mkdtempSync(join(tmpdir(), 'techreg-pg-'));
  const data = join(dir, 'data');
  const port = await freePort();
  execFileSync(exe('initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'], { stdio: 'ignore' });
  // stdio ignore: иначе процесс сервера держит каналы pg_ctl открытыми
  execFileSync(exe('pg_ctl'), ['-D', data, '-l', join(dir, 'server.log'), '-w',
    '-o', `-p ${port} -c listen_addresses=127.0.0.1`, 'start'], { stdio: 'ignore' });
  const open = [];
  return {
    async connect(database) {
      const conn = new Connection(port, database || 'postgres');
      open.push(conn);
      conn.pid = await conn.value('select pg_backend_pid()');
      return conn;
    },
    // Файл SQL целиком (несколько операторов); первая же ошибка прерывает
    run(database, sql) {
      execFileSync(exe('psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', database,
        '-X', '-q', '-v', 'ON_ERROR_STOP=1'], { input: sql, env: { ...process.env, PGCLIENTENCODING: 'UTF8' },
        stdio: ['pipe', 'ignore', 'pipe'] });
    },
    stop() {
      for (const conn of open) conn.close();
      try {
        execFileSync(exe('pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }
  };
}

export class Connection {
  constructor(port, database) {
    this.buffer = '';
    this.waiting = [];
    this.counter = 0;
    this.process = spawn(exe('psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', database,
      '-X', '-q', '-A', '-t', '-F', SEP], { env: { ...process.env, PGCLIENTENCODING: 'UTF8' }, stdio: ['pipe', 'pipe', 'ignore'] });
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk) => { this.buffer += chunk; this.drain(); });
    this.process.on('exit', () => {
      for (const item of this.waiting.splice(0)) item.reject(new Error('соединение закрыто'));
    });
  }

  drain() {
    while (this.waiting.length) {
      const { marker, resolve } = this.waiting[0];
      const text = this.buffer.replace(/\r/g, '');
      const end = new RegExp(`(^|\\n)${marker} (true|false) (\\S+)\\n${marker}-MSG ([^\\n]*)\\n`).exec(text);
      if (!end) return;
      const body = text.slice(0, end.index);
      this.buffer = text.slice(end.index + end[0].length);
      this.waiting.shift();
      const ok = end[2] === 'false';
      resolve({
        ok,
        rows: body === '' ? [] : body.split('\n').map((line) => line.split(SEP)),
        code: ok ? null : end[3],
        message: ok ? '' : end[4]
      });
    }
  }

  // Один оператор SQL. Ответ — { ok, rows (строки полей), code, message }.
  query(sql) {
    const marker = `@@END${++this.counter}`;
    const promise = new Promise((resolve, reject) => this.waiting.push({ marker, resolve, reject }));
    const statement = sql.trim().replace(/;$/, '');
    this.process.stdin.write(`${statement}\n;\n\\echo ${marker} :ERROR :SQLSTATE\n\\echo ${marker}-MSG :LAST_ERROR_MESSAGE\n`);
    return promise;
  }

  // Значение первого поля первой строки; ошибка прерывает проверку
  async value(sql) {
    const result = await this.must(sql);
    return result.rows.length ? result.rows[0][0] : null;
  }

  async must(sql) {
    const result = await this.query(sql);
    if (!result.ok) throw new Error(`${result.code} ${result.message} — запрос: ${sql.slice(0, 200)}`);
    return result;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.process.stdin.end('\\q\n'); } catch { /* уже закрыто */ }
    this.process.kill();
  }
}
