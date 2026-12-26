import {expect,it} from 'vitest'
import worker from '../src/index'
import type {Env} from '../src/env'
it('does not expose the retired website admin API',async()=>{
  for(const method of ['GET','POST']) for(const path of ['session','players','servers/lobby/command','announcements']){
    const result=await worker.fetch(new Request('https://api.cctstudio.cn/api/admin/'+path,{method}),{} as Env)
    expect(result.status).toBe(404)
  }
})
