import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { database, loadFunction, post } from './security-harness.mjs';

const id = '11111111-1111-4111-8111-111111111111';
const jwt = 'test.' + Buffer.from(JSON.stringify({aal:'aal2'})).toString('base64url') + '.test';
const headers = {authorization:'Bearer ' + jwt};
const address = {name:'Ana',address:{line1:'Rua das Flores, 10',line2:'2.º Esq.',postal_code:'2635-123',city:'Rio de Mouro',state:'Lisboa',country:'PT'}};
function clientFor(before = {}, role = 'owner') {
  const client = database(q => {
    if (q.table === 'admin_users') return {data:{active:true,role}};
    if (q.operation === 'select') return {data:{id,delivery_method:null,...before}};
    return {data:{id,order_number:'TEST-MORADA',total_amount:1000}};
  });
  client.auth = {getUser:async () => ({data:{user:{id:'local-admin'}}})};
  return client;
}
const createBody = {action:'create-manual-order',channel:'instagram',customerName:'Ana',items:[{description:'Vela',quantity:1,unitAmount:1000}],totalAmount:1000,paymentStatus:'unpaid',isTest:true};

for (const category of ['direct','personalized']) {
  test(`manual ${category} order saves shipping address at creation`, async () => {
    const client = clientFor();
    const {handler} = await loadFunction('admin-api',{client});
    const response = await handler(post({...createBody,orderCategory:category,shippingAddress:address},headers));
    assert.equal(response.status,200,await response.text());
    const row = client.calls.find(q => q.table === 'orders' && q.operation === 'insert').values;
    assert.deepEqual(row.shipping_address,address);
    assert.equal(row.payment_status,'unpaid');
  });
}
test('manual order may be created before the customer provides an address', async () => {
  const client = clientFor();
  const {handler} = await loadFunction('admin-api',{client});
  assert.equal((await handler(post(createBody,headers))).status,200);
  assert.equal(client.calls.find(q => q.table === 'orders' && q.operation === 'insert').values.shipping_address,null);
});
for (const kind of ['order','project']) {
  test(`${kind}: address can be added before choosing a delivery method`, async () => {
    const client = clientFor();
    const {handler} = await loadFunction('admin-api',{client});
    assert.equal((await handler(post({action:'set-delivery',kind,id,deliveryMethod:'',shippingAddress:address},headers))).status,200);
    const patch = client.calls.find(q => q.operation === 'update').values;
    assert.deepEqual(patch.shipping_address,address);
    assert.equal(patch.delivery_method,null);
    assert.equal(Object.hasOwn(patch,'payment_status'),false);
    assert.equal(Object.hasOwn(patch,'order_status'),false);
    assert.equal(client.calls.some(q => q.table === 'notification_outbox'),false);
  });
}
test('editing Stripe address preserves extra provider fields and records the previous address', async () => {
  const previous = {...address,phone:'+351900000000',carrier:'existing-carrier',address:{...address.address,extra:'keep'}};
  const client = clientFor({shipping_address:previous});
  const {handler} = await loadFunction('admin-api',{client});
  const response = await handler(post({action:'set-delivery',kind:'order',id,deliveryMethod:'',shippingAddress:{...address,address:{...address.address,line1:'Rua Nova, 20'}}},headers));
  assert.equal(response.status,200);
  const patch = client.calls.find(q => q.operation === 'update').values;
  assert.equal(patch.shipping_address.address.line1,'Rua Nova, 20');
  assert.equal(patch.shipping_address.phone,previous.phone);
  assert.equal(patch.shipping_address.address.extra,'keep');
  const audit = client.calls.find(q => q.table === 'audit_log');
  assert.deepEqual(audit.values.before_data.shipping_address,previous);
});
test('legacy delivery update without address does not erase the existing address', async () => {
  const client = clientFor({shipping_address:address});
  const {handler} = await loadFunction('admin-api',{client});
  assert.equal((await handler(post({action:'set-delivery',kind:'order',id,deliveryMethod:'hand_delivery',meetingPlace:'Sintra'},headers))).status,200);
  assert.equal(Object.hasOwn(client.calls.find(q => q.operation === 'update').values,'shipping_address'),false);
});
test('an address may be explicitly cleared', async () => {
  const client = clientFor({shipping_address:address});
  const {handler} = await loadFunction('admin-api',{client});
  assert.equal((await handler(post({action:'set-delivery',kind:'order',id,deliveryMethod:'',shippingAddress:null},headers))).status,200);
  assert.equal(client.calls.find(q => q.operation === 'update').values.shipping_address,null);
});
for (const invalid of ['Rua',[],{address:[]},{address:{line1:{bad:true}}},{address:{line1:'x'.repeat(251)}},{address:{city:'Lisboa',country:'1!'}}]) {
  test(`invalid address is rejected before creating an order: ${JSON.stringify(invalid).slice(0,70)}`, async () => {
    const client = clientFor();
    const {handler} = await loadFunction('admin-api',{client});
    assert.equal((await handler(post({...createBody,shippingAddress:invalid},headers))).status,422);
    assert.equal(client.calls.some(q => q.operation !== 'select'),false);
  });
}
test('viewer cannot edit a shipping address', async () => {
  const client = clientFor({},'viewer');
  const {handler} = await loadFunction('admin-api',{client});
  assert.equal((await handler(post({action:'set-delivery',kind:'order',id,deliveryMethod:'',shippingAddress:address},headers))).status,403);
  assert.equal(client.calls.some(q => q.operation !== 'select'),false);
});

const source = await readFile(new URL('../admin/admin.js',import.meta.url),'utf8');
function ui(form) {
  const context = vm.createContext({Intl,document:{getElementById:() => form}});
  vm.runInContext(source.slice(source.indexOf('function esc('),source.indexOf('function badge('))
    + source.slice(source.indexOf('function normalizedShippingAddress('),source.indexOf('function deliveryAddressHtml('))
    + source.slice(source.indexOf('function unifiedDeliveryTask('),source.indexOf('function unifiedPaymentChoice(')),context);
  return context;
}
function addressForm(shipping = address) {
  const a = shipping?.address || shipping || {};
  const entries = {shippingName:shipping?.name || '',shippingLine1:a.line1 || '',shippingLine2:a.line2 || '',shippingPostalCode:a.postal_code || '',shippingCity:a.city || '',shippingState:a.state || '',shippingCountry:a.country || 'PT',deliveryMethod:'',trackingCode:'',meetingPlace:'',meetingAt:'',deliveryNotes:''};
  return {elements:Object.fromEntries(Object.entries(entries).map(([key,value]) => [key,{value}])),reportValidity:() => true};
}
test('UI detects only the address change when delivery method is still undefined', () => {
  const context = ui(addressForm());
  const task = context.unifiedDeliveryTask({},'order',id);
  assert.equal(task.action,'set-delivery');
  assert.equal(task.body.deliveryMethod,'');
  assert.deepEqual(JSON.parse(JSON.stringify(task.body.shippingAddress)),address);
});
test('opening an unchanged Stripe address does not generate a delivery mutation', () => {
  const context = ui(addressForm());
  assert.equal(context.unifiedDeliveryTask({shipping_address:{...address,phone:'existing'}},'order',id),null);
});
test('flat addresses are prefilled; empty optional fields remain an absent address', () => {
  const context = ui(addressForm(null));
  assert.equal(context.shippingAddressFrom(addressForm(null)),null);
  const html = context.shippingAddressFieldsHtml({shipping_address:address.address});
  assert.match(html,/value="Rua das Flores, 10"/);
  assert.match(html,/value="PT" selected/);
  assert.match(context.shippingAddressFieldsHtml({shipping_address:{address:{line1:'<script>"',country:'MX'}}}),/value="&lt;script&gt;&quot;"/);
});
