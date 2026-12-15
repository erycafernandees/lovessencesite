import { ApiError, cleanText, enforceRateLimit, handleError, hasValidMagic, json, randomToken, readJson, requireAdmin, serviceClient, sha256, validEmail } from "../_shared/core.ts";
const SITE = "https://love-essences.pt";
const ensure = (ok:unknown,message:string) => { if(!ok) throw new ApiError(422,"invalid_request",message); };
Deno.serve(async (req:Request) => {
 if(req.method==="OPTIONS") return json(req,{},204);
 try {
  if(req.method!=="POST") throw new ApiError(405,"method","Método inválido.");
  const body=await readJson<Record<string,unknown>>(req);
  const action=String(body.action||"");
  const db=serviceClient();
  if(action==="create" || action==="list" || action==="moderate" || action==="associate" || action==="catalog" || action==="mark_sent" || action==="send_email" || action==="group_candidates" || action==="add_group_item" || action==="remove_group_item" || action==="associate_shared" || action==="shared_photo"){
   const admin=await requireAdmin(req,["owner","manager","viewer"]);
   if(action==="catalog"){
    const {data,error}=await db.from("products").select("code,name,category,image_path").eq("active",true).order("name");
    if(error) throw error;
    return json(req,{data:(data||[]).map(p=>({code:p.code,name:p.name,category:p.category}))});
   }
   if(action==="mark_sent"){
    if(admin.role==="viewer") throw new ApiError(403,"forbidden","Sem autorização.");
    const invitationId=cleanText(body.invitationId,80,true)!;
    const {data,error}=await db.from("review_invitations").update({sent_at:new Date().toISOString()}).eq("id",invitationId).is("sent_at",null).select("id").maybeSingle();
    if(error) throw error;
    if(!data){
      const {data:existing,error:lookupError}=await db.from("review_invitations").select("id,sent_at").eq("id",invitationId).maybeSingle();
      if(lookupError) throw lookupError;
      if(!existing) throw new ApiError(404,"missing","Convite não encontrado.");
    }
    return json(req,{ok:true});
   }
   if(action==="send_email"){
    if(admin.role==="viewer") throw new ApiError(403,"forbidden","Sem autorização.");
    const invitationId=cleanText(body.invitationId,80,true)!;
    const token=cleanText(body.token,200,true)!;
    const template=String(body.template||"");
    ensure(template==="recent"||template==="older","Escolhe uma mensagem válida.");
    const {data:invite,error}=await db.from("review_invitations").select("id,customer_name,token_hash,expires_at,order_id,project_request_id,sent_at,customer_reviews(id)").eq("id",invitationId).maybeSingle();
    if(error) throw error;
    if(!invite || invite.token_hash!==await sha256(token))throw new ApiError(404,"missing","Convite inválido.");
    ensure(!invite.expires_at||Date.parse(invite.expires_at)>Date.now(),"O convite expirou.");
    ensure(!invite.sent_at && !(Array.isArray(invite.customer_reviews)?invite.customer_reviews.length:invite.customer_reviews),"O convite já foi enviado ou respondido.");
    let recipient:string|null=null;
    if(invite.order_id){
      const {data:order,error:orderError}=await db.from("orders").select("customer_email,order_status,is_test").eq("id",invite.order_id).maybeSingle();
      if(orderError)throw orderError;
      ensure(order&&order.order_status==="completed"&&!order.is_test,"A encomenda tem de estar concluída.");
      recipient=order!.customer_email;
    }
    if(!recipient&&invite.project_request_id){
      const {data:project,error:projectError}=await db.from("project_requests").select("customer_email,fulfillment_status").eq("id",invite.project_request_id).maybeSingle();
      if(projectError)throw projectError;
      ensure(project&&(invite.order_id||project.fulfillment_status==="completed"),"O projeto tem de estar concluído.");
      recipient=project!.customer_email;
    }
    ensure(recipient,"Esta encomenda não tem email associado.");
    const to=validEmail(recipient);
    ensure(to===validEmail(body.recipient),"O email da encomenda mudou. Atualiza a ficha antes de enviar.");
    const first=String(invite.customer_name||"").trim().split(/\s+/)[0];
    const greeting=(first?"Olá, "+first+"!":"Olá!")+" 🥰";
    const messageBody=template==="older"?"Já passou algum tempinho desde a sua encomenda, mas adoraria saber se gostou e como foi a sua experiência com a Love Essences. 🤍\n\nSe tiver um minutinho, pode deixar a sua avaliação aqui:":"Espero que esteja tudo bem consigo e que tenha gostado da sua encomenda tanto quanto eu gostei de a preparar!\n\nGostava muito de saber como foi a sua experiência com a Love Essences. Se tiver um minutinho para partilhar a sua opinião, ficaria de coração cheio! 🤍";
    const closing=template==="older"?"Muito obrigada, mais uma vez, pela confiança no meu trabalho! ✨":"Muito obrigada, mais uma vez, pelo carinho e pela confiança no meu trabalho. ✨";
    const url=SITE+"/avaliar/?convite="+encodeURIComponent(token);
    const message=[greeting,messageBody,url,closing].join("\n\n");
    const apiKey=Deno.env.get("RESEND_API_KEY");
    const from=Deno.env.get("EMAIL_FROM");
    if(!apiKey||!from)throw new ApiError(503,"email_unavailable","O serviço de email não está configurado.");
    const response=await fetch("https://api.resend.com/emails",{
      method:"POST",headers:{Authorization:"Bearer "+apiKey,"Content-Type":"application/json","Idempotency-Key":"review-invite/"+invite.id},
      body:JSON.stringify({from,to:[to],reply_to:Deno.env.get("EMAIL_REPLY_TO")||"love-essences@outlook.com",subject:"Como foi a sua experiência com a Love Essences? 🤍",text:message})
    });
    if(!response.ok)throw new ApiError(502,"email_failed","Não foi possível confirmar o envio do email. Não foi marcado como enviado.");
    const {error:saveError}=await db.from("review_invitations").update({sent_at:new Date().toISOString()}).eq("id",invite.id).is("sent_at",null);
    if(saveError)throw new ApiError(500,"email_sent_state_failed","O email foi aceite, mas o estado não foi guardado. Confirma antes de repetir.");
    return json(req,{ok:true});
   }

   if(["group_candidates","add_group_item","remove_group_item","associate_shared","shared_photo"].includes(action)){
    if(admin.role==="viewer")throw new ApiError(403,"forbidden","Sem autorização.");
    const invitationId=cleanText(body.invitationId,80,true)!;
    const {data:base,error:baseError}=await db.from("review_invitations").select("id,parent_invitation_id,customer_name,channel,expires_at,source_origin,order_id,project_request_id,sent_at,product_name,product_image_url,shared_products").eq("id",invitationId).maybeSingle();
    if(baseError)throw baseError;
    ensure(base&&base.source_origin==="invite","Convite inválido.");
    const rootId=base!.parent_invitation_id||base!.id;
    const {data:group,error:groupError}=await db.from("review_invitations").select("id,parent_invitation_id,customer_name,channel,expires_at,order_id,project_request_id,sent_at,customer_reviews(id)").or("id.eq."+rootId+",parent_invitation_id.eq."+rootId);
    if(groupError)throw groupError;
    const root=group?.find(x=>x.id===rootId);
    ensure(root,"Convite não encontrado.");
    const normalize=(v:unknown)=>String(v||"").trim().toLocaleLowerCase("pt-PT").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/\s+/g," ");
    const identity=normalize(root!.customer_name);
    let knownEmail="";
    if(root!.order_id){
      const {data,error}=await db.from("orders").select("customer_email").eq("id",root!.order_id).maybeSingle();if(error)throw error;knownEmail=normalize(data?.customer_email);
    }
    if(!knownEmail&&root!.project_request_id){
      const {data,error}=await db.from("project_requests").select("customer_email").eq("id",root!.project_request_id).maybeSingle();if(error)throw error;knownEmail=normalize(data?.customer_email);
    }
    const matches=(r:{customer_name?:string|null,customer_email?:string|null})=>knownEmail&&r.customer_email?normalize(r.customer_email)===knownEmail:!!identity&&normalize(r.customer_name)===identity;
    const groupIds=new Set((group||[]).map(x=>x.id));
    if(action==="group_candidates"){
      const [o,p,used]=await Promise.all([
        db.from("orders").select("id,order_number,customer_name,customer_email,project_request_id,order_items(name,product_code)").eq("order_status","completed").or("is_test.is.null,is_test.eq.false").limit(1000),
        db.from("project_requests").select("id,project_number,customer_name,customer_email,project_type").eq("fulfillment_status","completed").limit(1000),
        db.from("review_invitations").select("id,order_id,project_request_id").or("order_id.not.is.null,project_request_id.not.is.null").limit(1000)
      ]);
      if(o.error||p.error||used.error)throw o.error||p.error||used.error;
      const other=(used.data||[]).filter(x=>!groupIds.has(x.id));
      return json(req,{data:[
        ...(o.data||[]).filter(x=>matches(x)&&!other.some(y=>y.order_id===x.id||(x.project_request_id&&y.project_request_id===x.project_request_id))).map(x=>({kind:"order",id:x.id,reference:x.order_number,items:(x.order_items||[]).map(i=>({name:i.name,code:i.product_code})),linked:(group||[]).some(y=>y.order_id===x.id)})),
        ...(p.data||[]).filter(x=>matches(x)&&!other.some(y=>y.project_request_id===x.id)).map(x=>({kind:"project",id:x.id,reference:x.project_number,items:[{name:x.project_type,code:null}],linked:(group||[]).some(y=>y.project_request_id===x.id)}))
      ]});
    }
    if(action==="associate_shared" || action==="shared_photo"){
      type SharedProduct={product_name:string,product_image_url:string|null,photo_path?:string|null,publish_photo?:boolean};
      const current=(Array.isArray(base!.shared_products)?base!.shared_products:[]) as SharedProduct[];
      if(action==="shared_photo"){
        const {data:review,error:reviewError}=await db.from("customer_reviews").select("id,publication_consent").eq("invitation_id",base!.id).maybeSingle();
        if(reviewError)throw reviewError;
        ensure(review&&review.publication_consent,"É necessária uma avaliação recebida com autorização de publicação.");
        const name=cleanText(body.productName,150,true)!;
        ensure(current.some(x=>x.product_name===name),"Artigo não associado a esta avaliação.");
        const match=String(body.photoData||"").match(/^data:(image\/jpeg|image\/png);base64,([a-zA-Z0-9+/=]+)$/);
        ensure(match&&match[2].length<2900000,"Fotografia inválida ou superior a 2 MB.");
        const bytes=Uint8Array.from(atob(match![2]),c=>c.charCodeAt(0));
        ensure(bytes.length<=2097152&&hasValidMagic(bytes,match![1]),"Formato de fotografia inválido.");
        const path=crypto.randomUUID()+(match![1]==="image/png"?".png":".jpg");
        const {error:uploadError}=await db.storage.from("customer-review-photos").upload(path,bytes,{contentType:match![1],upsert:false});
        if(uploadError)throw uploadError;
        const next=current.map(x=>x.product_name===name?{...x,photo_path:path,publish_photo:body.publishPhoto===true}:x);
        const {error}=await db.from("review_invitations").update({shared_products:next}).eq("id",base!.id);
        if(error){await db.storage.from("customer-review-photos").remove([path]);throw error;}
        return json(req,{ok:true});
      }
      const ref=cleanText(body.referenceId,80,true)!;
      ensure(String(body.kind)==="order","Seleciona uma encomenda concluída.");
      const {data:order,error:orderError}=await db.from("orders").select("id,customer_name,customer_email,order_status,is_test,project_request_id,order_items(name,product_code)").eq("id",ref).maybeSingle();
      if(orderError)throw orderError;
      ensure(order&&order.order_status==="completed"&&!order.is_test&&matches(order),"A encomenda não corresponde à cliente ou não está concluída.");
      const checks=["order_id.eq."+ref];if(order!.project_request_id)checks.push("project_request_id.eq."+order!.project_request_id);
      const {data:used,error:usedError}=await db.from("review_invitations").select("id,order_id,project_request_id").or(checks.join(","));
      if(usedError)throw usedError;
      ensure(!(used||[]).some(x=>!groupIds.has(x.id)),"Já existe um convite independente para esta encomenda.");
      const selected=body.productNames;
      ensure(Array.isArray(selected)&&selected.length>0&&selected.length<=20,"Seleciona os artigos da encomenda.");
      const names=[...new Set((selected as unknown[]).map(x=>cleanText(x,150,true)!))];
      const next=[...current];
      let primary=base!.product_name,primaryImage=base!.product_image_url;
      for(const name of names){
        const item=(order!.order_items||[]).find(x=>x.name===name);
        ensure(item,"Artigo não pertence à encomenda.");
        let productName=name,image:string|null=null;
        if(item!.product_code){
          const {data:p,error}=await db.from("products").select("name,image_path").eq("code",item!.product_code).maybeSingle();
          if(error)throw error;
          if(p){productName=p.name;image=p.image_path?SITE+"/"+String(p.image_path).replace(/^\/+/, ""):null;}
        }
        if(!primary){primary=productName;primaryImage=image;continue;}
        if(primary!==productName&&!next.some(x=>x.product_name===productName))next.push({product_name:productName,product_image_url:image});
      }
      ensure(next.length<20,"A avaliação pode ter até 20 artigos.");
      const patch:Record<string,unknown>={product_name:primary,product_image_url:primaryImage,shared_products:next};
      if(!base!.order_id&&!(used||[]).some(x=>x.order_id===ref))patch.order_id=ref;
      if(!base!.project_request_id&&order!.project_request_id&&!(used||[]).some(x=>x.project_request_id===order!.project_request_id))patch.project_request_id=order!.project_request_id;
      const {error}=await db.from("review_invitations").update(patch).eq("id",base!.id);
      if(error)throw error;
      return json(req,{ok:true});
    }
    if(action==="remove_group_item"){
      const {data,error}=await db.rpc("remove_pending_review_group_item",{item_id:invitationId,root_id:rootId});
      if(error)throw error;
      ensure(data===true,"Só podes remover um artigo adicional sem encomenda associada e ainda sem avaliação.");
      return json(req,{ok:true});
    }
    ensure((group||[]).length<20,"O convite pode ter até 20 artigos.");
    const productCode=cleanText(body.productCode,100);
    let product_name=cleanText(body.productName,150);
    let product_image_url:string|null=null;
    if(productCode){
      const {data,error}=await db.from("products").select("name,image_path").eq("code",productCode).eq("active",true).maybeSingle();
      if(error)throw error;ensure(data,"Escolhe um artigo válido.");product_name=data!.name;product_image_url=data!.image_path?SITE+"/"+String(data!.image_path).replace(/^\/+/, ""):null;
    }
    ensure(product_name,"Indica o nome do artigo.");
    const kind=String(body.kind||"");
    const ref=cleanText(body.referenceId,80);
    let order_id:string|null=null,project_request_id:string|null=null;
    if(ref){
      ensure(kind==="order"||kind==="project","Tipo de encomenda inválido.");
      if(kind==="order"){
        const {data,error}=await db.from("orders").select("id,customer_name,customer_email,order_status,is_test,project_request_id").eq("id",ref).maybeSingle();
        if(error)throw error;ensure(data&&data.order_status==="completed"&&!data.is_test&&matches(data),"A encomenda não corresponde à cliente ou não está concluída.");
        order_id=data!.id;project_request_id=data!.project_request_id||null;
      }else{
        const {data,error}=await db.from("project_requests").select("id,customer_name,customer_email,fulfillment_status").eq("id",ref).maybeSingle();
        if(error)throw error;ensure(data&&data.fulfillment_status==="completed"&&matches(data),"O projeto não corresponde à cliente ou não está concluído.");project_request_id=data!.id;
      }
      const checks=[];if(order_id)checks.push("order_id.eq."+order_id);if(project_request_id)checks.push("project_request_id.eq."+project_request_id);
      const {data:existing,error}=await db.from("review_invitations").select("id,order_id,project_request_id").or(checks.join(","));
      if(error)throw error;ensure(!(existing||[]).some(x=>!groupIds.has(x.id)),"Já existe um convite independente para esta encomenda. Não será alterado.");
      if(order_id&&(existing||[]).some(x=>x.order_id===order_id))order_id=null;
      if(project_request_id&&(existing||[]).some(x=>x.project_request_id===project_request_id))project_request_id=null;
    }
    if(body.useExistingItem===true){
      ensure(!base!.order_id&&!base!.project_request_id,"Este artigo já tem uma encomenda associada.");
      const record=group?.find(x=>x.id===base!.id);
      ensure(record&&!(Array.isArray(record.customer_reviews)?record.customer_reviews.length:record.customer_reviews),"Não podes substituir um artigo que já recebeu avaliação.");
      const {data,error}=await db.from("review_invitations").update({product_name,product_image_url,order_id,project_request_id}).eq("id",base!.id).is("order_id",null).is("project_request_id",null).select("id").maybeSingle();
      if(error)throw error;
      ensure(data,"O artigo foi alterado. Atualiza o CRM.");
      return json(req,{ok:true,id:data!.id});
    }
    const {data,error}=await db.from("review_invitations").insert({parent_invitation_id:rootId,customer_name:root!.customer_name,channel:root!.channel,expires_at:root!.expires_at,sent_at:root!.sent_at,product_name,product_image_url,order_id,project_request_id,token_hash:await sha256(randomToken())}).select("id").single();
    if(error)throw error;
    return json(req,{ok:true,id:data.id});
   }
   if(action==="create"){
    if(admin.role==="viewer") throw new ApiError(403,"forbidden","Sem autorização.");
    const requestedOrder=cleanText(body.orderId,80);
    const requestedProject=cleanText(body.projectRequestId,80);
    ensure(!(requestedOrder&&requestedProject),"Seleciona apenas uma encomenda.");
    let order_id:string|null=requestedOrder||null;
    let project_request_id:string|null=requestedProject||null;
    let knownName:string|null=null;
    let knownChannel:string|null=null;
    let relatedOrders:string[]=[];
    if(order_id){
      const {data:order,error}=await db.from("orders").select("id,order_status,is_test,customer_name,sales_channel,project_request_id").eq("id",order_id).maybeSingle();
      if(error) throw error;
      ensure(order && order.order_status==="completed" && !order.is_test,"A encomenda tem de estar concluída e não pode ser um teste.");
      knownName=order!.customer_name; knownChannel=order!.sales_channel;
      project_request_id=order!.project_request_id||null;
    }
    if(project_request_id){
      const {data:project,error}=await db.from("project_requests").select("id,customer_name,fulfillment_status").eq("id",project_request_id).maybeSingle();
      if(error) throw error;
      ensure(project && (requestedOrder || project.fulfillment_status==="completed"),"O projeto tem de estar concluído.");
      knownName=knownName||project!.customer_name;
      const {data:linked,error:linkedError}=await db.from("orders").select("id").eq("project_request_id",project_request_id);
      if(linkedError) throw linkedError;
      relatedOrders=(linked||[]).map(o=>o.id);
    }
    if(order_id || project_request_id){
      const checks=[];
      if(order_id) checks.push("order_id.eq."+order_id);
      if(project_request_id) checks.push("project_request_id.eq."+project_request_id);
      if(relatedOrders.length) checks.push("order_id.in.("+relatedOrders.join(",")+")");
      const {data:existing,error}=await db.from("review_invitations").select("id").or(checks.join(",")).limit(1);
      if(error) throw error;
      ensure(!existing?.length,"Já existe um convite associado a esta encomenda.");
    }
    const customer_name=cleanText(knownName||body.customerName,100,true)!;
    let product_name:string|null=null;
    let product_image_url:string|null=null;
    const productCode=cleanText(body.productCode,100);
    if(productCode){
      const {data:product,error:productError}=await db.from("products").select("name,image_path").eq("code",productCode).eq("active",true).maybeSingle();
      if(productError) throw productError;
      if(!product) throw new ApiError(422,"unknown_product","Escolhe um artigo válido do catálogo.");
      product_name=product.name;
      product_image_url=product.image_path ? SITE+"/"+String(product.image_path).replace(/^\/+/, "") : null;
    }
    const channel=String(body.channel||knownChannel||"instagram");
    ensure(["instagram","whatsapp","website","other"].includes(channel),"Canal inválido.");
    const token=randomToken();
    const token_hash=await sha256(token);
    const row={customer_name,product_name,channel,product_image_url,token_hash,order_id,project_request_id};
    const {data,error}=await db.from("review_invitations").insert(row).select("id").single();
    if(error) throw error;
    return json(req,{id:data.id,url:SITE+"/avaliar/?convite="+encodeURIComponent(token)});
   }
   if(action==="list"){
    const {data,error}=await db.from("review_invitations").select("id,customer_name,product_name,product_image_url,shared_products,source_origin,channel,created_at,order_id,project_request_id,sent_at,parent_invitation_id,customer_reviews(id,product_rating,experience_rating,experience_comment,comment,public_name,photo_path,publish_photo,publication_consent,status,created_at)").order("created_at",{ascending:false}).limit(250);
    if(error) throw error;
    return json(req,{data:data||[]});
   }
   if(action==="associate"){
    if(admin.role==="viewer") throw new ApiError(403,"forbidden","Sem autorização.");
    const invitationId=cleanText(body.invitationId,80,true)!;
    const productCode=cleanText(body.productCode,100);
    let productName:string|null=null;
    let productImageUrl:string|null=null;
    if(!productCode){
      const {data,error}=await db.from("review_invitations").select("product_name,product_image_url").eq("id",invitationId).maybeSingle();
      if(error)throw error;
      if(!data)throw new ApiError(404,"missing","Convite não encontrado.");
      productName=cleanText(body.productName,150)||data.product_name;
      productImageUrl=productName===data.product_name?data.product_image_url:null;
    }
    if(productCode){
      const {data:product,error:productError}=await db.from("products").select("name,image_path").eq("code",productCode).eq("active",true).maybeSingle();
      if(productError) throw productError;
      if(!product) throw new ApiError(422,"unknown_product","Escolhe um artigo válido do catálogo.");
      productName=product.name;
      productImageUrl=product.image_path ? SITE+"/"+String(product.image_path).replace(/^\/+/, "") : null;
    }
    let photoPath:string|null=null;
    const photoData=body.photoData?String(body.photoData):"";
    if(photoData){
      const match=photoData.match(/^data:(image\/jpeg|image\/png);base64,([a-zA-Z0-9+/=]+)$/);
      ensure(!!match,"Fotografia inválida. Usa JPG ou PNG.");
      ensure(match![2].length<2900000,"A fotografia deve ter até 2 MB.");
      const bytes=Uint8Array.from(atob(match![2]),ch=>ch.charCodeAt(0));
      ensure(bytes.length<=2097152&&hasValidMagic(bytes,match![1]),"Formato de fotografia inválido.");
      photoPath=crypto.randomUUID()+(match![1]==="image/png"?".png":".jpg");
      const {error:uploadError}=await db.storage.from("customer-review-photos").upload(photoPath,bytes,{contentType:match![1],upsert:false});
      if(uploadError) throw uploadError;
    }
    const {data,error}=await db.from("review_invitations")
      .update({product_name:productName,product_image_url:productImageUrl})
      .eq("id",invitationId).select("id,product_name,product_image_url").maybeSingle();
    if(error) throw error;
    if(!data) throw new ApiError(404,"missing","Convite não encontrado.");
    if(photoPath){
      const {error:photoError}=await db.from("customer_reviews").update({photo_path:photoPath,publish_photo:body.publishPhoto===true}).eq("invitation_id",invitationId);
      if(photoError) throw photoError;
    }
    return json(req,{ok:true,...data});
   }
   if(admin.role==="viewer") throw new ApiError(403,"forbidden","Sem autorização.");
   const id=cleanText(body.reviewId,80,true)!;
   const status=String(body.status||"");
   ensure(["pending","published","rejected"].includes(status),"Estado inválido.");
   if(status==="published"){
     const {data:review,error:reviewError}=await db.from("customer_reviews").select("invitation_id").eq("id",id).maybeSingle();
     if(reviewError) throw reviewError;
     if(!review) throw new ApiError(404,"missing","Avaliação não encontrada.");
     const {data:invitation,error:invitationError}=await db.from("review_invitations").select("product_name").eq("id",review.invitation_id).maybeSingle();
     if(invitationError) throw invitationError;
     if(!invitation?.product_name) throw new ApiError(422,"product_required","Associa primeiro um artigo Love Essences antes de publicar a avaliação.");
   }
   const {data,error}=await db.from("customer_reviews").update({status,reviewed_at:new Date().toISOString()}).eq("id",id).select("id,status").maybeSingle();
   if(error) throw error;
   if(!data) throw new ApiError(404,"missing","Avaliação não encontrada.");
   return json(req,{ok:true});
  }
  if(action==="view" || action==="submit"){
   await enforceRateLimit(req,"customer_review_"+action,action==="submit"?6:40,60);
   const token=cleanText(body.token,200,true)!;
   const hash=await sha256(token);
   const {data:invite,error}=await db.from("review_invitations").select("id,customer_name,product_name,product_image_url,shared_products,expires_at,parent_invitation_id").eq("token_hash",hash).maybeSingle();
   if(error) throw error;
   if(!invite) throw new ApiError(404,"invalid_invite","Este convite não é válido.");
   ensure(!invite.parent_invitation_id,"Este convite não é válido.");
   const {data:children,error:groupError}=await db.from("review_invitations").select("id,product_name,product_image_url,shared_products,customer_reviews(id,experience_rating)").eq("parent_invitation_id",invite.id).order("created_at");
   if(groupError)throw groupError;
   const {data:existing,error:lookupError}=await db.from("customer_reviews").select("id,experience_rating").eq("invitation_id",invite.id).maybeSingle();
   if(lookupError) throw lookupError;
   const label=(row:{product_name:string|null,shared_products?:unknown})=>[row.product_name,...(Array.isArray(row.shared_products)?row.shared_products.map(x=>x.product_name):[])].filter(Boolean).join(" · ")||null;
   const items=[{id:invite.id,product_name:label(invite),product_image_url:invite.product_image_url,answered:!!existing},...(children||[]).map(x=>({id:x.id,product_name:label(x),product_image_url:x.product_image_url,answered:Array.isArray(x.customer_reviews)?x.customer_reviews.length>0:!!x.customer_reviews}))];
   const pending=items.filter(x=>!x.answered);
   if(action==="view") return json(req,{customerName:invite.customer_name,productName:label(invite),productImageUrl:invite.product_image_url,submitted:!pending.length,expired:new Date(invite.expires_at).getTime()<Date.now(),experienceAlreadyRated:!!existing,items:(children||[]).length?pending.map(x=>({id:x.id,name:x.product_name,imageUrl:x.product_image_url})):undefined});
   if((children||[]).length){
     ensure(new Date(invite.expires_at).getTime()>=Date.now(),"Este convite expirou.");
     const answers=body.items as {id:string,rating:number,comment:string}[];
     ensure(Array.isArray(answers)&&answers.length===pending.length&&pending.length>0,"Atualiza a página e avalia todos os artigos em falta.");
     const ids=new Set(answers.map(x=>x.id));
     ensure(ids.size===pending.length&&pending.every(x=>ids.has(x.id)),"Os artigos do convite foram alterados. Atualiza a página.");
     const experience_rating=existing?.experience_rating||Number(body.experienceRating);
     ensure(Number.isInteger(experience_rating)&&experience_rating>=1&&experience_rating<=5,"Indica a classificação da experiência.");
     const public_name=cleanText(body.publicName,65,true)!;
     ensure(body.publicationConsent===true,"Confirma a autorização para publicar a avaliação.");
     const general=existing?null:cleanText(body.comment,1500)||null;
     const records=answers.map(a=>{
       const product_rating=Number(a.rating);ensure(Number.isInteger(product_rating)&&product_rating>=1&&product_rating<=5,"Classifica todos os artigos.");
       const comment=cleanText(a.comment,1500)||"";
       return {invitation_id:a.id,product_rating,experience_rating,public_name,comment,experience_comment:a.id===invite.id?general:null,publication_consent:true,status:"pending"};
     });
     const {error}=await db.from("customer_reviews").insert(records);
     if(error){if(error.code==="23505")throw new ApiError(409,"already_sent","A avaliação já foi enviada. Atualiza a página.");throw error;}
     return json(req,{ok:true});
   }
   if(existing) throw new ApiError(409,"already_sent","Esta avaliação já foi enviada. Obrigada!");
   if(new Date(invite.expires_at).getTime()<Date.now()) throw new ApiError(410,"expired","Este convite expirou.");
   const product_rating=Number(body.productRating),experience_rating=Number(body.experienceRating);
   ensure(Number.isInteger(product_rating)&&product_rating>=1&&product_rating<=5&&Number.isInteger(experience_rating)&&experience_rating>=1&&experience_rating<=5,"Indica as duas classificações.");
   const comment=cleanText(body.comment,1500)||"";
   if(comment && comment.length<10) throw new ApiError(422,"short_comment","Se quiseres escrever, utiliza pelo menos 10 caracteres.");
   const public_name=cleanText(body.publicName,65,true)!;
   ensure(body.publicationConsent===true,"Confirma a autorização para publicar a avaliação.");
   let photo_path:string|null=null;
   if(body.photoData){
    const match=String(body.photoData).match(/^data:(image\/jpeg|image\/png);base64,([a-zA-Z0-9+/=]+)$/);
    ensure(!!match,"Fotografia inválida. Usa JPG ou PNG.");
    ensure(match![2].length<2900000,"A fotografia deve ter até 2 MB.");
    const bytes=Uint8Array.from(atob(match![2]),c=>c.charCodeAt(0));
    ensure(bytes.length<=2097152&&hasValidMagic(bytes,match![1]),"Formato de fotografia inválido.");
    photo_path=crypto.randomUUID()+(match![1]==="image/png"?".png":".jpg");
    const {error:uploadError}=await db.storage.from("customer-review-photos").upload(photo_path,bytes,{contentType:match![1],upsert:false});
    if(uploadError) throw uploadError;
   }
   const {error:saveError}=await db.from("customer_reviews").insert({invitation_id:invite.id,product_rating,experience_rating,comment,public_name,photo_path,publish_photo:!!photo_path && body.publishPhoto===true,publication_consent:true,status:"pending"});
   if(saveError){
     if(photo_path) await db.storage.from("customer-review-photos").remove([photo_path]);
     if(saveError.code==="23505") throw new ApiError(409,"already_sent","Esta avaliação já foi enviada.");
     throw saveError;
   }
   return json(req,{ok:true});
  }
  if(action==="published"){
   const {data,error}=await db.from("customer_reviews").select("id,public_name,product_rating,experience_rating,comment,photo_path,publish_photo,created_at,review_invitations(product_name,product_image_url,shared_products)").eq("status","published").order("created_at",{ascending:false}).limit(60);
   if(error) throw error;
   return json(req,{data:(data||[]).map((review)=>{
     const inv=review.review_invitations as unknown as {product_name:string,product_image_url:string|null,shared_products?:{product_name:string,product_image_url:string|null,photo_path?:string,publish_photo?:boolean}[]};
     return {...review,photo_path:review.publish_photo?review.photo_path:null,review_invitations:{...inv,shared_products:(inv?.shared_products||[]).map(x=>({product_name:x.product_name,product_image_url:x.product_image_url,photo_path:x.publish_photo?x.photo_path:null,publish_photo:x.publish_photo===true}))}};
   })});
  }
  throw new ApiError(404,"invalid_action","Operação desconhecida.");
 }catch(e){return handleError(req,e);}
});
