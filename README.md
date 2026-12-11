<img width="300" height="300" alt="Chibi Assassin with Glowing Blades" src="https://github.com/user-attachments/assets/edaf7c13-44a5-4e5b-92c3-667ab245a4cd" />

# Mortred


An extremely fast micro web framework for [Bun](https://bun.sh). No dependencies.

```js
import mortred from 'mortred'

const app = mortred()
app.use(mortred.json())
app.get('/users/:id', (req, res) => res.json({ id: req.params.id }))
app.listen(3000)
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
