// bun bench/server.js <bun|mortred> [port]
import mortred from '../src/index.js'

const [kind = 'mortred', port = '3000'] = process.argv.slice(2)

if (kind === 'bun') {
  Bun.serve({
    port: Number(port),
    development: false,
    fetch(req) {
      const path = req.url.slice(req.url.indexOf('/', 8))
      if (path === '/') return new Response('hello')
      if (path.startsWith('/users/')) return Response.json({ id: path.slice(7) })
      return new Response(null, { status: 404 })
    },
  })
} else {
  const app = mortred()
  app.use((req, res, next) => next())
  app.get('/', (req, res) => res.send('hello'))
  app.get('/users/:id', (req, res) => res.json({ id: req.params.id }))
  app.listen(Number(port))
}
