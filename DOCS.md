# Mortred technical user guide

Mortred is an Express-style micro framework that runs on `Bun.serve`. It has no dependencies.

## Contents

1. [Install and quick start](#1-install-and-quick-start)
2. [Application](#2-application)
3. [Routing](#3-routing)
4. [Middleware](#4-middleware)
5. [Request](#5-request)
6. [Response](#6-response)
7. [Body parsing](#7-body-parsing)
8. [Multipart uploads](#8-multipart-uploads)
9. [Static files](#9-static-files)
10. [Errors and debugging](#10-errors-and-debugging)
11. [Running behind a proxy](#11-running-behind-a-proxy)
12. [Deploying behind nginx](#12-deploying-behind-nginx)
13. [Processes: spawn, fork, cluster](#13-processes-spawn-fork-cluster)
14. [Testing](#14-testing)
15. [Performance](#15-performance)
16. [Coming from Express](#16-coming-from-express)
17. [Limitations](#17-limitations)

---

## 1. Install and quick start

Requires **Bun 1.4+**. Mortred is not on npm; install it from its folder:

```sh
bun add /path/to/mortred
```

```js
// app.js
import mortred, { HttpError } from 'mortred'

const app = mortred()

app.use(mortred.logger())
app.use(mortred.json())

app.get('/', (req, res) => res.send('<h1>Hello</h1>'))

app.get('/users/:id', async (req, res) => {
  const user = await findUser(req.params.id)
  if (!user) throw new HttpError(404, 'No such user')
  res.json(user)
})

app.listen(3000, () => console.log('listening on :3000'))

async function findUser(id) {
  return id === '1' ? { id, name: 'Ada' } : null
}
```

```sh
NODE_ENV=development bun app.js
```

Set `NODE_ENV=development` while developing: error responses then include the stack, hint and failing route.

## 2. Application

```js
const app = mortred(options)
```

| Option | Default | Meaning |
|---|---|---|
| `env` | `NODE_ENV` or `'production'` | Environment name |
| `debug` | `env === 'development'` | Detailed error **responses** |
| `trustProxy` | `false` | Which proxies may set `X-Forwarded-*` ([section 11](#11-running-behind-a-proxy)) |
| `caseSensitive` | `false` | `/A` and `/a` differ |
| `strict` | `false` | `/a` and `/a/` differ |
| `maxRequestBodySize` | `'128mb'` | Hard ceiling enforced by Bun, before any parser |
| `responseTimeout` | `30000` | ms to wait for a response; `0` disables |
| `shutdownTimeout` | `10000` | ms to wait for in-flight requests on close |
| `logger` | `console` | Object with `error`, `warn`, `info` |
| `onError` | none | `(error, req)`; replaces the built-in error log |

### `app.listen`

```js
app.listen(3000)
app.listen(3000, '127.0.0.1', (server) => {})
app.listen({ port: 3000, hostname: '127.0.0.1' })
app.listen({ unix: '/run/app/app.sock' })
```

It returns the Bun `Server`. Without a port it uses `PORT`, then 3000. Without a hostname it listens on all interfaces.

| Listen option | Default | Meaning |
|---|---|---|
| `port`, `hostname`, `unix` | | Address |
| `reusePort` | `true` in cluster workers, else `false` | Share a port between processes (Linux) |
| `idleTimeout` | `10` | Seconds before Bun closes an idle connection (max 255) |
| `signals` | `true` | Handle `SIGINT` / `SIGTERM` gracefully |
| `ipc` | `true` | Shut down when the parent disconnects or sends `mortred:shutdown` |

`tls`, `http2` and `http3` are rejected with an error. Mortred serves plain HTTP/1.1.

### Closing

```js
app.onShutdown(async () => { await db.close() })
await app.close()                    // waits for in-flight requests
await app.close({ timeout: 2000 })   // then cuts what is left
await app.close({ force: true })     // cuts immediately
```

### Settings

`app.set(name, value)`, `app.get(name)`, `app.enable(name)`, `app.disable(name)`. `'trust proxy'`, `'env'` and `'debug'` change behaviour; other names are free storage. `app.locals` holds app-wide values.

## 3. Routing

```js
app.get(path, ...handlers)     // also post, put, patch, delete, head, options
app.all(path, ...handlers)
app.route('/books').get(list).post(create)
```

### Path syntax

| Pattern | Matches | `req.params` |
|---|---|---|
| `/users/:id` | `/users/7` | `{ id: '7' }` |
| `/files/:name.:ext` | `/files/a.txt` | `{ name: 'a', ext: 'txt' }` |
| `/posts/:page?` | `/posts`, `/posts/2` | `{}` or `{ page: '2' }` |
| `/static/*` | `/static/a/b` | `{ '0': 'a/b' }` |
| `/static/*rest` | `/static/a/b` | `{ rest: 'a/b' }` |
| `/^\/v(\d)$/` | `/v2` | `{ '0': '2' }` |

Parameters are percent-decoded. Express 4 inline patterns such as `/:id(\d+)` are not supported; use a RegExp or check in `param`.

A RegExp passed to `use()` must match from the start of the path. RegExp routes use their own flags, so `caseSensitive` does not apply to them.

### Order and fall-through

Layers run in registration order. `next()` moves on, `next('route')` skips the remaining handlers of this route, `next('router')` leaves the router, `next(error)` jumps to error handlers.

- `HEAD` is answered by `GET` routes.
- A path that exists with other methods returns **405** with an `Allow` header.
- `OPTIONS` on a known path returns **204** with `Allow`.
- Anything else returns **404**.

### Routers

```js
const users = mortred.Router({ mergeParams: true })

users.use(requireLogin)
users.get('/', list)
users.get('/:id', show)

app.use('/orgs/:org/users', users)
```

Inside a mounted router, `req.url` and `req.path` are relative, `req.baseUrl` is the mount prefix and `req.originalUrl` never changes. Without `mergeParams`, a router does not see the parent's parameters.

### `param`

```js
app.param('id', async (req, res, next, id) => {
  req.user = await findUser(id)
  next(req.user ? undefined : new HttpError(404, 'No such user'))
})
```

Runs once per request before route handlers that declare `:id` **on the same router**.

## 4. Middleware

```js
function timing(req, res, next) {
  res.set('x-served-by', String(process.pid))
  return next()
}

app.use(timing)
app.use('/admin', requireAdmin, audit)
```

- `next()` returns what the downstream handler returned, so `await next()` waits for async handlers.
- Errors thrown by sync or async handlers are caught. You do not need a wrapper.
- A handler may also **return** a `Response` (for example from `fetch`).
- `res.onFinish((response) => {})` runs once the response is decided. Use it in place of Node's `res.on('finish')`.
- To change a response after it is built, change its headers inside `onFinish`.

Built-in factories: `mortred.json()`, `urlencoded()`, `text()`, `raw()`, `multipart()`, `static()`, `logger()`.

`mortred.logger({ write, skip })` prints method, URL, status, duration, client IP, request id and pid. The duration is the time to produce the response, not to transfer it.

## 5. Request

| Property | Description |
|---|---|
| `req.method` | `'GET'` etc. |
| `req.url`, `req.path`, `req.baseUrl`, `req.originalUrl` | As in Express |
| `req.params` | Route parameters |
| `req.query` | Parsed query; repeated keys become arrays |
| `req.body` | Set by a body parser, else `undefined` |
| `req.headers` | Plain object, lower-case names |
| `req.get(name)` | One header |
| `req.cookies` | Parsed cookies (built in, not signed) |
| `req.ip`, `req.ips` | Client address, proxy-aware |
| `req.protocol`, `req.secure` | Proxy-aware |
| `req.host`, `req.hostname`, `req.port` | `port` is only set from `X-Forwarded-Port` |
| `req.forwardedPrefix` | From `X-Forwarded-Prefix` |
| `req.id` | UUIDv7, or the trusted proxy's `X-Request-ID` |
| `req.is(...types)` | Content-Type test: `req.is('json', 'multipart')` |
| `req.accepts(...types)` | Best match for `Accept`, or `false` |
| `req.signal` | Aborts when the client disconnects |
| `req.raw`, `req.server` | The Fetch `Request` and Bun `Server` |

Values from `params`, `query`, `body` and `cookies` are untrusted input. A query or form value can be a string **or an array**; check the type.

Percent-encoded letters, digits and `- . _ ~` in the path are decoded before routing, so `/%61dmin` is `/admin`.

## 6. Response

Chainable setters:

```js
res.status(201)
res.set('x-a', '1')            // or res.set({ ... }), alias res.header
res.append('vary', 'origin')
res.type('png')
res.vary('accept')
res.cookie('sid', value, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 3_600_000 })  // maxAge in ms
res.clearCookie('sid')
res.location('/next')
res.attachment('report.pdf')
```

Sending (exactly one per request):

| Method | Sends |
|---|---|
| `res.send(value)` | string as HTML, bytes as octet-stream, `Blob`/`Bun.file`, stream, `Response`, other values as JSON |
| `res.json(value)` | JSON |
| `res.text(value)`, `res.html(value)` | Explicit type |
| `res.sendStatus(code)` | Status with its text |
| `res.redirect([status,] url)` | Redirect, 302 by default |
| `res.sendFile(path, opts)`, `res.download(path, name, opts)` | File |
| `res.stream(source)` | Async generator, iterable or `ReadableStream` |
| `res.sse(source)` | Server-Sent Events |
| `res.end(value)` | Same as `send` |

`res.headersSent`, `res.statusCode`, `res.get(name)` and `res.locals` are also available.

**Redirects:** never pass user input to `res.redirect` without checking it, or you create an open redirect.

### Files

```js
app.get('/reports/:name', (req, res) =>
  res.sendFile(req.params.name, { root: './reports', maxAge: 60_000 }))
```

Always pass `root` when any part of the path comes from the client; paths that escape it get 403. Files are sent with `Bun.file`, with `ETag`, `Last-Modified`, 304 and `Range` support. `sendFile` is asynchronous; `return` or `await` it.

### Streaming and SSE

```js
app.get('/events', (req, res) => res.sse(async function* (signal) {
  while (!signal.aborted) {
    yield { event: 'tick', id: Date.now(), data: { at: new Date() } }
    await Bun.sleep(1000)
  }
}))
```

Streams disable the idle timeout for that request. SSE responses set `X-Accel-Buffering: no` so nginx does not buffer them. A quiet stream is still cut by nginx after `proxy_read_timeout`; yield `{ comment: 'ping' }` periodically. Long streams delay shutdown until `shutdownTimeout`.

### Views

Mortred has no template language of its own. Register a renderer and call `res.render`:

```js
import nunjucks from 'nunjucks'          // your dependency, not Mortred's

const views = new nunjucks.Environment(new nunjucks.FileSystemLoader('views'), { autoescape: true })
app.engine((view, context, req) => views.render(view + '.njk', context))

app.get('/', (req, res) => res.render('home', { title: 'Hi' }))
```

The engine receives `app.locals`, `res.locals` and the render locals merged, and may return a string or a promise. Failures become `ERR_RENDER` with the original error as `cause`. Nunjucks is **not** safe for untrusted templates without extra sandboxing.

### Rate limiting

```js
app.use(mortred.rateLimit({ windowMs: 60_000, max: 300 }))
app.post('/login', mortred.rateLimit({ name: 'login', max: 5 }), handler)
```

| Option | Default | Meaning |
|---|---|---|
| `windowMs`, `max` | 60000, 60 | Fixed window |
| `name` | `'default'` | Namespace; give each limiter its own |
| `key` | client IP (IPv6 by /64) | `(req) => string` |
| `skip` | none | `(req) => boolean` |
| `store` | memory | `{ hit(key, windowMs) }` returning or resolving to `{ count, resetAt }` |

Over the limit gives 429 `ERR_RATE_LIMITED` with `Retry-After`. The memory store counts **per process**; use a shared store under cluster. Behind a proxy, set `trustProxy`, or every client shares one bucket.

## 7. Body parsing

```js
app.use(mortred.json())                        // application/json, *+json     limit 1mb
app.use(mortred.urlencoded())                  // HTML forms                   limit 100kb
app.post('/note', mortred.text(), handler)     // text/plain                   limit 100kb
app.post('/blob', mortred.raw(), handler)      // application/octet-stream     limit 1mb
```

| Option | Applies to | Meaning |
|---|---|---|
| `limit` | all | Bytes, or `'500kb'`, `'2mb'` |
| `type` | all | Content type(s) to accept |
| `strict` | json | Only objects and arrays (default `true`) |
| `reviver` | json | Passed to `JSON.parse` |
| `parameterLimit` | urlencoded | Default 1000 |

A parser skips requests whose type does not match. The first parser that matches consumes the body. Limits are enforced for chunked bodies too. Compressed request bodies get 415.

To read a very large body yourself, skip the parsers and consume `req.raw.body` (a `ReadableStream`).

Parsers check types, not shape. Validate `req.body` before use.

## 8. Multipart uploads

```js
const upload = mortred.multipart({
  limit: '20mb',                  // whole request            default 10mb
  maxFileSize: '5mb',             // each file                default = limit
  maxFiles: 5,                    //                          default 20
  maxFields: 50,                  // text fields              default 200
  maxFieldSize: '100kb',          // each text field          default 100kb
  allowedTypes: ['image/*'],      //                          default: any
})
```

| Middleware | Result |
|---|---|
| `upload` or `upload.any()` | `req.files`: array |
| `upload.single('avatar')` | `req.file` |
| `upload.array('photos', 3)` | `req.files`: array |
| `upload.fields([{ name: 'a', maxCount: 1 }])` | `req.files.a`: array |
| `upload.none()` | Text fields only |

Text fields go to `req.body`. A request that is not multipart passes through untouched, so check that `req.file` exists.

```js
app.post('/avatar', upload.single('avatar'), async (req, res) => {
  if (!req.file) throw new HttpError(422, 'avatar is required')
  const path = await req.file.save('./uploads')
  res.status(201).json({ path })
})
```

### `UploadedFile`

| Member | Description |
|---|---|
| `fieldName` | Form field |
| `originalName` | Exactly what the client sent. **Never use it in a path** |
| `filename` | Sanitised base name |
| `type` | Declared by the client, **not verified** |
| `size` | Bytes |
| `blob`, `bytes()`, `text()`, `arrayBuffer()`, `stream()` | Content |
| `save(dir, { filename, overwrite })` | Writes and returns the path |

`save` uses a random name that keeps the extension, creates the directory and refuses to overwrite unless `overwrite: true`. The extension comes from the client: do not serve an upload folder as static content without checking types, or someone can upload HTML or SVG with scripts.

**Memory:** uploads are parsed in memory by Bun's native decoder. Plan for at least `limit` times the number of concurrent uploads, usually two to three times that. For very large files, upload straight to object storage or stream `req.raw.body` yourself.

## 9. Static files

```js
app.use('/assets', mortred.static('./public', { maxAge: 86_400_000, immutable: true }))
```

| Option | Default | Meaning |
|---|---|---|
| `index` | `'index.html'` | Directory index, or `false` |
| `maxAge` | `0` | ms for `Cache-Control` |
| `immutable` | `false` | Adds `immutable` |
| `dotfiles` | `'ignore'` | `'allow'`, `'deny'` |
| `redirect` | `true` | `/dir` to `/dir/` |
| `setHeaders` | none | `(res, path, stat)` |

Missing files call `next()`. Paths with `..`, empty segments, backslashes or encoded slashes get 400. Symlinks inside the root are followed.

## 10. Errors and debugging

### Throwing

```js
throw new HttpError(422, 'Email is invalid', {
  code: 'ERR_EMAIL',
  details: { field: 'email' },
  hint: 'shown only in debug mode',
})
```

Any error with `status` or `statusCode` between 400 and 599 keeps it; others become 500.

### Handling

Error handlers take **four** parameters. Register them last.

```js
app.use((error, req, res, next) => {
  if (error.code !== 'ERR_EMAIL') return next(error)
  res.status(422).json({ field: error.details.field })
})
```

### Response format

With `debug: true`:

```json
{
  "error": {
    "status": 500,
    "code": "ERR_HTTP_500",
    "message": "db.users is undefined",
    "requestId": "0199...",
    "handler": { "route": "GET /users/:id", "registeredAt": "/srv/app.js:14:5" },
    "stack": ["TypeError: db.users is undefined", "at ..."]
  }
}
```

`hint`, `details` and `cause` appear when present. With `debug: false`, 5xx responses contain only the status text, a generic code and the request id. 4xx errors keep their message and `details`, so do not put secrets there.

### Logs

Every 5xx is logged, in all environments:

```
[mortred] 500 TypeError GET /users/7  (request 0199..., pid 4121)
  handler: GET /users/:id  at /srv/app.js:14:5
  TypeError: db.users is undefined
      at ...
```

Search the log for the `requestId` a client reports. In debug mode 4xx errors get a one-line warning.

Send errors elsewhere with `onError`:

```js
const app = mortred({ onError: (error, req) => tracker.capture(error, { id: req.id }) })
```

### Error codes

| Code | Status | Cause and fix |
|---|---|---|
| `ERR_INVALID_CONFIG` | thrown at startup | Bad path, handler or option; message names the line |
| `ERR_NOT_FOUND` | 404 | No route matched |
| `ERR_METHOD_NOT_ALLOWED` | 405 | Path exists for other methods |
| `ERR_NO_RESPONSE` | 500 | Handler finished without responding or calling `next()` |
| `ERR_RESPONSE_TIMEOUT` | 503 | A promise did not settle within `responseTimeout` |
| `ERR_RESPONSE_SENT` | logged | Sent twice; add `return` |
| `ERR_NEXT_TWICE` | logged | `next()` called twice |
| `ERR_NON_ERROR_THROWN` | 500 | Something that is not an `Error` was thrown |
| `ERR_JSON_SERIALIZE` | 500 | `BigInt` or circular value |
| `ERR_INVALID_HEADER`, `ERR_INVALID_STATUS` | 500 | Bad value passed to `res` |
| `ERR_BAD_PARAM`, `ERR_BAD_PATH` | 400 | Broken or unsafe URL |
| `ERR_INVALID_JSON` | 400 | Body is not valid JSON |
| `ERR_BODY_TOO_LARGE` | 413 | Over the parser `limit` |
| `ERR_TOO_MANY_PARAMETERS` | 413 | Over `parameterLimit` |
| `ERR_UNSUPPORTED_ENCODING` | 415 | Compressed body |
| `ERR_BODY_ABORTED` | 400 | Client disconnected mid-body |
| `ERR_BODY_USED` | 500 | Body read twice |
| `ERR_MULTIPART_PARSE` | 400 | Malformed body or wrong boundary |
| `ERR_MULTIPART_LIMIT` | 400, 413, 415 | A multipart rule was broken; see `details` |
| `ERR_UPLOAD_SAVE` | 500 | Could not write the file |
| `ERR_FILE_NOT_FOUND`, `ERR_PATH_TRAVERSAL` | 404, 403 | `sendFile` |
| `ERR_ALREADY_LISTENING`, `EADDRINUSE`, `EACCES` | thrown | `listen` |

### What cannot be caught

An exception thrown inside a plain callback (`setTimeout`, an event emitter) is outside the request's call chain and crashes the process, as in any JavaScript server. Use `await`, or pass the error to `next`. Mortred installs no global `uncaughtException` handler.

## 11. Running behind a proxy

By default `X-Forwarded-*` headers are ignored, because any client can send them.

| `trustProxy` | Trusts |
|---|---|
| `false` | nothing |
| `'loopback'` | a proxy on the same host |
| `'uniquelocal'`, `'linklocal'` | private or link-local ranges |
| `'unix'` | connections on a unix socket |
| `'10.0.0.0/8, loopback'` or an array | listed addresses and CIDRs |
| `1`, `2`, ... | that many hops, whatever their address |
| `true` | everything (only if clients cannot reach the app) |
| `(address, hop) => boolean` | your rule |

When the direct peer is trusted:

| Header | Effect |
|---|---|
| `X-Forwarded-For` | `req.ip` is the first untrusted address reading right to left |
| `X-Forwarded-Proto` | `req.protocol`, `req.secure` (`http` or `https` only) |
| `X-Forwarded-Host` | `req.host`, `req.hostname` |
| `X-Forwarded-Port` | `req.port` |
| `X-Forwarded-Prefix` | `req.forwardedPrefix` |
| `X-Request-ID` | `req.id` |

For headers other than `For`, the **right-most** value is used: the one the nearest proxy wrote. Your proxy must set or clear each of these headers, otherwise a client's own value passes through.

A numeric hop count trusts any peer, so use it only when the app is unreachable except through the proxy. Address-based trust such as `'loopback'` also trusts clients that are themselves inside those ranges.

## 12. Deploying behind nginx

```
client ── HTTPS ──> nginx :443 ── HTTP/1.1 ──> Mortred 127.0.0.1:3000
```

Mortred does not implement HTTP/2 or TLS. nginx terminates TLS. You may enable HTTP/2 between browser and nginx; the connection to Mortred stays HTTP/1.1.

### Application

```js
const app = mortred({ trustProxy: 'loopback' })

app.use((req, res, next) => {
  if (req.secure) res.set('strict-transport-security', 'max-age=31536000')
  next()
})

app.listen(3000, '127.0.0.1')      // loopback only: not reachable from outside
```

### nginx

Use [`deploy/nginx.conf`](deploy/nginx.conf). Change `server_name` and the certificate paths, then:

```sh
sudo certbot certonly --nginx -d example.com     # or install your own certificate
sudo cp deploy/nginx.conf /etc/nginx/conf.d/app.conf
sudo nginx -t && sudo systemctl reload nginx
```

On a new host the certificate must exist before nginx will load that file.

The settings that matter:

| Directive | Why |
|---|---|
| `proxy_http_version 1.1` + `Connection ""` | Reuse upstream connections |
| `keepalive_timeout 5s` in `upstream` | Shorter than Mortred's `idleTimeout`, avoiding sporadic 502s |
| `X-Forwarded-For $remote_addr` | Discards client-supplied values. Behind a CDN use `$proxy_add_x_forwarded_for` and trust the CDN ranges too |
| `X-Forwarded-Prefix ""` | Clears it. Set it only if you mount the app under a path |
| `client_max_body_size` | nginx defaults to 1 MB and answers 413 itself |

### Under a path prefix

```nginx
location /shop/ {
    proxy_pass http://mortred_app/;                 # trailing slash strips /shop
    proxy_set_header X-Forwarded-Prefix /shop;
    # ...plus the other proxy_set_header lines
}
```

`res.redirect` does not add the prefix: use `res.redirect(req.forwardedPrefix + '/cart')`.

### Unix socket

```js
const app = mortred({ trustProxy: 'unix' })
app.listen({ unix: '/run/app/app.sock' })
```

```nginx
upstream mortred_app { server unix:/run/app/app.sock; keepalive 64; keepalive_timeout 5s; }
```

nginx needs write permission on the socket (shared group and `UMask=0007`). A socket left by a killed process causes `EADDRINUSE`; delete it before start. Cluster workers cannot share a unix socket.

### systemd

```ini
[Unit]
Description=Mortred app
After=network.target

[Service]
User=app
WorkingDirectory=/srv/app
Environment=NODE_ENV=production
ExecStart=/usr/local/bin/bun cluster.js
Restart=always
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

### Troubleshooting

| Symptom | Check |
|---|---|
| 502 Bad Gateway | App running? Same port? `error.log` for "prematurely closed" |
| 504 | Slower than `proxy_read_timeout` |
| 413 with an HTML body | `client_max_body_size` |
| `req.protocol` is `http` | `trustProxy` and `X-Forwarded-Proto` |
| Every `req.ip` is `127.0.0.1` | `trustProxy` is off |

## 13. Processes: spawn, fork, cluster

What Mortred guarantees:

- Importing it does nothing: no listeners, timers or sockets.
- Process listeners are added by the first `listen()` and removed by the last `close()`.
- No shared files or counters between processes. Request ids and upload names are random.
- `SIGTERM` / `SIGINT`: stop accepting, finish in-flight requests, run `onShutdown`, exit 0. A second signal more than 500 ms later exits at once.
- If you add your own handler for that signal, Mortred still drains but leaves exiting to you.
- A child with an IPC channel exits when the parent dies, so it is not orphaned.
- A broken stdout or stderr pipe does not stop the server.

Create database connections and timers **inside** each process. Memory is not shared: sessions, caches and rate limits held in memory are per process.

### cluster

```js
import mortred from 'mortred'
import { clusterize } from 'mortred/cluster'

clusterize(() => {
  const app = mortred({ trustProxy: 'loopback' })
  app.get('/', (req, res) => res.json({ pid: process.pid }))
  app.listen(3000, '127.0.0.1')
}, { workers: 4 })
```

| Option | Default |
|---|---|
| `workers` | CPU count |
| `maxRestarts` / `restartWindow` | 10 per 60 s, then exit 1 |
| `shutdownTimeout` | 15000 ms, then `SIGKILL` |
| `logger` | `console` |

Crashed workers are restarted with backoff. Keep the primary's `shutdownTimeout` larger than the app's. In a container, set `workers` explicitly: the detected CPU count may be the host's.

You can use `node:cluster` directly; `listen()` enables `reusePort` in workers on its own.

> **Linux only.** Sharing a port relies on `SO_REUSEPORT`. Bun documents that macOS and Windows ignore it. Run one process there. Mortred's process tests were run on Linux.

When a worker stops, connections still waiting in its accept queue can be reset. nginx retries idempotent requests; others may see a 502.

### spawn

```js
const children = Array.from({ length: 4 }, () =>
  Bun.spawn(['bun', 'server.js'], {
    stdout: 'inherit',
    stderr: 'inherit',
    ipc(message) { if (message.type === 'mortred:ready') console.log('ready', message.pid) },
  }))
// server.js must use: app.listen({ port: 3000, reusePort: true })

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => children.forEach((child) => child.kill('SIGTERM')))
}
```

Without `ipc`, a child keeps running if its parent is killed with `SIGKILL`; this is normal Unix behaviour. Pass `ipc`, or let a supervisor manage the group.

### fork

```js
import { fork } from 'node:child_process'

const child = fork('./server.js')
child.on('message', ({ type, port }) => {
  if (type !== 'mortred:ready') return
  console.log('serving on', port)
  // later:
  child.send({ type: 'mortred:shutdown' })
})
```

If a parent calls `child.disconnect()` on purpose and the child should keep serving, listen with `{ ipc: false }`.

Port `0` in several processes gives each a **different** port.

## 14. Testing

`app.fetch` runs the whole stack without opening a port:

```js
import { expect, test } from 'bun:test'
import mortred from 'mortred'

test('creates a user', async () => {
  const app = mortred()
  app.post('/users', mortred.json(), (req, res) => res.status(201).json(req.body))

  const response = await app.fetch('/users', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"name":"Ada"}',
  })
  expect(response.status).toBe(201)
})
```

Without a server, `req.ip` is `undefined`.

## 15. Performance

How it stays fast:

- A fully synchronous chain returns a `Response` with no promise.
- Static paths are looked up once and cached; the cache is bounded by your route count.
- `query`, `headers`, `cookies`, `ip` and `id` are computed only when read.
- JSON, multipart, cookies and files use Bun's native code.

Indicative numbers from a 2-core shared Linux VM, Bun 1.4.5, one middleware plus one route, `wrk -t1 -c64 -d8s`, load generator on the same machine:

| Server | `GET /` req/s | `GET /users/42` req/s |
|---|---|---|
| Raw `Bun.serve` | ~138,000 | ~122,000 |
| Mortred | ~127,000 | ~113,000 |
| Express 5 on Node 22 | ~18,000 | ~17,000 |

These measure framework overhead on trivial handlers. Real applications spend most time in their own I/O. Measure on your hardware (`bench/server.js`).

Tips: set `NODE_ENV=production` (debug mode captures a stack on every send), mount body parsers only on routes that need them, and let nginx serve large static trees.

## 16. Coming from Express

Handlers look the same, but Mortred is built on Fetch `Request`/`Response`, not Node streams.

| Express | Mortred |
|---|---|
| npm middleware (`helmet`, `multer`, `morgan`...) | Those that rely on `res.setHeader`, `res.on` or Node streams do not work |
| `express.Router()` is a function | `mortred.Router()` is an object; mount with `app.use` |
| `cookie-parser` | Built in (`req.cookies`) |
| `multer` | `mortred.multipart()` |
| `res.write` / `res.end` streaming | `res.stream` / `res.sse` |
| `res.render` with `views` directory | `app.engine(fn)` + `res.render`; no `res.format` |
| `NODE_ENV` unset means development | Unset means production |
| Wrong method gives 404 | 405 |
| `/:id(\d+)`, `{...}` optional groups | Use a RegExp or `?` |
| `on-finished` | `res.onFinish` |
| Arrays of paths (`['/a', '/b']`) | Register each path, or use a RegExp |

## 17. Limitations

- HTTP/1.1 only. No TLS, HTTP/2 or HTTP/3.
- No WebSocket API.
- No built-in CORS, CSRF protection, sessions, signed cookies, compression or security headers. Add them as middleware, or at nginx.
- Multipart is buffered in memory.
- No TypeScript declarations yet.
- Multi-process port sharing is Linux only.
