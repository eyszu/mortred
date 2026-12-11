import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { configError, MortredError } from './errors.js'

/**
 * Serve files from `root` using Bun.file. Missing files fall through to next().
 */
export function serveStatic(root, options = {}) {
  if (typeof root !== 'string' || !root) throw configError('mortred.static(root) needs a directory path')
  const base = resolve(root)
  const { index = 'index.html', maxAge = 0, immutable = false, dotfiles = 'ignore', redirect = true, setHeaders } = options

  return async function staticFiles(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()

    let path
    try {
      path = decodeURIComponent(req.path)
    } catch {
      return next(new MortredError('Malformed percent-encoding in path', { status: 400, code: 'ERR_BAD_PATH' }))
    }
    // Reject anything that could resolve differently from what routing/guards saw.
    const segments = path.split('/').slice(1)
    const encodedSlash = /%2f|%5c/i.test(req.path)
    if (encodedSlash || path.includes('\0') || path.includes('\\')
      || segments.some((s, i) => s === '.' || s === '..' || s === '' && i < segments.length - 1)) {
      return next(new MortredError('Invalid file path', { status: 400, code: 'ERR_BAD_PATH', details: { path: req.path } }))
    }
    if (dotfiles !== 'allow' && segments.some((s) => s.startsWith('.'))) {
      return dotfiles === 'deny'
        ? next(new MortredError('Forbidden', { status: 403, code: 'ERR_DOTFILE' }))
        : next()
    }

    let full = resolve(base, '.' + path)
    if (full !== base && !full.startsWith(base.endsWith(sep) ? base : base + sep)) return next()

    let info = await statOrNull(full)
    if (info?.isDirectory()) {
      if (!index) return next()
      const mark = req.originalUrl.indexOf('?')
      const original = mark === -1 ? req.originalUrl : req.originalUrl.slice(0, mark)
      if (!original.endsWith('/')) {
        if (!redirect) return next()
        // Collapse leading slashes so this can never become a protocol-relative redirect.
        const target = req.forwardedPrefix + original.replace(/^\/+/, '/') + '/'
        return res.redirect(301, target + (mark === -1 ? '' : req.originalUrl.slice(mark)))
      }
      full = resolve(full, index)
      info = await statOrNull(full)
    } else if (path.endsWith('/')) {
      return next()
    }
    if (!info?.isFile()) return next()

    setHeaders?.(res, full, info)
    res.sendStat(full, info, { maxAge, immutable })
  }
}
serveStatic.isMortredFactory = true
serveStatic.factoryName = 'static'

async function statOrNull(path) {
  try {
    return await stat(path)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ENAMETOOLONG') return null
    throw error
  }
}
