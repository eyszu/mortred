// bun examples/upload.js   then open http://127.0.0.1:3000
import mortred from '../src/index.js'

const app = mortred()
const upload = mortred.multipart({ limit: '20mb', maxFileSize: '10mb', allowedTypes: ['image/*'] })

app.get('/', (req, res) => res.send(`
  <form method="post" action="/photos" enctype="multipart/form-data">
    <input name="title" placeholder="title">
    <input type="file" name="photos" accept="image/*" multiple>
    <button>Upload</button>
  </form>`))

app.post('/photos', upload.array('photos', 5), async (req, res) => {
  const saved = []
  for (const file of req.files ?? []) {
    saved.push({ original: file.originalName, size: file.size, path: await file.save('./uploads') })
  }
  res.status(201).json({ title: req.body?.title, saved })
})

app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', (server) => console.log(`listening on ${server.url}`))
