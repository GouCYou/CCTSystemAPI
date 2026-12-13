export const SESSION_COOKIE = '__Host-cct_session'

const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/

export function readSessionToken(request: Request): string | undefined {
  const cookie = request.headers.get('cookie')
  if (cookie !== null) {
    for (const part of cookie.split(';')) {
      const separator = part.indexOf('=')
      if (separator < 0) {
        continue
      }
      const name = part.slice(0, separator).trim()
      const value = part.slice(separator + 1).trim()
      if (name === SESSION_COOKIE && SESSION_TOKEN.test(value)) {
        return value
      }
    }
  }
  const authorization = request.headers.get('authorization')
  if (authorization !== null && authorization.startsWith('Bearer ')) {
    const bearer = authorization.slice(7).trim()
    if (SESSION_TOKEN.test(bearer)) {
      return bearer
    }
  }
  return undefined
}

export function createSessionCookie(
  token: string,
  ttlSeconds: number,
  rememberMe = true,
  crossSite = false,
): string {
  const sameSite = crossSite ? 'SameSite=None; Partitioned' : 'SameSite=Lax'
  return `${SESSION_COOKIE}=${token}${rememberMe ? `; Max-Age=${ttlSeconds}` : ''}; Path=/; Secure; HttpOnly; ${sameSite}`
}

export function clearSessionCookie(crossSite = false): string {
  const sameSite = crossSite ? 'SameSite=None; Partitioned' : 'SameSite=Lax'
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; ${sameSite}`
}

export function randomSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
