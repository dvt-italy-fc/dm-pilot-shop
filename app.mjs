// Sample application of the dynamic conformity tests (R1-6): web, worker, scheduled and
// migrate roles from one image. VARIANT (a file written at build time) breaks one rule:
//   rename-column       release N renames items.title, still written by N-1 (REQ-AT-COMMON-8)
//   migrate-once        the migration cannot run twice
//   lose-job            the worker marks a job done when it takes it (lost when killed)
//   jobs-v2             jobs written in format v2; the worker reads v1 and v2
//   jobs-v2-strict      jobs written in format v2; the worker reads v2 only
//   double-run          the scheduled task takes no lock (runs twice in one tick)
//   auth                every /api request needs the smoke credential (REQ-DY-5)
//   no-sigterm          the web process ignores SIGTERM
//   slow-start          the first worker process loads for 12 s before it handles SIGTERM
//   worker-no-handler   the worker never installs a SIGTERM handler (PID 1 ignores the signal)
// With a `cache` (REDIS_URL) and an `object-storage` resource (S3_*), the end-to-end test of
// R1-17 PR D (deploy/console/test/e2e-resources.sh) uses /api/cache, /api/files/KEY and
// /api/files-url/KEY: a minimal Redis protocol client and AWS signature V4 with node:crypto
// (test code, no client library). The worker logs the jobs it takes, returns to the queue and
// completes (JSON lines with the job's id), which e2e-resources.sh reads in the journal.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import pg from 'pg';

const variant = (() => {
  try {
    return readFileSync('/app/variant', 'utf8').trim();
  } catch {
    return 'ok';
  }
})();
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const titleColumn = variant === 'rename-column' ? 'name' : 'title';
const jobFormat = variant.startsWith('jobs-v2') ? 2 : 1;
const reads = variant === 'jobs-v2-strict' ? [2] : variant === 'jobs-v2' ? [1, 2] : [1];

async function migrate() {
  if (variant === 'migrate-once') await pool.query(`CREATE TABLE marker (id int)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS items (id serial PRIMARY KEY, title text NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS jobs (id text PRIMARY KEY, payload jsonb NOT NULL,
    state text NOT NULL DEFAULT 'queued', lease_until timestamptz, created timestamptz DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS effects (probe_id text NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS ticks (tick text PRIMARY KEY)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tick_effects (tick text NOT NULL)`);
  if (variant === 'rename-column') {
    const c = await pool.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'items' AND column_name = 'title'`,
    );
    if (c.rowCount) await pool.query(`ALTER TABLE items RENAME COLUMN title TO name`);
  }
}

/** One command to the cache (RESP): AUTH with the URL's password, then the command; its reply. */
function redis(...args) {
  const u = new URL(process.env.REDIS_URL);
  const enc = (a) =>
    `*${a.length}\r\n${a.map((x) => `$${Buffer.byteLength(String(x))}\r\n${x}\r\n`).join('')}`;
  return new Promise((resolve, reject) => {
    const sock = connect(Number(u.port || 6379), u.hostname);
    let buf = '';
    const replies = [];
    sock.setTimeout(5000, () => sock.destroy(new Error('cache: timeout')));
    sock.on('error', reject);
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      // Simple replies only (+, -, :, $len): what this test sends.
      for (;;) {
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const head = buf.slice(0, nl);
        let value = head;
        let rest = buf.slice(nl + 2);
        if (head[0] === '$') {
          const n = Number(head.slice(1));
          if (n < 0) value = null;
          else if (buf.length < nl + 2 + n + 2) return;
          else [value, rest] = [buf.slice(nl + 2, nl + 2 + n), buf.slice(nl + 2 + n + 2)];
        }
        buf = rest;
        replies.push(value);
        if (replies.length === 2) {
          sock.end();
          const err = replies.find((r) => typeof r === 'string' && r.startsWith('-'));
          if (err) return reject(new Error(`cache: ${err}`));
          return resolve(typeof replies[1] === 'string' ? replies[1].replace(/^[+:]/, '') : null);
        }
      }
    });
    sock.write(enc(['AUTH', decodeURIComponent(u.password)]) + enc(args));
  });
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
const rfc3986 = (s) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
function s3Key(day) {
  let k = hmac(`AWS4${process.env.S3_SECRET_KEY}`, day);
  for (const part of [process.env.S3_REGION, 's3', 'aws4_request']) k = hmac(k, part);
  return k;
}
/** AWS signature V4 of a path-style request (its headers), or a pre-signed URL for `host`. */
function s3Sign(method, path, { body = Buffer.alloc(0), presignHost, expires = 300 } = {}) {
  const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = now.slice(0, 8);
  const scope = `${day}/${process.env.S3_REGION}/s3/aws4_request`;
  const canonicalPath = path.split('/').map(rfc3986).join('/');
  const signature = (req) =>
    hmac(s3Key(day), ['AWS4-HMAC-SHA256', now, scope, sha256(req)].join('\n')).toString('hex');
  if (presignHost) {
    const q = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${process.env.S3_ACCESS_KEY}/${scope}`],
      ['X-Amz-Date', now],
      ['X-Amz-Expires', String(expires)],
      ['X-Amz-SignedHeaders', 'host'],
    ]
      .map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`)
      .sort()
      .join('&');
    const req = [method, canonicalPath, q, `host:${presignHost}\n`, 'host', 'UNSIGNED-PAYLOAD'];
    return `https://${presignHost}${canonicalPath}?${q}&X-Amz-Signature=${signature(req.join('\n'))}`;
  }
  const hash = sha256(body);
  const signed = {
    host: new URL(process.env.S3_ENDPOINT).host,
    'x-amz-content-sha256': hash,
    'x-amz-date': now,
  };
  const names = Object.keys(signed).sort();
  const req = [
    method,
    canonicalPath,
    '',
    names.map((n) => `${n}:${signed[n]}\n`).join(''),
    names.join(';'),
    hash,
  ];
  return {
    'x-amz-content-sha256': hash,
    'x-amz-date': now,
    authorization: `AWS4-HMAC-SHA256 Credential=${process.env.S3_ACCESS_KEY}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature(req.join('\n'))}`,
  };
}
async function s3(method, key, body) {
  const path = `/${process.env.S3_BUCKET}/${key}`;
  return fetch(`${process.env.S3_ENDPOINT}${path}`, {
    method,
    headers: s3Sign(method, path, { body }),
    ...(body ? { body } : {}),
  });
}

function server() {
  const port = Number(process.env.PORT ?? 8080);
  const token = process.env.SMOKE_TOKEN;
  const s = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.url === '/healthz') return send(200, { ok: true });
      if (req.url === '/readyz') {
        await pool.query('SELECT 1');
        return send(200, { ok: true });
      }
      if (req.url === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('# TYPE queue_depth gauge\nqueue_depth{queue="jobs"} 0\n');
      }
      if (variant === 'auth' && req.headers.authorization !== `Bearer ${token}`)
        return send(401, { error: 'unauthenticated' });
      if (req.url === '/api/cache' && req.method === 'POST')
        return send(200, { visits: Number(await redis('INCR', 'dm-e2e-visits')) });
      if (req.url === '/api/cache' && req.method === 'GET')
        return send(200, { visits: Number((await redis('GET', 'dm-e2e-visits')) ?? 0) });
      const file = /^\/api\/files\/([a-z0-9.-]{1,64})$/.exec(req.url ?? '');
      if (file && req.method === 'PUT') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const r = await s3('PUT', file[1], Buffer.concat(chunks));
        return send(r.ok ? 201 : 502, { status: r.status });
      }
      if (file && req.method === 'GET') {
        const r = await s3('GET', file[1]);
        if (!r.ok) return send(r.status === 404 ? 404 : 502, { status: r.status });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(Buffer.from(await r.arrayBuffer()));
      }
      // The smoke check: an object written and read back, the cache answering.
      if (req.url === '/api/resources-check' && req.method === 'POST') {
        const key = `smoke-${Date.now()}`;
        const put = await s3('PUT', key, Buffer.from('dm-smoke'));
        const got = put.ok ? await (await s3('GET', key)).text() : '';
        await redis('SET', 'dm-e2e-smoke', key);
        return send(got === 'dm-smoke' ? 200 : 502, { put: put.status });
      }
      const link = /^\/api\/files-url\/([a-z0-9.-]{1,64})$/.exec(req.url ?? '');
      if (link && req.method === 'GET')
        return send(200, {
          url: s3Sign('GET', `/${process.env.S3_BUCKET}/${link[1]}`, {
            presignHost: process.env.S3_PUBLIC_HOST,
          }),
        });
      if (req.url === '/api/items' && req.method === 'GET') {
        const r = await pool.query(`SELECT id, ${titleColumn} AS title FROM items ORDER BY id`);
        return send(200, r.rows);
      }
      if (req.url === '/api/items' && req.method === 'POST') {
        let body = '';
        for await (const c of req) body += c;
        const { title } = JSON.parse(body || '{}');
        const r = await pool.query(`INSERT INTO items (${titleColumn}) VALUES ($1) RETURNING id`, [
          title,
        ]);
        return send(201, r.rows[0]);
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      console.log(JSON.stringify({ level: 'error', msg: e.message }));
      return send(500, { error: 'internal' });
    }
  });
  s.listen(port, () => console.log(JSON.stringify({ msg: 'listening', port })));
  if (variant !== 'no-sigterm')
    process.on('SIGTERM', () => s.close(() => pool.end().then(() => process.exit(0))));
  else process.on('SIGTERM', () => console.log(JSON.stringify({ msg: 'ignoring SIGTERM' })));
}

async function worker() {
  let stopping = false;
  let current = null;
  // A slow start (e.g. a large application loading): no SIGTERM handler yet. Only the first
  // worker process (the one of SIGTERM-30S); the role tests start later ones.
  if (variant === 'slow-start') {
    await pool.query(`CREATE TABLE IF NOT EXISTS slow_start (at timestamptz)`);
    const r = await pool.query(
      `INSERT INTO slow_start (at) SELECT now() WHERE NOT EXISTS (SELECT 1 FROM slow_start) RETURNING at`,
    );
    if (r.rowCount) await sleep(12_000);
  }
  if (variant !== 'worker-no-handler')
    process.on('SIGTERM', async () => {
      stopping = true;
      // Return the job in progress to the queue, then exit.
      if (current) {
        const r = await pool
          .query(
            `UPDATE jobs SET state = 'queued', lease_until = NULL WHERE id = $1 AND state = 'running'`,
            [current],
          )
          .catch(() => null);
        if (r?.rowCount)
          console.log(JSON.stringify({ msg: 'job returned to the queue', id: current }));
      }
      process.exit(0);
    });
  while (!stopping) {
    const r =
      await pool.query(`UPDATE jobs SET state = 'running', lease_until = now() + interval '3 seconds'
      WHERE id = (SELECT id FROM jobs WHERE state = 'queued' OR (state = 'running' AND lease_until < now())
        ORDER BY created FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id, payload`);
    const job = r.rows[0];
    if (!job) {
      await sleep(200);
      continue;
    }
    current = job.id;
    console.log(JSON.stringify({ msg: 'job taken', id: job.id }));
    const p = job.payload;
    if (!reads.includes(p.v)) {
      await pool.query(`UPDATE jobs SET state = 'failed' WHERE id = $1`, [job.id]);
      console.log(JSON.stringify({ msg: 'unreadable job', id: job.id }));
      continue;
    }
    if (variant === 'lose-job')
      await pool.query(`UPDATE jobs SET state = 'done' WHERE id = $1`, [job.id]);
    const beat = setInterval(
      () =>
        pool
          .query(`UPDATE jobs SET lease_until = now() + interval '3 seconds' WHERE id = $1`, [
            job.id,
          ])
          .catch(() => {}),
      1000,
    );
    await sleep(p.v === 2 ? p.durationMs : p.duration);
    clearInterval(beat);
    const c = await pool.connect();
    let done = false;
    try {
      await c.query('BEGIN');
      const s = await c.query(`SELECT state FROM jobs WHERE id = $1 FOR UPDATE`, [job.id]);
      if (variant === 'lose-job' || s.rows[0]?.state === 'running') {
        await c.query(`INSERT INTO effects (probe_id) VALUES ($1)`, [
          p.v === 2 ? p.probeId : p.probe,
        ]);
        await c.query(`UPDATE jobs SET state = 'done' WHERE id = $1`, [job.id]);
        done = true;
      }
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    if (done) console.log(JSON.stringify({ msg: 'job done', id: job.id }));
    current = null;
  }
}

async function enqueue() {
  const id = process.env.DM_PROBE_ID;
  const duration = Number(process.env.DM_PROBE_DURATION_MS ?? 0);
  const payload =
    jobFormat === 2 ? { v: 2, probeId: id, durationMs: duration } : { v: 1, probe: id, duration };
  await pool.query(`INSERT INTO jobs (id, payload) VALUES ($1, $2)`, [id, payload]);
}

async function check() {
  const id = process.env.DM_PROBE_ID;
  const n = (await pool.query(`SELECT count(*)::int AS n FROM effects WHERE probe_id = $1`, [id]))
    .rows[0].n;
  if (n === 1) return 0;
  if (n > 1) return 5;
  const s = await pool.query(`SELECT state FROM jobs WHERE id = $1`, [id]);
  return s.rows[0]?.state === 'failed' ? 4 : 3;
}

async function tick() {
  // On a server (no probe), the minute of the run.
  const t = process.env.DM_SCHEDULED_TICK ?? new Date().toISOString().slice(0, 16);
  if (variant !== 'double-run') {
    const r = await pool.query(`INSERT INTO ticks (tick) VALUES ($1) ON CONFLICT DO NOTHING`, [t]);
    if (!r.rowCount) return;
  }
  await sleep(300);
  await pool.query(`INSERT INTO tick_effects (tick) VALUES ($1)`, [t]);
}

async function tickCheck() {
  const t = process.env.DM_SCHEDULED_TICK;
  const n = (await pool.query(`SELECT count(*)::int AS n FROM tick_effects WHERE tick = $1`, [t]))
    .rows[0].n;
  return n === 1 ? 0 : n === 0 ? 3 : 5;
}

const commands = { migrate, worker, enqueue, check, tick, 'tick-check': tickCheck };
const cmd = process.argv[2] ?? 'server';
if (cmd === 'server') server();
else
  commands[cmd]().then(
    async (code) => {
      await pool.end();
      process.exit(typeof code === 'number' ? code : 0);
    },
    (e) => {
      console.log(JSON.stringify({ level: 'error', msg: e.message }));
      process.exit(1);
    },
  );
