import {test} from 'node:test';
import assert from 'node:assert/strict';
import {database,loadFunction,post} from './security-harness.mjs';

const old=new Date(Date.now()-10*86400000).toISOString();
const recent=new Date(Date.now()-86400000).toISOString();
const orderId='d3db4863-cb64-47f0-b1a3-816b5db9d71e';
const order={id:orderId,order_number:'LOCAL-AUDIT',created_at:recent,is_test:false,payment_status:'paid',payment_provider:'stripe',total_amount:1000,stripe_checkout_session_id:'cs_audit'};
const session={id:'cs_audit',mode:'payment',livemode:true,status:'complete',payment_status:'paid',metadata:{order_id:orderId},created:Math.floor(Date.now()/1000)-86400,amount_total:1000};
async function audit({sessions=[session],orders=[order],older=[],trusted=true}={}){
  const client=database(q=>{
    if(q.table==='orders')return {data:q.filters.some(f=>f[0]==='in')?older:orders};
    if(q.table==='payments')return {data:orders.map(o=>({order_id:o.id,provider:'stripe',status:'paid'}))};
    if(q.table==='webhook_events')return {data:[]};
    if(q.table==='notification_outbox')return {data:[],count:1};
    throw new Error('Unexpected audit query '+q.table);
  });
  const recorded=[];
  client.rpc=async (name,args)=>{
    assert.equal(name,'crm_record_stripe_findings');
    recorded.push(structuredClone(args));
    return {data:null};
  };
  const externalModules={'npm:jose@6.1.0':{
    createRemoteJWKSet:()=>({}),jwtVerify:async()=>({payload:{repository:trusted?'erycafernandees/lovessencesite':'untrusted/repository',repository_id:'1210285972',ref:'refs/heads/main',workflow_ref:'erycafernandees/lovessencesite/.github/workflows/commerce-audit.yml@refs/heads/main',event_name:'push'}}),
  }};
  const stripe={checkout:{sessions:{list:async()=>({data:sessions,has_more:false})}}};
  const {handler}=await loadFunction('commerce-audit',{client,stripe,externalModules});
  const response=await handler(post({},{authorization:'Bearer local-oidc'}));
  return {response,client,recorded};
}
test('expired or open unpaid sessions can outlive deleted drafts without an alert',async()=>{
  for(const status of ['expired','open']){
    const {response}=await audit({sessions:[{...session,status,payment_status:'unpaid'}],orders:[]});
    assert.equal(response.status,200);assert.equal((await response.json()).healthy,true);
  }
});
test('a paid session whose order is genuinely missing still alerts',async()=>{
  const {response,recorded}=await audit({orders:[]});assert.equal(response.status,503);
  assert.equal(recorded[0].p_findings[0].stripe_amount,1000);
  assert.match(recorded[0].p_findings[0].event_key,/^stripe_order_missing:[0-9a-f]{64}$/);
});
test('a recent paid session can belong to an order older than the scan window',async()=>{
  const {response,client}=await audit({orders:[],older:[{...order,created_at:old}]});
  assert.equal(response.status,200);
  assert.ok(client.calls.some(q=>q.table==='orders'&&q.filters.some(f=>f[0]==='in')));
});
test('registered refunds remain reconciled with a paid Checkout session',async()=>{
  for(const payment_status of ['partially_refunded','refunded']){
    assert.equal((await audit({orders:[{...order,payment_status}]})).response.status,200);
  }
});
test('paid order with the wrong session or amount still alerts',async()=>{
  for(const changed of [{stripe_checkout_session_id:'cs_other'},{total_amount:1}]){
    assert.equal((await audit({orders:[{...order,...changed}]})).response.status,503);
  }
});
test('a successful zero-value payment is audited and an untrusted workflow is denied',async()=>{
  assert.equal((await audit({sessions:[{...session,payment_status:'no_payment_required',amount_total:0}],orders:[]})).response.status,503);
  const {response,client}=await audit({trusted:false});assert.equal(response.status,401);assert.equal(client.calls.length,0);
});

test('Multibanco references still valid are not inconsistencies; expired references are',async()=>{
  for(const delta of [86400,-86400]){
    const {response,recorded}=await audit({orders:[{...order,payment_status:'processing'}],sessions:[{
      ...session,payment_status:'unpaid',payment_intent:{next_action:{multibanco_display_details:{expires_at:Math.floor(Date.now()/1000)+delta}}},
    }]});
    assert.equal(response.status,delta>0?200:503);
    assert.equal(recorded[0].p_findings.length,delta>0?0:1);
    if(delta<0) assert.match(recorded[0].p_findings[0].event_key,/^expired_processing_payment:/);
  }
});
test('test-mode sessions do not create production CRM findings',async()=>{
  const {response,recorded}=await audit({sessions:[{...session,livemode:false}],orders:[]});
  assert.equal(response.status,200);assert.equal(recorded[0].p_findings.length,0);
});
