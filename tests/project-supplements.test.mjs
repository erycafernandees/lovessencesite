import test from 'node:test';
import assert from 'node:assert/strict';
import { projectQuoteWithSupplements, projectReceivedAmount, projectUnitCount, projectArticleItems } from '../admin/project-supplements.js';
import { database, loadFunction, post } from './security-harness.mjs';

const base = () => ({
  quotes:[{status:'paid',version:1,total_amount:16750,quote_items:[{description:'Mini Difusor 50ml',quantity:25},{description:'Portes de Envio | Madeira',quantity:1}]}],
  orders:[{id:'original',payment_status:'paid',total_amount:16750,payments:[]}],
  supplementary_orders:[{id:'extra',parent_order_id:'original',order_status:'confirmed',payment_status:'unpaid',total_amount:5900,order_items:[{name:'Mini Difusor 50ml — adicional',quantity:10}],payments:[]}],
});

test('one project shows 35 articles, original receipt and the 59 EUR outstanding',()=>{
  const project=base();
  assert.equal(projectQuoteWithSupplements(project).total_amount,22650);
  assert.equal(projectReceivedAmount(project),16750);
  assert.equal(projectUnitCount(project),35);
  assert.equal(projectArticleItems(project).length,2);
  assert.equal(project.quotes[0].total_amount,16750);
});
test('paying the supplement adds its receipt once and preserves the original receipt',()=>{
  const project=base(); project.supplementary_orders[0].payment_status='paid';
  assert.equal(projectReceivedAmount(project),22650);
  project.supplementary_orders[0].payment_status='partially_refunded';
  project.supplementary_orders[0].payments=[{refunded_amount:1000}];
  assert.equal(projectReceivedAmount(project),21650);
});
test('cancelled and test supplements do not change totals or production',()=>{
  for(const patch of [{order_status:'cancelled'},{is_test:true}]){
    const project=base();Object.assign(project.supplementary_orders[0],patch);
    assert.equal(projectQuoteWithSupplements(project).total_amount,16750);
    assert.equal(projectUnitCount(project),25);
  }
});
test('legacy projects without supplements retain the last-paid-order receipt rule',()=>{
  const project=base();delete project.supplementary_orders;
  assert.equal(projectReceivedAmount(project),16750);
  project.orders=[];project.payment_received_amount=5000;
  assert.equal(projectReceivedAmount(project),5000);
});

const headers={authorization:'Bearer test.'+Buffer.from(JSON.stringify({aal:'aal2'})).toString('base64url')+'.test'};
function clientFor(){
  const client=database(q=>{
    if(q.table==='admin_users')return {data:{active:true,role:'owner'}};
    if(q.table==='project_requests')return {data:[{id:'p1',orders:[{id:'o1'}]},{id:'p2',orders:[{id:'o2'}]}]};
    if(q.table==='orders' && q.filters.some(f=>f[0]==='in' && f[1]==='parent_order_id'))return {data:[{id:'s1',parent_order_id:'o1',total_amount:5900}]};
    return {data:[],count:0};
  });
  client.auth={getUser:async()=>({data:{user:{id:'fixture-admin'}}})};return client;
}
test('project list groups only its own supplements without changing canonical orders',async()=>{
  const client=clientFor();const {handler}=await loadFunction('admin-api',{client});
  const response=await handler(post({action:'list-projects'},headers));
  assert.equal(response.status,200);const {data}=await response.json();
  assert.deepEqual(data[0].orders,[{id:'o1'}]);
  assert.equal(data[0].supplementary_orders[0].id,'s1');
  assert.deepEqual(data[1].supplementary_orders,[]);
  assert.ok(client.calls.every(q=>q.operation==='select'));
});
test('direct list excludes supplements so personalized receipts cannot appear twice',async()=>{
  const client=clientFor();const {handler}=await loadFunction('admin-api',{client});
  assert.equal((await handler(post({action:'list-orders'},headers))).status,200);
  const query=client.calls.find(q=>q.table==='orders');
  assert.ok(query.filters.some(f=>f[0]==='is'&&f[1]==='parent_order_id'&&f[2]===null));
});
