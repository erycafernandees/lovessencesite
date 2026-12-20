import { ApiError, handleError, json, readJson, requireAdmin, serviceClient, stripeClient } from "../_shared/core.ts";
import { attachClientGroups, clusterCheckouts, classifyGroup } from "./report.mjs";

Deno.serve(async req=>{
  if(req.method==="OPTIONS")return json(req,{},204);
  try{
    if(req.method!=="POST")throw new ApiError(405,"method","Utiliza POST.");
    await requireAdmin(req,["owner","manager"]);
    const body=await readJson<{days?:number}>(req);
    const days=Number(body.days||30);
    if(![7,30,90].includes(days))throw new ApiError(422,"period","Período inválido.");
    const client=serviceClient();
    const since=new Date(Date.now()-days*86400000).toISOString();
    const history=new Date(Date.now()-180*86400000).toISOString();
    const {data:orders,error:orderError}=await client.from("orders").select("id,order_number,created_at,is_test,order_status,payment_status,total_amount,currency,stripe_checkout_session_id,order_items(name,quantity,product_code,variant_code,unit_amount)").eq("sales_channel","website").eq("source","catalog").gte("created_at",history).order("created_at",{ascending:false}).limit(1000);
    if(orderError)throw orderError;
    if((orders||[]).length===1000)throw new ApiError(503,"report_limit","O histórico ultrapassou o limite de segurança; relatório indisponível.");
    const requests=[];
    for(let page=0;page<10;page++){
      const {data,error}=await client.from("api_requests").select("created_at,client_hash").eq("action","checkout_prepare").gte("created_at",history).order("created_at",{ascending:false}).order("id",{ascending:false}).range(page*1000,page*1000+999);
      if(error)throw error;
      requests.push(...(data||[]));
      if((data||[]).length<1000)break;
      if(page===9)throw new ApiError(503,"report_limit","O histórico de visitas ultrapassou o limite do relatório.");
    }
    const grouped=attachClientGroups(orders||[],requests);
    const selected=grouped.filter(o=>o.is_test||o.created_at>=since);
    const {groups,excludedTests}=clusterCheckouts(selected);
    const pending=groups.filter(g=>g.orders.some(o=>o.order_status==="awaiting_payment")&&!g.orders.some(o=>o.payment_status==="paid"));
    const stripe=stripeClient();
    const sessions=new Map();
    const lookups=pending.flatMap(g=>g.orders);
    if(lookups.length>120)throw new ApiError(422,"report_limit","Seleciona um período mais curto para consultar o Stripe.");
    for(let index=0;index<lookups.length;index+=5){
      await Promise.all(lookups.slice(index,index+5).map(async o=>{
        try{
          const session=await stripe.checkout.sessions.retrieve(o.stripe_checkout_session_id);
          if(session.livemode&&session.id===o.stripe_checkout_session_id&&session.metadata?.order_id===o.id) sessions.set(o.id,session);
        }catch{/* Never log contact or Stripe session data. */}
      }));
    }
    const all=pending.map(g=>classifyGroup(g,sessions));
    const unknown=all.filter(r=>r?.unknown).length;
    const rows=all.filter(r=>r&&!r.unknown).sort((a,b)=>b.created_at.localeCompare(a.created_at));
    return json(req,{rows,unknown,excludedTests,days,from:since,as_of:new Date().toISOString()});
  }catch(error){return handleError(req,error);}
});
