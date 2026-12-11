// NODE_ENV=production bun examples/cluster.js
import mortred from '../src/index.js'
import { clusterize } from '../src/cluster.js'

clusterize(() => {
  // Everything stateful (database pools, caches, timers) is created inside the worker.
  const app = mortred({ trustProxy: 'loopback' })
  app.get('/', (req, res) => res.json({ pid: process.pid, ip: req.ip, protocol: req.protocol }))
  app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', () => console.log(`worker ${process.pid} ready`))
}, { workers: Number(process.env.WORKERS ?? navigator.hardwareConcurrency) })
