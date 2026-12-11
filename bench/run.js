// In-process dispatch cost (no sockets): bun bench/run.js
import mortred from '../src/index.js'

const app = mortred()
app.use((req, res, next) => next())
for (let i = 0; i < 100; i++) app.get(`/route${i}`, (req, res) => res.send('x'))
app.get('/', (req, res) => res.send('hello'))
app.get('/users/:id', (req, res) => res.json({ id: req.params.id }))

const cases = {
  'baseline: new Response': () => new Response('hello', { headers: { 'content-type': 'text/html' } }),
  'static route': (request) => app.fetch(request),
  'param route (after 100 others)': (request) => app.fetch(request),
}
const requests = {
  'static route': new Request('http://localhost/'),
  'param route (after 100 others)': new Request('http://localhost/users/42'),
}

for (const [name, run] of Object.entries(cases)) {
  const request = requests[name]
  for (let i = 0; i < 100_000; i++) run(request)
  const count = 1_000_000
  const start = Bun.nanoseconds()
  for (let i = 0; i < count; i++) run(request)
  console.log(`${name.padEnd(34)} ${((Bun.nanoseconds() - start) / count).toFixed(0)} ns/request`)
}
