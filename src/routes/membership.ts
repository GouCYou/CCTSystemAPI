import type { Env } from '../env'
import { apiError, jsonResponse } from '../http/json'
import { readSession } from '../security/session'
import { consumeMutationLimit } from '../security/mutation-rate-limit'

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,80}$/
const TIER_KEY = /^[a-z0-9][a-z0-9_-]{1,63}$/
const UPGRADE_MODES = new Set(['NONE', 'PAUSE', 'CREDIT'])
const PUBLIC_PRICING_PLAYER_UUID = '00000000-0000-0000-0000-000000000000'

export async function membershipSummary(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
  }
  const session = await readSession(request, env)
  if (session === undefined) {
    return apiError(401, 'SESSION_INVALID', 'Session is invalid')
  }
  const response = await minecraftRpc(env, {
    capability: 'membership.read',
    operation: 'membership.summary',
    serverId: env.MEMBERSHIP_SERVER_ID,
    payload: { playerUuid: session.playerUuid },
    timeoutMs: 5_000,
  })
  return filterObject(response, validateSummary)
}

export async function membershipCatalog(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
  }
  const menuResponse = await minecraftRpc(env, {
    capability: 'membership.read',
    operation: 'membership.menu',
    serverId: env.MEMBERSHIP_SERVER_ID,
    payload: { playerUuid: (await readSession(request, env))?.playerUuid ?? PUBLIC_PRICING_PLAYER_UUID },
    timeoutMs: 5_000,
  })
  const menuEnvelope = await readEnvelope(menuResponse)
  if (menuResponse.ok && isRecord(menuEnvelope.data)) {
    const menuCatalog = validateMenuCatalog(menuEnvelope.data)
    if (menuCatalog !== undefined) {
      return jsonResponse({ ok: true, data: menuCatalog })
    }
  }

  // Older Minecraft nodes may not expose the menu snapshot yet. Keep the public
  // catalog available, but without promotion data, until that node is upgraded.
  const catalogResponse = await minecraftRpc(env, {
    capability: 'membership.read',
    operation: 'membership.catalog',
    serverId: env.MEMBERSHIP_SERVER_ID,
    payload: {},
    timeoutMs: 5_000,
  })
  const envelope = await readEnvelope(catalogResponse)
  if (!catalogResponse.ok) {
    return jsonResponse(envelope, { status: catalogResponse.status })
  }
  const data = envelope.data
  if (!Array.isArray(data)) {
    return invalidMinecraftResponse()
  }
  const catalog = data.map(value => isRecord(value) ? validateTier(value) : undefined)
  if (catalog.some(value => value === undefined)) {
    return invalidMinecraftResponse()
  }
  return jsonResponse({ ok: true, data: catalog })
}

function validateMenuCatalog(value: Record<string, unknown>): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value.tiers)) return undefined
  const catalog = value.tiers.map(item => {
    if (!isRecord(item) || !isRecord(item.tier)) return undefined
    const tier = validateTier(item.tier)
    if (tier === undefined) return undefined
    if (item.quote === null) return tier
    const quote = isRecord(item.quote) ? validateQuote(item.quote) : undefined
    if (quote === undefined || !isRecord(quote.tier) || quote.tier.key !== tier.key) {
      return undefined
    }
    return {
      ...tier,
      basePricePoints: quote.basePricePoints,
      promotionOffBps: quote.promotionOffBps,
      promotionEndsAt: quote.promotionEndsAt,
      discountedPricePoints: quote.discountedPricePoints,
    }
  })
  return catalog.some(item => item === undefined)
    ? undefined
    : catalog as Record<string, unknown>[]
}

export async function applyMembershipDiscount(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return apiError(405,'METHOD_NOT_ALLOWED','Method not allowed')
  if (request.headers.get('x-cct-csrf') !== '1') return apiError(403,'CSRF_REQUIRED','CSRF header is required')
  const playerUuid=(await readSession(request, env))?.playerUuid ?? PUBLIC_PRICING_PLAYER_UUID
  const limited=await consumeMutationLimit(request,env,`preview:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`,'membership-discount',30)
  if (limited !== undefined) return limited
  const input: unknown = await request.json().catch(() => null)
  if (!isRecord(input) || typeof input.discountCode !== 'string' || input.discountCode.length > 32
    || input.discountCode !== '' && !/^[\p{L}\p{N}_-]{1,32}$/u.test(input.discountCode.normalize('NFC'))) return apiError(200,'DISCOUNT_CODE_UNAVAILABLE','Invalid discount code')
  const response=await minecraftRpc(env,{capability:'membership.read',operation:'membership.menu',serverId:env.MEMBERSHIP_SERVER_ID,
    payload:{playerUuid,discountCode:input.discountCode.normalize('NFC').toUpperCase() || null},timeoutMs:8000})
  const envelope=await readEnvelope(response)
  if(!response.ok) return membershipBusinessResult(envelope,response.status)
  if(input.discountCode && (!isRecord(envelope.data) || envelope.data.discountCodeHandled !== true)) return apiError(503,'DISCOUNT_CODE_UNAVAILABLE','Discount code service unavailable',true)
  const items=isRecord(envelope.data) ? validateMenuCatalog(envelope.data) : undefined
  if(!items) return invalidMinecraftResponse()
  // Player pricing carries no discount-code expiry, quota or usage metadata.
  return jsonResponse({ok:true,data:items.map(item=>({...item,promotionEndsAt:null}))})
}

export async function membershipQuote(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
  }
  if (request.headers.get('x-cct-csrf') !== '1') {
    return apiError(403, 'CSRF_REQUIRED', 'CSRF header is required')
  }
  const session = await readSession(request, env)
  if (session === undefined) {
    return apiError(401, 'SESSION_INVALID', 'Session is invalid')
  }
  const limited = await consumeMutationLimit(request, env, session.playerUuid, 'membership-quote', 60)
  if (limited !== undefined) {
    return limited
  }
  const input = await readMembershipInput(request)
  if (input === undefined) {
    return apiError(400, 'MEMBERSHIP_REQUEST_INVALID', 'Invalid membership request')
  }
  const response = await minecraftRpc(env, {
    capability: 'membership.read',
    operation: 'membership.quote',
    serverId: env.MEMBERSHIP_SERVER_ID,
    payload: { playerUuid: session.playerUuid, ...input },
    timeoutMs: 5_000,
  })
  return filterObject(response, value => { const quote=validateQuote(value); return quote && input.discountCode ? { ...quote, promotionEndsAt:null } : quote })
}

export async function purchaseMembership(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
  }
  if (request.headers.get('x-cct-csrf') !== '1') {
    return apiError(403, 'CSRF_REQUIRED', 'CSRF header is required')
  }
  const session = await readSession(request, env)
  if (session === undefined) {
    return apiError(401, 'SESSION_INVALID', 'Session is invalid')
  }
  const limited = await consumeMutationLimit(request, env, session.playerUuid, 'membership-purchase', 10)
  if (limited !== undefined) {
    return limited
  }
  const idempotencyKey = request.headers.get('x-idempotency-key')
  if (idempotencyKey === null || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    return apiError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency key is invalid')
  }
  const input = await readMembershipInput(request)
  if (input === undefined) {
    return apiError(400, 'MEMBERSHIP_REQUEST_INVALID', 'Invalid membership request')
  }
  const response = await minecraftRpc(env, {
    capability: 'membership.mutate',
    operation: 'membership.purchase',
    serverId: env.MEMBERSHIP_SERVER_ID,
    idempotencyKey,
    payload: { playerUuid: session.playerUuid, ...input, origin: 'WEB' },
    timeoutMs: 12_000,
  })
  return filterObject(response, validateOrder)
}

export async function readMembershipInput(
  request: Request,
): Promise<{ tierKey: string; months: number; upgradeMode: string; discountCode?: string; confirmedPrice?: number } | undefined> {
  try {
    const text = await request.text()
    if (text.length === 0 || text.length > 2_048) {
      return undefined
    }
    const value: unknown = JSON.parse(text)
    if (!isRecord(value)
      || typeof value.tierKey !== 'string' || !TIER_KEY.test(value.tierKey)
      || !Number.isSafeInteger(value.months) || (value.months as number) < 1
      || (value.months as number) > 120
      || typeof value.upgradeMode !== 'string'
      || !UPGRADE_MODES.has(value.upgradeMode.toUpperCase())) {
      return undefined
    }
    if (value.discountCode !== undefined && value.discountCode !== null && (typeof value.discountCode !== 'string' || !/^[\p{L}\p{N}_-]{1,32}$/u.test(value.discountCode.normalize('NFC')))) return undefined
    return {
      ...(Number.isSafeInteger(value.confirmedPrice) ? { confirmedPrice: value.confirmedPrice as number } : {}),
      ...(typeof value.discountCode === 'string' ? { discountCode: value.discountCode.normalize('NFC').toUpperCase() } : {}),
      tierKey: value.tierKey,
      months: value.months as number,
      upgradeMode: value.upgradeMode.toUpperCase(),
    }
  } catch {
    return undefined
  }
}

async function minecraftRpc(env: Env, call: Record<string, unknown>): Promise<Response> {
  const bridge = env.BRIDGE_COORDINATOR.getByName(env.CCT_NETWORK_ID)
  return bridge.fetch(new Request('https://bridge.internal/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(call),
  }))
}

async function filterObject(
  response: Response,
  validator: (value: Record<string, unknown>) => Record<string, unknown> | undefined,
): Promise<Response> {
  const envelope = await readEnvelope(response)
  if (!response.ok) {
    return membershipBusinessResult(envelope,response.status)
  }
  const filtered = isRecord(envelope.data) ? validator(envelope.data) : undefined
  return filtered === undefined
    ? invalidMinecraftResponse()
    : jsonResponse({ ok: true, data: filtered })
}

function validateSummary(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const active = value.active === null
    ? null
    : isRecord(value.active) ? validateEntitlement(value.active) : undefined
  if (active === undefined || !Array.isArray(value.paused)
    || typeof value.permissionSyncStatus !== 'string'
    || typeof value.checkedAt !== 'string') {
    return undefined
  }
  const paused = value.paused.map(item => isRecord(item) ? validateEntitlement(item) : undefined)
  if (paused.some(item => item === undefined)) {
    return undefined
  }
  return {
    active,
    paused,
    permissionSyncStatus: value.permissionSyncStatus,
    checkedAt: value.checkedAt,
  }
}

function validateEntitlement(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof value.tierKey !== 'string' || !TIER_KEY.test(value.tierKey)
    || typeof value.displayName !== 'string'
    || typeof value.state !== 'string'
    || !nullableString(value.startsAt)
    || !nullableString(value.expiresAt)
    || !(value.remainingSeconds === null || Number.isSafeInteger(value.remainingSeconds))) {
    return undefined
  }
  return {
    tierKey: value.tierKey,
    displayName: value.displayName,
    state: value.state,
    startsAt: value.startsAt,
    expiresAt: value.expiresAt,
    remainingSeconds: value.remainingSeconds,
  }
}

function validateTier(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof value.key !== 'string' || !TIER_KEY.test(value.key)
    || typeof value.displayName !== 'string'
    || !Number.isSafeInteger(value.priority)
    || !Number.isSafeInteger(value.durationDays)
    || !Number.isSafeInteger(value.pricePoints)
    || typeof value.displayMaterial !== 'string'
    || !Array.isArray(value.benefits)
    || value.benefits.some(benefit => typeof benefit !== 'string')) {
    return undefined
  }
  return {
    key: value.key,
    displayName: value.displayName,
    priority: value.priority,
    durationDays: value.durationDays,
    pricePoints: value.pricePoints,
    displayMaterial: value.displayMaterial,
    bindingRequired: value.bindingRequired !== false,
    allowTemporary: value.allowTemporary === true,
    benefits: value.benefits,
  }
}

function validateQuote(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const tier = isRecord(value.tier) ? validateTier(value.tier) : undefined
  const current = value.current === null
    ? null
    : isRecord(value.current) ? validateEntitlement(value.current) : undefined
  const integerFields = [
    'months', 'basePricePoints', 'promotionOffBps', 'discountedPricePoints',
    'upgradeCreditPoints', 'finalPricePoints',
  ]
  if (tier === undefined || current === undefined
    || typeof value.upgradeMode !== 'string'
    || !nullableString(value.promotionEndsAt)
    || typeof value.validUntil !== 'string'
    || integerFields.some(field => !Number.isSafeInteger(value[field]))) {
    return undefined
  }
  return {
    tier,
    months: value.months,
    upgradeMode: value.upgradeMode,
    basePricePoints: value.basePricePoints,
    promotionOffBps: value.promotionOffBps,
    promotionEndsAt: value.promotionEndsAt,
    discountedPricePoints: value.discountedPricePoints,
    upgradeCreditPoints: value.upgradeCreditPoints,
    finalPricePoints: value.finalPricePoints,
    current,
    validUntil: value.validUntil,
  }
}

function validateOrder(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof value.orderId !== 'string'
    || typeof value.status !== 'string'
    || typeof value.tierKey !== 'string' || !TIER_KEY.test(value.tierKey)
    || !Number.isSafeInteger(value.months)
    || !Number.isSafeInteger(value.finalPricePoints)
    || !nullableString(value.expiresAt)
    || typeof value.permissionSyncStatus !== 'string'
    || !nullableString(value.errorCode)) {
    return undefined
  }
  return {
    orderId: value.orderId,
    status: value.status,
    tierKey: value.tierKey,
    months: value.months,
    finalPricePoints: value.finalPricePoints,
    expiresAt: value.expiresAt,
    permissionSyncStatus: value.permissionSyncStatus,
    errorCode: value.errorCode,
  }
}

async function readEnvelope(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json()
    return isRecord(value) ? value : {}
  } catch {
    return {}
  }
}

function invalidMinecraftResponse(): Response {
  return apiError(502, 'MINECRAFT_RESPONSE_INVALID', 'Minecraft service returned an invalid response', true)
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function membershipBusinessResult(envelope: Record<string, unknown>, status: number): Response {
  const code=isRecord(envelope.error) ? envelope.error.code : undefined
  const expected=new Set(['MEMBERSHIP_BINDING_REQUIRED','MEMBERSHIP_PURCHASE_FORBIDDEN','MEMBERSHIP_DOWNGRADE_FORBIDDEN','MEMBERSHIP_DURATION_LIMIT','MEMBERSHIP_UPGRADE_MODE_REQUIRED','DISCOUNT_CODE_UNAVAILABLE','DISCOUNT_CODE_LIMIT_REACHED'])
  return jsonResponse(envelope,{status:typeof code==='string' && expected.has(code) && status>=400 && status<500 ? 200 : status})
}
