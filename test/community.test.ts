import { expect, it } from 'vitest'
import type { Env } from '../src/env'
import { community, validateCommunity } from '../src/routes/community'
const uuid = 'aaaa1111-1111-4111-b111-111111111111'
const profile={level:5,xp:0,goal:0,temporary:10,friends:0,requests:0,mail:0,party:0,
  tickets:[{amount:10,expiresAt:'2026-12-31T00:00:00Z',issuer:'hidden'}],guild:null,guilds:[],plots:[],products:[],orders:[],secret:'private'}
it('whitelists account fields and rejects malformed amounts and expiry',()=>{
  expect(validateCommunity(profile)).not.toHaveProperty('secret')
  expect(validateCommunity(profile).tickets[0]).not.toHaveProperty('issuer')
  expect(()=>validateCommunity({...profile,temporary:-1})).toThrow()
  expect(()=>validateCommunity({...profile,tickets:[{amount:1,expiresAt:'bad'}]})).toThrow()
})
it('requires authentication and CSRF and trusts only the session identity',async()=>{
  let call: any
  const env={SESSIONS:{getByName:()=>({fetch:async()=>Response.json({data:{playerUuid:uuid,displayName:'test',createdAt:0,expiresAt:Date.now()+60000}})})},
    AUTH_RATE_LIMIT:{getByName:()=>({fetch:async()=>new Response(null)})},AUTH_RATE_LIMIT_SALT:'test',CCT_NETWORK_ID:'test',POINTS_SERVER_ID:'lobby',
    BRIDGE_COORDINATOR:{getByName:()=>({fetch:async(r:Request)=>{call=await r.json();return Response.json({ok:true,data:{state:'COMPLETED'}})}})}} as unknown as Env
  const url='https://api.cctstudio.cn/api/me/store/purchase'
  expect((await community(new Request(url),env)).status).toBe(401)
  expect((await community(new Request(url,{method:'POST'}),env,true)).status).toBe(403)
  const purchase=(price:number)=>community(new Request(url,{method:'POST',headers:{cookie:'__Host-cct_session='+'a'.repeat(43),'x-cct-csrf':'1','x-idempotency-key':'abcdefgh'},
    body:JSON.stringify({playerUuid:'other',sku:'titles.star',price,revision:uuid,value:'fake',temporary:true})}),env,true)
  expect((await purchase(-1)).status).toBe(400)
  expect(call).toBeUndefined()
  expect((await purchase(50)).status).toBe(200)
  expect(call.payload).toEqual({playerUuid:uuid,sku:'titles.star',revision:uuid,price:50})
  expect(call.idempotencyKey).toBe('abcdefgh')
})
it('keeps cumulative guild XP and supports nodes awaiting restart',()=>{
  const item={name:'星光',level:10,members:8,mode:'open'}
  const read=(extra:object)=>validateCommunity({...profile,guilds:[{...item,...extra}]}).guilds[0]!
  expect(read({}).xp).toBe(0)
  expect(read({xp:123456}).xp).toBe(123456)
  expect(()=>read({xp:-1})).toThrow()
})
