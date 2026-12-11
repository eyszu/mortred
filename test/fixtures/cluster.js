import mortred from '../../src/index.js'
import { clusterize } from '../../src/cluster.js'

clusterize(() => {
  if (process.env.CRASH) throw new Error('boot failure')
  const app = mortred()
  app.get('/pid', (req, res) => res.send(String(process.pid)))
  app.get('/slow', async (req, res) => { await Bun.sleep(400); res.send('finished') })
  app.listen({ port: Number(process.env.PORT), hostname: '127.0.0.1' }, () => console.log(`ready=${process.pid}`))
}, { workers: 2, maxRestarts: Number(process.env.MAX_RESTARTS ?? 5) })
