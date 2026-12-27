import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {GrokBotClient} from './vendor/grok-bot-sdk/sdk.mjs'
import {sdkErrorPayload} from './vendor/grok-bot-sdk/errors.mjs'
test('Issue 11: HTTP rejection preserves status and original code/detail without credentials',async()=>{
 const client=new GrokBotClient({accessToken:'private-token',fetchImpl:async()=>new Response(JSON.stringify({error:{code:'RATE_LIMITED',message:'slow down token=private-token cookie=session-secret'}}),{status:429})})
 await assert.rejects(()=>client.sendMessage({botId:'bot-1',text:'test'}),err=>{
 const p=sdkErrorPayload(err);assert.equal(p.code,'SEND_UNCONFIRMED');assert.equal(p.httpStatus,429);assert.equal(p.serverCode,'RATE_LIMITED');assert.match(p.detail,/slow down/);assert.ok(!JSON.stringify(p).includes('private-token'));assert.ok(!JSON.stringify(p).includes('session-secret'));assert.ok(!JSON.stringify(p).includes('undefined'));return true
 })
})
test('Issue 11: panel has CSP compatible retry and no inline handlers',async()=>{
 const html=await readFile(new URL('./panel.html',import.meta.url),'utf8');assert.ok(!/\son[a-z]+\s*=/i.test(html));assert.match(html,/retry\.addEventListener\('click'/);assert.match(html,/white-space:nowrap/)
})
