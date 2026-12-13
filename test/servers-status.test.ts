import { describe, expect, it } from 'vitest'
import type { Env } from '../src/env'
import { serverStatus } from '../src/routes/servers'

function makeEnv(payload: Record<string, unknown>): Env {
  return {
    CCT_NETWORK_ID: 'cctstudio',
    BRIDGE_COORDINATOR: {
      getByName: () => ({
        fetch: async () => new Response(JSON.stringify({ ok: true, data: payload }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      }),
    },
  } as unknown as Env
}

describe('serverStatus', () => {
  it('prefers server-measured entryLatencyMs over bridge round-trip fallback', async () => {
    const response = await serverStatus(
      new Request('https://api.cctstudio.cn/api/servers/status'),
      makeEnv({
        onlinePlayers: 12,
        entryLatencyMs: 29,
        servers: [{ id: 'lobby', onlinePlayers: 5, registered: true }],
      }),
    )

    expect(response.status).toBe(200)
    const body = await response.json() as { ok: boolean; data: { onlinePlayers: number; latencyMs: number; servers: unknown[] } }
    expect(body.ok).toBe(true)
    expect(body.data.onlinePlayers).toBe(12)
    expect(body.data.latencyMs).toBe(29)
    expect(body.data.servers).toEqual([{ id: 'lobby', onlinePlayers: 5, registered: true }])
  })

  it('falls back gracefully when Velocity has not reported entryLatencyMs', async () => {
    const response = await serverStatus(
      new Request('https://api.cctstudio.cn/api/servers/status'),
      makeEnv({
        onlinePlayers: 3,
        servers: [],
      }),
    )

    expect(response.status).toBe(200)
    const body = await response.json() as { ok: boolean; data: { latencyMs: number } }
    expect(Number.isSafeInteger(body.data.latencyMs)).toBe(true)
    expect(body.data.latencyMs).toBeGreaterThanOrEqual(0)
  })
})
