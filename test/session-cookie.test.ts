import { describe, expect, it } from 'vitest'
import { isCrossSiteOrigin } from '../src/http/cors'
import {
  clearSessionCookie,
  createSessionCookie,
  randomSessionToken,
  readSessionToken,
} from '../src/http/session-cookie'
import type { Env } from '../src/env'

describe('session cookie', () => {
  it('uses a 256-bit URL-safe token and hardened cookie flags', () => {
    const token = randomSessionToken()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(createSessionCookie(token, 600)).toContain('Secure; HttpOnly; SameSite=Lax')
    expect(createSessionCookie(token, 600, true, true)).toContain('Secure; HttpOnly; SameSite=None; Partitioned')
    expect(clearSessionCookie(true)).toContain('SameSite=None; Partitioned')
  })

  it('persists only remembered sessions while keeping security flags for both', () => {
    expect(createSessionCookie('a'.repeat(43), 604800, true)).toContain('Max-Age=604800')
    const temporary = createSessionCookie('a'.repeat(43), 604800, false)
    expect(temporary).not.toContain('Max-Age')
    expect(temporary).not.toContain('Expires')
    expect(temporary).toContain('Secure; HttpOnly; SameSite=Lax')
  })

  it('reads only a well-formed session token from cookie or bearer header', () => {
    const token = 'a'.repeat(43)
    const cookieRequest = new Request('https://api.example.test', {
      headers: { cookie: `other=1; __Host-cct_session=${token}` },
    })
    expect(readSessionToken(cookieRequest)).toBe(token)

    const bearerRequest = new Request('https://api.example.test', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(readSessionToken(bearerRequest)).toBe(token)

    const badBearer = new Request('https://api.example.test', {
      headers: { authorization: 'Bearer short' },
    })
    expect(readSessionToken(badBearer)).toBeUndefined()
  })

  it('detects allowed cross-site origins such as GitHub Pages', () => {
    const env = { CCT_ALLOWED_ORIGINS: 'https://www.cctstudio.cn,https://goucyou.github.io' } as Env
    const sameSite = new Request('https://api.cctstudio.cn/api/auth/login', {
      headers: { origin: 'https://www.cctstudio.cn' },
    })
    const crossSite = new Request('https://api.cctstudio.cn/api/auth/login', {
      headers: { origin: 'https://goucyou.github.io' },
    })
    const disallowed = new Request('https://api.cctstudio.cn/api/auth/login', {
      headers: { origin: 'https://evil.example' },
    })
    expect(isCrossSiteOrigin(sameSite, env)).toBe(false)
    expect(isCrossSiteOrigin(crossSite, env)).toBe(true)
    expect(isCrossSiteOrigin(disallowed, env)).toBe(false)
  })
})
