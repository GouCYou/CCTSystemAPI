import type { Env } from '../env'
import { apiError, jsonResponse } from '../http/json'
import { readSession } from '../security/session'
import { consumeMutationLimit } from '../security/mutation-rate-limit'

type Row = Record<string, unknown>
type Schema = Record<string, number | 'int' | 'bool'>
function row(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function select(data: unknown, schema: Schema): Row {
  if (!row(data)) throw Error('object required')
  const out: Row = {}
  for (const [key, kind] of Object.entries(schema)) {
    const v = data[key]
    const ok = kind === 'int' ? Number.isSafeInteger(v) && Number(v) >= 0
      : kind === 'bool' ? typeof v === 'boolean' : typeof v === 'string' && v.length <= kind
    if (!ok) throw Error('invalid field')
    out[key] = v
  }
  return out
}
function list(input: unknown, schema: Schema, max: number) {
  if (!Array.isArray(input) || input.length > max) throw Error('invalid list')
  return input.map(item => select(item, schema))
}
const sku = /^[a-zA-Z0-9_-]{1,60}\.[a-zA-Z0-9_-]{1,60}$/
const revision = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
function withGuildXp(value: unknown) {
  if (!row(value)) throw Error('invalid guild')
  return { xp: 0, ...value }
}
export function validateCommunity(input: unknown) {
  if (!row(input)) throw Error('invalid profile')
  const main = select(input, {level:'int',xp:'int',goal:'int',temporary:'int',friends:'int',requests:'int',mail:'int',party:'int'})
  const guild = input.guild === null ? null : select(withGuildXp(input.guild), {
    name:64,role:20,xp:'int',level:'int',tag:24,wearing:'bool',notice:320,coins:'int',capacity:'int',members:'int',
  })
  if (guild && row(input.guild)) guild.tasks = list(input.guild.tasks, {name:60,goal:'int',coins:'int',progress:'int'}, 30)
  const catalog=Array.isArray(input.products) ? input.products.map(value=>row(value)?{requiredRank:'default',eligible:true,...value}:value) : input.products
  const products = list(catalog, {requiredRank:24,eligible:'bool',sku:128,section:120,name:120,price:'int',temporary:'bool',revision:36,icon:96,type:32,value:510}, 500)
  if (products.some(p => !sku.test(String(p.sku)) || !revision.test(String(p.revision)) || !p.price)) throw Error('invalid product')
  const tickets = list(input.tickets,{amount:'int',expiresAt:32},30)
  if (tickets.some(t => !Number.isFinite(Date.parse(String(t.expiresAt))))) throw Error('invalid expiry')
  return {...main, guild, tickets, products,
    guilds:list(Array.isArray(input.guilds) ? input.guilds.map(withGuildXp) : input.guilds,{name:64,xp:'int',level:'int',members:'int',mode:16},50),
    plots:list(input.plots,{id:256,likes:'int'},30),
    orders:list(input.orders,{sku:128,price:'int',permanent:'int',state:20},10)}
}

export async function community(request: Request, env: Env, purchase = false) {
  if (request.method !== (purchase ? 'POST' : 'GET')) return apiError(405,'METHOD_NOT_ALLOWED','Method not allowed')
  if (purchase && request.headers.get('x-cct-csrf') !== '1') return apiError(403,'CSRF_REQUIRED','CSRF header is required')
  const session = await readSession(request, env)
  if (!session) return apiError(401,'SESSION_INVALID','Sign in required')
  const payload: Row = {playerUuid:session.playerUuid}
  const key = request.headers.get('x-idempotency-key')
  if (purchase) {
    const limited = await consumeMutationLimit(request,env,session.playerUuid,'store-purchase',10)
    if (limited) return limited
    const text = await request.text()
    const body: unknown = text.length <= 1024 ? await Promise.resolve().then(()=>JSON.parse(text)).catch(()=>null) : null
    if (!key || !/^[A-Za-z0-9._:-]{8,80}$/.test(key) || !row(body)
      || typeof body.sku !== 'string' || !sku.test(body.sku)
      || typeof body.revision !== 'string' || !revision.test(body.revision)
      || !Number.isSafeInteger(body.price) || Number(body.price)<1)
      return apiError(400,'STORE_INPUT_INVALID','Invalid purchase')
    Object.assign(payload,{sku:body.sku, revision:body.revision, price:body.price})
  }
  const rpc = await env.BRIDGE_COORDINATOR.getByName(env.CCT_NETWORK_ID).fetch(new Request('https://bridge.internal/rpc',{
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({capability:purchase?'points.mutate':'points.read',
      operation:purchase?'store.purchase':'community.overview',serverId:env.POINTS_SERVER_ID,
      ...(purchase ? {idempotencyKey:key} : {}), payload, timeoutMs:purchase?15000:5000}),
  }))
  if (!rpc.ok) return apiError(503,'COMMUNITY_UNAVAILABLE','Lobby unavailable',true)
  try {
    const envelope:unknown = await rpc.json()
    if (!row(envelope) || !row(envelope.data)) throw Error()
    if (!purchase) return jsonResponse({ok:true,data:validateCommunity(envelope.data)})
    const state = envelope.data.state
    if (typeof state !== 'string' || !['CHANGED','COMPLETED','PENDING','REVIEW','REFUSED','REJECTED','UNKNOWN'].includes(state)) throw Error()
    return jsonResponse({ok:true,data:{state}})
  } catch {
    return apiError(502,'COMMUNITY_INVALID','Invalid lobby response',true)
  }
}
