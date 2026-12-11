// Forks a server, reports its pid and port, then waits to be killed.
import { fork } from 'node:child_process'

const child = fork(new URL('./server.js', import.meta.url).pathname, [], { stdio: 'ignore' })
child.on('message', (m) => console.log(`child=${m.pid} port=${m.port}`))
setInterval(() => {}, 1000)
