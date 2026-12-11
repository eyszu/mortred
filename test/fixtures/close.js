import mortred from '../../src/index.js'

const app = mortred()
app.listen({ port: 0 })
await app.close()
const left = ['SIGINT', 'SIGTERM', 'message', 'disconnect'].map((n) => process.listenerCount(n))
console.log(`listeners=${left.join(',')}`)
