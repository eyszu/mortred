// NODE_ENV=development bun examples/basic.js
import mortred, { HttpError } from '../src/index.js'

const app = mortred()
const users = new Map([['1', { id: '1', name: 'Ada' }]])

app.use(mortred.logger())
app.use(mortred.json())

const api = mortred.Router()
api.param('id', (req, res, next, id) => {
  req.user = users.get(id)
  next(req.user ? undefined : new HttpError(404, `No user ${id}`))
})
api.get('/users/:id', (req, res) => res.json(req.user))
api.post('/users', (req, res) => {
  if (!req.body?.name) throw new HttpError(422, 'name is required', { details: { field: 'name' } })
  const user = { id: String(users.size + 1), name: req.body.name }
  users.set(user.id, user)
  res.status(201).json(user)
})

app.use('/api', api)
app.get('/', (req, res) => res.send('<h1>Mortred</h1>'))
app.get('/clock', (req, res) => res.sse(async function* () {
  for (let i = 0; i < 5; i++) {
    yield { event: 'tick', data: { now: Date.now() } }
    await Bun.sleep(1000)
  }
}))

app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', (server) => console.log(`listening on ${server.url}`))
