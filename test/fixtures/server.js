import mortred from '../../src/index.js'

const app = mortred({ shutdownTimeout: 3000 })
app.get('/pid', (req, res) => res.send(String(process.pid)))
app.get('/slow', async (req, res) => { await Bun.sleep(400); res.send('finished') })
app.onShutdown(() => console.log('shutdown-hook'))
app.listen({ port: Number(process.env.PORT ?? 0), hostname: '127.0.0.1' }, (server) => console.log(`port=${server.port}`))
