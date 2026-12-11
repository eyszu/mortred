import { configError } from './errors.js'

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Request paths arrive percent-encoded, so encode literal non-ASCII / space the same way.
const encodeLiteral = (s) => s.replace(/[^\x21-\x7e]+/g, (c) => encodeURIComponent(c))
const NO_PARAMS = Object.freeze(Object.create(null))

/**
 * Compile an Express-style path into a matcher.
 *   /users/:id    /files/:name.:ext    /posts/:page?    /static/*    /static/*rest    RegExp
 * `end: false` gives prefix matching (app.use).
 */
export function compilePath(path, { end, caseSensitive, strict }) {
  if (path instanceof RegExp) return compileRegExp(path, end)
  if (typeof path !== 'string' || path[0] !== '/' && path[0] !== '*') {
    throw configError(`Invalid route path ${Bun.inspect(path)}`, 'A path is a string starting with "/" or a RegExp.')
  }
  const unsupported = /[(){}+[\]]/.exec(path)
  if (unsupported) {
    throw configError(
      `Unsupported character "${unsupported[0]}" in route path "${path}"`,
      'Supported syntax is :name, :name?, * and *name. Use a RegExp for anything more complex.',
    )
  }

  const isStatic = !path.includes(':') && !path.includes('*')
  if (isStatic) return compileStatic(path, end, caseSensitive, strict)

  const names = []
  let source = ''
  let wildcards = 0
  const token = /(\/?):([A-Za-z_]\w*)(\?)?|\*([A-Za-z_]\w*)?|([^:*/]+|\/|:)/g
  let match
  while ((match = token.exec(path))) {
    const [, slash, name, optional, wildName, literal] = match
    if (name !== undefined) {
      if (names.includes(name)) throw configError(`Duplicate parameter ":${name}" in route path "${path}"`)
      names.push(name)
      source += optional ? `(?:${slash}([^/]+?))?` : `${slash}([^/]+?)`
    } else if (literal !== undefined) {
      if (literal === ':') throw configError(`Missing parameter name after ":" in route path "${path}"`)
      source += escapeRegex(encodeLiteral(literal))
    } else {
      names.push(wildName ?? String(wildcards++))
      source += '(.*)'
    }
  }
  if (!strict && source.endsWith('/')) source = source.slice(0, -1)
  const tail = end ? (strict ? '$' : '/?$') : '(?=/|$)'
  const regex = new RegExp('^' + source + tail, caseSensitive ? '' : 'i')
  const literalPrefix = encodeLiteral(path.slice(0, path.search(/[:*]/))).replace(/\/$/, '')
  const prefix = caseSensitive ? literalPrefix : literalPrefix.toLowerCase()

  return {
    isStatic: false,
    match(pathname) {
      if (prefix && !(caseSensitive ? pathname : pathname.toLowerCase()).startsWith(prefix)) return null
      const found = regex.exec(pathname)
      if (!found) return null
      const params = Object.create(null)
      for (let i = 0; i < names.length; i++) {
        const value = found[i + 1]
        if (value !== undefined) params[names[i]] = value
      }
      return { params, matched: found[0] }
    },
  }
}

function compileStatic(path, end, caseSensitive, strict) {
  let target = encodeLiteral(path)
  if (!end) target = target.replace(/\/+$/, '')
  else if (!strict && target.length > 1 && target.endsWith('/')) target = target.slice(0, -1)
  if (!caseSensitive) target = target.toLowerCase()

  return {
    isStatic: true,
    key: target,
    match(pathname) {
      const subject = caseSensitive ? pathname : pathname.toLowerCase()
      if (end) {
        const exact = subject === target
          || !strict && subject.length === target.length + 1 && subject.endsWith('/') && subject.startsWith(target)
        return exact ? { params: NO_PARAMS, matched: pathname } : null
      }
      if (target === '') return { params: NO_PARAMS, matched: '' }
      if (!subject.startsWith(target)) return null
      if (subject.length !== target.length && subject[target.length] !== '/') return null
      return { params: NO_PARAMS, matched: pathname.slice(0, target.length) }
    },
  }
}

function compileRegExp(source, end) {
  const regex = new RegExp(source.source, source.flags.replace(/[gy]/g, ''))
  return {
    isStatic: false,
    isRegExp: true,
    match(pathname) {
      const found = regex.exec(pathname)
      if (!found || !end && found.index !== 0) return null
      const params = Object.create(null)
      for (let i = 1; i < found.length; i++) params[i - 1] = found[i]
      Object.assign(params, found.groups)
      return { params, matched: end ? pathname : found[0] }
    },
  }
}
