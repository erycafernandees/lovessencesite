// Report-only heuristics. Never use these results for invoices or order status.
const ms = (value) => new Date(value).getTime();
export function attachClientGroups(orders, requests) {
  const sorted = [...requests].sort((a,b)=>ms(a.created_at)-ms(b.created_at));
  return orders.map(order=>{
    const time=ms(order.created_at);
    let nearest=null, distance=Infinity;
    for(const request of sorted){
      const delta=time-ms(request.created_at);
      if(delta>15000) continue;
      if(delta< -2000) break;
      if(Math.abs(delta)<distance){ nearest=request;distance=Math.abs(delta); }
    }
    return {...order,clientGroup:nearest?.client_hash||null};
  });
}
function signature(order){
  return JSON.stringify([order.total_amount,(order.order_items||[]).map(i=>JSON.stringify([i.product_code,i.variant_code,i.name,i.quantity,i.unit_amount])).sort()]);
}
export function clusterCheckouts(orders) {
  const knownTests=new Set(orders.filter(o=>o.is_test&&o.clientGroup).map(o=>o.clientGroup));
  const groups=[];
  let excludedTests=0;
  for(const order of [...orders].sort((a,b)=>ms(a.created_at)-ms(b.created_at))){
    if(order.is_test||knownTests.has(order.clientGroup)){ if(!order.is_test)excludedTests++; continue; }
    if(!order.stripe_checkout_session_id)continue;
    const key=order.clientGroup?JSON.stringify([order.clientGroup,signature(order)]):order.id;
    const recent=groups.findLast(g=>g.key===key&&ms(order.created_at)-ms(g.orders.at(-1).created_at)<=30*60000);
    if(recent)recent.orders.push(order);
    else groups.push({key,orders:[order]});
  }
  return {groups,excludedTests};
}
export function classifyGroup(group,sessions) {
  const orders=group.orders;
  if(orders.some(o=>o.payment_status==='paid'))return null;
  if(orders.some(o=>!sessions.has(o.id)))return {unknown:true};
  const verified=orders.map(o=>({order:o,session:sessions.get(o.id)}));
  if(verified.some(({session:s})=>s.payment_status==='paid'||s.payment_status==='no_payment_required'||s.status==='open'))return null;
  // A complete session with payment still processing is not a failed payment.
  if(verified.some(({order:o,session:s})=>s.status==='complete'&&o.payment_status!=='failed'))return null;
  const eligible=verified.filter(({order:o,session:s})=>s.payment_status==='unpaid'&&(s.status==='expired'||(s.status==='complete'&&o.payment_status==='failed')));
  if(!eligible.length)return null;
  const match=eligible.findLast(({session:s})=>s.customer_details?.email||s.customer_details?.phone)||eligible.at(-1);
  const {order:o,session:s}=match;
  const details=s.customer_details||{};
  return {reference:o.order_number,created_at:o.created_at,amount:o.total_amount,currency:o.currency,items:(o.order_items||[]).map(i=>({name:i.name,quantity:i.quantity})),status:s.status==='expired'?'expired':'failed',name:details.name||s.collected_information?.shipping_details?.name||null,email:details.email||s.customer_email||null,phone:details.phone||null,attempts:orders.length,identified:Boolean(details.email||s.customer_email||details.phone)};
}
