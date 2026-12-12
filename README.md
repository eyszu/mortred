<img width="357" height="347" alt="mortred" src="https://github.com/user-attachments/assets/b10e9889-10a2-4fe9-a1be-eb99078cc522" />


# Mortred


An extremely fast micro web framework for [Bun](https://bun.sh). No dependencies.

### Installation
```bash
bun install --save mortred
```

### Use
```js
import mortred from 'mortred'

const app = mortred()
app.use(mortred.json())
app.get('/users/:id', (req, res) => res.json({ id: req.params.id }))
app.listen(3000, (server) => {
  console.log(`Mortred is running and listening on port ${server.port} (pid ${process.pid})`)
})
```

- Express-like routing, middleware, routers and error handlers
- Runs on `Bun.serve`, `Bun.file`, Bun's native multipart, cookie and JSON code
- Multipart uploads with limits and safe saving
- Errors that name the route and the line that registered it
- Safe under spawn, fork and cluster, with graceful shutdown
- HTTP/1.1 only; TLS (and HTTP/2) belong in nginx

Requires Bun 1.4 or newer. Not published to npm: install from this folder with `bun add /path/to/mortred`.

```sh
bun test            # test suite
bun run bench       # dispatch micro-benchmark
NODE_ENV=development bun examples/basic.js
```

Full guide: [DOCS.md](./DOCS.md)

---

### Real world application
- [Tindahan](https://github.com/eyszu/tindahan)
- [Kaibigan](https://github.com/eyszu/kaibigan)
- [Mortred-starter](https://github.com/eyszu/mortred-starter)
