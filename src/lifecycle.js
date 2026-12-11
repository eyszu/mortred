// Process signal and IPC handling. Importing this file has no side effects:
// listeners are attached by the first listen() and removed by the last close().

const apps = new Set()
const SIGNALS = ['SIGINT', 'SIGTERM']
let attached = false
let stoppingSince = 0
let handlers = null

export function register(app) {
  apps.add(app)
  if (!attached) attach()
}

export function unregister(app) {
  apps.delete(app)
  if (apps.size === 0 && attached && stoppingSince === 0) detach()
}

function attach() {
  handlers = {
    signal: (name) => {
      if (![...apps].some((a) => a._listenOptions.signals)) {
        // Nobody asked us to handle signals: keep the default "terminate" behaviour.
        if (process.listenerCount(name) === 1) { detach(); process.kill(process.pid, name) }
        return
      }
      if (stoppingSince) {
        // A repeat signal after a pause means "stop waiting".
        if (Date.now() - stoppingSince > 500) process.exit(name === 'SIGINT' ? 130 : 143)
        return
      }
      shutdown(name, process.listenerCount(name) === 1)
    },
    disconnect: () => {
      if ([...apps].some((a) => a._listenOptions.ipc) && !stoppingSince) shutdown('parent disconnected', true)
    },
    message: (message) => {
      if (message?.type === 'mortred:shutdown' && !stoppingSince
        && [...apps].some((a) => a._listenOptions.ipc)) shutdown('shutdown message', true)
    },
  }
  for (const name of SIGNALS) process.on(name, handlers.signal)
  if (typeof process.send === 'function') {
    process.on('disconnect', handlers.disconnect)
    process.on('message', handlers.message)
  }
  attached = true
}

function detach() {
  for (const name of SIGNALS) process.off(name, handlers.signal)
  process.off('disconnect', handlers.disconnect)
  process.off('message', handlers.message)
  attached = false
}

async function shutdown(reason, exit) {
  stoppingSince = Date.now()
  let code = 0
  const results = await Promise.allSettled([...apps].map((app) => app.close()))
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error(`[mortred] shutdown (${reason}) failed:`, result.reason)
      code = 1
    }
  }
  stoppingSince = 0
  if (attached && apps.size === 0) detach()
  // If the application installed its own handler, leave exiting to it.
  if (exit) process.exit(code)
}

export function notifyParent(message) {
  if (typeof process.send !== 'function' || !process.connected) return
  try {
    process.send(message, undefined, undefined, () => {})
  } catch {
    // the parent went away between the check and the send
  }
}
