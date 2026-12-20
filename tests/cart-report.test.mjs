import test from 'node:test';
import assert from 'node:assert/strict';
import {attachClientGroups,clusterCheckouts,classifyGroup} from '../supabase/functions/cart-report/report.mjs';
const date=(minute)=>new Date(Date.UTC(2026,11,1,12,minute)).toISOString();
const order=(id,minute,extra={})=>({id,order_number:'LE-'+id,created_at:date(minute),stripe_checkout_session_id:'cs_'+id,is_test:false,payment_status:'unpaid',order_status:'awaiting_payment',total_amount:1000,currency:'eur',order_items:[{name:'Produto',product_code:'P',variant_code:'V',quantity:1,unit_amount:1000}],...extra});
const req=(minute,client_hash)=>({created_at:new Date(Date.parse(date(minute))-300).toISOString(),client_hash});
const expired={status:'expired',payment_status:'unpaid',customer_details:null};
test('exclude tests and inferred internal visits, cluster same cart, preserve separate signatures',()=>{
 const orders=attachClientGroups([order('test',0,{is_test:true}),order('internal',1),order('repeat1',2),order('repeat2',3),order('different',4,{total_amount:2000})],[req(0,'internal'),req(1,'internal'),req(2,'visitor'),req(3,'visitor'),req(4,'visitor')]);
 const result=clusterCheckouts(orders);
 assert.equal(result.excludedTests,1);assert.equal(result.groups.length,2);assert.equal(result.groups[0].orders.length,2);
});
test('failed contact wins over expired retry; no attempt counted twice',()=>{
 const a=order('first',0),b=order('second',1,{payment_status:'failed'});
 const result=classifyGroup({orders:[a,b]},new Map([[a.id,expired],[b.id,{status:'complete',payment_status:'unpaid',customer_details:{email:'demo@example.invalid',phone:null}}]]));
 assert.equal(result.identified,true);assert.equal(result.attempts,2);assert.equal(result.amount,1000);assert.equal(result.status,'failed');
});
test('paid, open, processing are excluded; unavailable Stripe reports are flagged',()=>{
 const a=order('a',0);
 for(const state of [{status:'complete',payment_status:'paid'},{status:'open',payment_status:'unpaid'},{status:'complete',payment_status:'unpaid'}])assert.equal(classifyGroup({orders:[a]},new Map([[a.id,state]])),null);
 assert.deepEqual(classifyGroup({orders:[a]},new Map()),{unknown:true});
 assert.equal(classifyGroup({orders:[a,order('paid',1,{payment_status:'paid'})]},new Map()),null);
});
test('expired anonymous cart remains reportable',()=>{
 const a=order('a',0);const r=classifyGroup({orders:[a]},new Map([[a.id,expired]]));assert.equal(r.identified,false);assert.equal(r.amount,1000);
});
