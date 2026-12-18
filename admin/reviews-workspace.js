// As avaliações reutilizam a estrutura e o drawer nativos do CRM.
export function setupReviews({supabase,config,openDrawer,closeDrawer,sessionLinks=new Map()}) {
  const byId=id=>document.getElementById(id);
  const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;','\'':'&#39;'}[char]));
  const statuses={awaiting:'A aguardar',pending:'Por aprovar',published:'Publicada',rejected:'Rejeitada'};
  const channels={website:'Site',instagram:'Instagram',whatsapp:'WhatsApp',other:'Outro'};
  let rows=[],creating=false,products=[];
  async function api(action,extra={}) {
    const {data:{session}}=await supabase.auth.getSession();
    if(!session) throw Error('A sessão terminou. Volta a entrar no CRM.');
    const res=await fetch(config.supabaseUrl+'/functions/v1/customer-reviews',{
      method:'POST',headers:{'Content-Type':'application/json',apikey:config.supabaseAnonKey,Authorization:'Bearer '+session.access_token},
      body:JSON.stringify({action,...extra})
    });
    const json=await res.json().catch(()=>({}));
    if(!res.ok)throw Error(json.message||'Não foi possível concluir a operação.');
    return json;
  }
  async function loadCatalog(){
    const response=await api('catalog');
    products=Array.isArray(response.data)?response.data:[];
  }
  function productSelect(selectedName=''){
    const selected=products.find(p=>p.name===selectedName)?.code||'';
    return '<label>Artigo Love Essences (opcional — podes associar depois)<select name="productCode">'+
      '<option value="">Selecionar mais tarde / Personalizado</option>'+
      products.map(p=>'<option value="'+esc(p.code)+'"'+(p.code===selected?' selected':'')+'>'+esc(p.name)+' · '+esc(p.category)+'</option>').join('')+
      '</select></label>';
  }
  // Uma fotografia confirmada pode estar no Storage ou no próprio site.
  function photoUrl(path) {
    if(!path)return null;
    try{const url=new URL(path);if(url.protocol==='https:'&&['love-essences.pt','www.love-essences.pt'].includes(url.hostname))return url.href}catch{}
    return config.supabaseUrl+'/storage/v1/object/public/customer-review-photos/'+encodeURIComponent(path);
  }
  function reviewOf(row) {
    const value=row.customer_reviews;
    return Array.isArray(value)?value[0]:value||null;
  }
  function statusOf(row){return reviewOf(row)?.status||'awaiting'}
  function groupOf(row){const root=row.parent_invitation_id||row.id;return rows.filter(x=>x.id===root||x.parent_invitation_id===root).sort((a,b)=>a.id===root?-1:b.id===root?1:Date.parse(a.created_at)-Date.parse(b.created_at));}
  function groupHtml(row){
    if(row.source_origin==='existing_testimonial')return '';
    const group=groupOf(row),root=group.find(x=>!x.parent_invitation_id)||row;
    const url=sessionLinks.get(root.id);
    return '<div class="detail-section"><h3>Editar convite · '+(group.length+group.reduce((n,x)=>n+(x.shared_products?.length||0),0))+' artigo(s)'+'</h3>'+
      '<p class="reviews-hint">O link original mantém-se. Podes associar a mesma avaliação a vários artigos, com uma fotografia própria para cada um. As classificações e os comentários originais mantêm-se.</p>'+
      (url?'<p class="reviews-link" style="overflow-wrap:anywhere">'+esc(url)+'</p><button class="secondary" type="button" id="group-copy-link">Copiar link original</button>':'')+
      '<div>'+group.map((item,i)=>'<p><strong>'+esc([item.product_name,...(item.shared_products||[]).map(x=>x.product_name)].filter(Boolean).join(' · ')||'Artigo '+(i+1)+' · por identificar')+'</strong> · '+badge(statusOf(item))+
        (item.id===row.id?' · Artigo atual':' <button type="button" class="secondary" data-group-open="'+esc(item.id)+'">Ver / editar</button>')+
        '</p>').join('')+'</div>'+
      (row.parent_invitation_id&&!reviewOf(row)&&!row.order_id&&!row.project_request_id?'<button type="button" class="secondary" id="group-remove-item">Remover artigo deste convite</button>':'')+
      '<form class="reviews-create-form" id="reviews-group-form"><h4>Adicionar artigo ou encomenda</h4>'+
      '<label>Encomenda concluída da mesma cliente (opcional)<select name="reference"><option value="">Sem encomenda associada</option></select></label>'+
      '<div hidden id="reviews-group-order-item"><p><strong>Artigos da encomenda</strong></p><div id="reviews-order-checkboxes"></div><p class="reviews-hint">Seleciona um ou vários artigos para partilharem a mesma avaliação.</p></div>'+
      productSelect()+
      '<label>Nome do artigo personalizado<input name="productName" maxlength="150" placeholder="Ex.: Lembranças de batizado"></label>'+
      (!reviewOf(row)&&!row.order_id&&!row.project_request_id?'<label class="reviews-hint"><input type="checkbox" name="useExistingItem" value="true" '+(!row.product_name?'checked':'')+'> Associar ao artigo atual em vez de criar outro</label>':'')+
      '<p class="reviews-hint" id="reviews-group-candidates-note">A procurar encomendas...</p><button type="submit">Guardar no mesmo convite</button>'+
      '<p class="error" id="reviews-group-error" role="alert"></p></form></div>';
  }
  async function bindGroup(row){
    const form=byId('reviews-group-form');if(!form)return;
    const rootId=row.parent_invitation_id||row.id;
    const copy=byId('group-copy-link');if(copy)copy.onclick=async()=>{const url=sessionLinks.get(rootId);if(!url)return;try{await navigator.clipboard.writeText(url);copy.textContent='Copiado!'}catch{window.prompt('Copia o link:',url)}};
    document.querySelectorAll('#drawer-content [data-group-open]').forEach(btn=>btn.onclick=()=>showDetails(rows.find(x=>x.id===btn.dataset.groupOpen)));
    const remove=byId('group-remove-item');if(remove)remove.onclick=async()=>{if(!window.confirm('Remover este artigo adicional? O link original mantém-se.'))return;remove.disabled=true;try{await api('remove_group_item',{invitationId:row.id});await load();showDetails(rows.find(x=>x.id===rootId))}catch(e){if(form.isConnected)byId('reviews-group-error').textContent=e.message;remove.disabled=false}};
    const reference=form.elements.reference,orderItem=byId('reviews-order-checkboxes'),custom=form.elements.productName,catalog=form.elements.productCode;
    let candidates=[];
    function setOrderItem(){
      const candidate=candidates[Number(reference.value)-1];
      orderItem.replaceChildren();
      byId('reviews-group-order-item').hidden=!candidate?.items?.length||candidate.kind!=='order';
      if(candidate?.kind==='order'){
        [...new Set(candidate.items.map(x=>x.name).filter(Boolean))].forEach(name=>{
          const label=document.createElement('label');label.style.cssText='display:flex;align-items:center;gap:8px;margin:6px 0';
          const input=document.createElement('input');input.type='checkbox';input.name='sharedName';input.value=name;input.style.width='auto';
          if(candidate.items.length===1)input.checked=true;
          label.append(input,document.createTextNode(name));orderItem.append(label);
        });
      }else if(candidate?.items?.length){custom.value=candidate.items[0].name||'';catalog.value='';}
    }
    reference.addEventListener('change',setOrderItem);
    try{
      const data=await api('group_candidates',{invitationId:row.id});
      if(!form.isConnected)return;
      candidates=Array.isArray(data.data)?data.data:[];
      candidates.forEach((c,i)=>{const opt=document.createElement('option');opt.value=String(i+1);opt.textContent=c.reference+(c.linked?' · Já neste convite':'');reference.append(opt)});
      byId('reviews-group-candidates-note').textContent=candidates.length?'Confirma que a encomenda pertence à mesma cliente antes de a associares.':'Não foram encontradas outras encomendas concluídas com o mesmo nome ou email. Podes acrescentar artigos manualmente.';
    }catch(error){if(form.isConnected)byId('reviews-group-candidates-note').textContent='Não foi possível carregar as encomendas. Podes acrescentar artigos manualmente.'}
    if(!form.isConnected)return;
    form.addEventListener('submit',async e=>{
      e.preventDefault();const button=form.querySelector('button[type=submit]');button.disabled=true;byId('reviews-group-error').textContent='';
      try{
        const data=new FormData(form),candidate=candidates[Number(data.get('reference'))-1];
        const selected=data.getAll('sharedName');
        if(candidate?.kind==='order'&&!selected.length)throw Error('Seleciona pelo menos um artigo da encomenda.');
        if(candidate?.kind!=='order'&&!data.get('productCode')&&!String(data.get('productName')||'').trim())throw Error('Seleciona um artigo ou indica o seu nome.');
        if(candidate&&!window.confirm('Confirmas que a encomenda '+candidate.reference+' pertence à mesma cliente?')){button.disabled=false;return}
        if(candidate?.kind==='order')await api('associate_shared',{invitationId:row.id,kind:candidate.kind,referenceId:candidate.id,productNames:selected});
        else await api('add_group_item',{invitationId:row.id,productCode:data.get('productCode'),productName:data.get('productName'),useExistingItem:data.get('useExistingItem')==='true',kind:candidate?.kind,referenceId:candidate?.id});
        await load();showDetails(rows.find(x=>x.id===rootId));
      }catch(error){if(form.isConnected)byId('reviews-group-error').textContent=error.message;button.disabled=false}
    });
  }
  function badge(status){return '<span class="badge review-'+esc(status)+'">'+esc(statuses[status]||status)+'</span>'}
  function date(value){return value?new Intl.DateTimeFormat('pt-PT',{dateStyle:'short',timeStyle:'short'}).format(new Date(value)):'—'}
  function rating(value){return value?'<span class="reviews-stars" aria-label="'+value+' em 5 estrelas">'+('★'.repeat(Math.min(5,value)))+'</span>':'—'}
  function getFiltered() {
    const search=byId('reviews-search').value.trim().toLocaleLowerCase('pt-PT');
    const status=byId('reviews-status').value,channel=byId('reviews-channel').value;
    return rows.filter(r=>(status==='all'||statusOf(r)===status)&&(channel==='all'||r.channel===channel)&&(!search||[r.customer_name,r.product_name,...(r.shared_products||[]).map(x=>x.product_name),r.channel,reviewOf(r)?.public_name].some(x=>String(x||'').toLocaleLowerCase('pt-PT').includes(search))));
  }
  function render() {
    const entries=getFiltered();
    byId('reviews-count').textContent=entries.length+' resultados';
    byId('reviews-body').innerHTML=entries.length?entries.map(r=>{
      const v=reviewOf(r);
      return '<tr data-review-row="'+esc(r.id)+'" tabindex="0" role="button" aria-label="Ver avaliação de '+esc(r.customer_name)+'">'+
        '<td><strong>'+esc(r.customer_name)+'</strong></td><td>'+esc([r.product_name,...(r.shared_products||[]).map(x=>x.product_name)].filter(Boolean).join(' · ')||'Por associar')+(groupOf(r).length>1?'<small style="display:block">Mesmo convite · '+groupOf(r).length+' artigos</small>':'')+'</td>'+
        '<td>'+esc(channels[r.channel]||r.channel)+'</td><td>'+rating(v?.product_rating)+'</td>'+
        '<td>'+rating(v?.experience_rating)+'</td><td>'+badge(statusOf(r))+'</td>'+
        '<td>'+date(v?.created_at||r.created_at)+'</td></tr>';
    }).join(''):'<tr><td colspan="7" class="empty">Não há avaliações para estes filtros.</td></tr>';
    byId('reviews-body').querySelectorAll('[data-review-row]').forEach(tr=>{
      const open=()=>showDetails(rows.find(r=>r.id===tr.dataset.reviewRow));
      tr.addEventListener('click',open);
      tr.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open()}});
    });
  }
  function summary(){
    const count=status=>rows.filter(r=>statusOf(r)===status).length;
    const cards=[
      ['Por aprovar',count('pending'),'Aguardam a tua decisão'],
      ['Publicadas',count('published'),'Visíveis no site'],
      ['A aguardar',count('awaiting'),'Convites ainda sem resposta'],
      ['Rejeitadas',count('rejected'),'Não visíveis no site']
    ];
    byId('reviews-summary').innerHTML=cards.map(([title,total,subtitle])=>'<div class="summary-card"><span>'+title+'</span><strong>'+total+'</strong><small class="summary-card-note">'+subtitle+'</small></div>').join('');
  }
  async function load() {
    byId('reviews-body').innerHTML='<tr><td colspan="7">A carregar…</td></tr>';
    try {
      const res=await api('list');rows=Array.isArray(res.data)?res.data:[];
      // Nunca ocultar avaliações por uma falha independente no catálogo.
      await loadCatalog().catch(error=>{console.warn('Catálogo de avaliações indisponível:',error);});
      summary();render();
    }catch(err){byId('reviews-body').innerHTML='<tr><td colspan="7" class="error">'+esc(err.message)+'</td></tr>';byId('reviews-count').textContent='';}
  }
  async function moderate(reviewId,status,button){
    if(button)button.disabled=true;
    try {
      await api('moderate',{reviewId,status});
      closeDrawer();
      await load();
    }catch(e){const error=byId('reviews-drawer-error');if(error)error.textContent=e.message;else alert(e.message);if(button)button.disabled=false;}
  }
  function showDetails(row) {
    if(!row)return;
    const v=reviewOf(row),status=statusOf(row);
    const photo=photoUrl(v?.photo_path);
    const content='<p class="eyebrow">Avaliações</p><h2>'+esc(row.customer_name)+'</h2>'+
      '<div class="detail-section"><h3>'+(row.source_origin==='existing_testimonial'?'Testemunho anterior':'Convite')+'</h3><div class="detail-grid"><p><strong>Artigo</strong>'+esc(row.product_name||'Por associar')+'</p><p><strong>Canal</strong>'+esc(channels[row.channel]||row.channel)+'</p><p><strong>Data</strong>'+date(row.created_at)+'</p><p><strong>Estado</strong>'+badge(status)+'</p></div></div>'+
      (v?'<div class="detail-section"><h3>Opinião da cliente</h3><div class="detail-grid"><p><strong>Produto</strong>'+rating(v.product_rating)+'</p><p><strong>Experiência</strong>'+rating(v.experience_rating)+'</p></div><p><strong>Nome público</strong>'+esc(v.public_name)+'</p>'+(v.comment?'<p class="reviews-comment">'+esc(v.comment)+'</p>':'<p class="reviews-hint">Avaliação apenas com estrelas.</p>')+(v.experience_comment?'<p><strong>Experiência geral</strong></p><p class="reviews-comment">'+esc(v.experience_comment)+'</p>':'')+
      (photo?'<img class="reviews-preview" alt="Fotografia enviada pela cliente" src="'+esc(photo)+'">':'')+
      (v.photo_path&&!v.publish_photo?'<p class="reviews-hint">A cliente não autorizou a publicação da fotografia.</p>':'')+
      '<p class="reviews-hint">Os comentários são publicados sem alterações ao seu conteúdo.</p>'+
      '<div class="reviews-actions"><button data-review-status="published" type="button">Aprovar</button><button class="secondary" data-review-status="rejected" type="button">Rejeitar / Retirar</button><button class="secondary" data-review-status="pending" type="button">Marcar pendente</button></div><p class="error" id="reviews-drawer-error" role="alert"></p></div>':
      '<div class="detail-section"><h3>A aguardar avaliação</h3><p>A cliente ainda não respondeu ao convite. Os links de convite são apresentados no momento da criação por segurança.</p></div>');
    const association='<div class="detail-section"><h3>Associar artigo Love Essences</h3>'+
      '<p class="reviews-hint">'+(row.source_origin==='existing_testimonial'?'Testemunho real anteriormente publicado na loja. Associa-o ao produto e junta uma fotografia, se quiseres.':'Podes enviar o convite primeiro e associar o artigo depois. É necessário associá-lo antes de publicar a avaliação.')+'</p>'+
      '<form id="reviews-associate-form" class="reviews-create-form">'+
      productSelect(row.product_name||'')+
      '<label>Nome do artigo personalizado<input name="productName" maxlength="150" value="'+esc(row.product_name||'')+'"></label>'+
      (v?'<label>Adicionar fotografia de '+esc(row.product_name||'este artigo')+' (opcional, JPG ou PNG até 2 MB)<input type="file" name="reviewPhoto" accept="image/jpeg,image/png"></label><label class="reviews-hint"><input type="checkbox" name="publishPhoto" value="true"> Mostrar a nova fotografia publicamente no site</label>':'')+
      '<button type="submit">Guardar associação</button><p class="error" id="reviews-associate-error"></p></form></div>';
    const shared=Array.isArray(row.shared_products)?row.shared_products:[];
    const sharedHtml=shared.length?'<div class="detail-section"><h3>Artigos com a mesma avaliação</h3><p class="reviews-hint">O artigo principal tem a fotografia na secção acima. Cada artigo adicional tem a sua fotografia independente.</p>'+shared.map((p,i)=>'<div class="detail-section"><strong>'+esc(p.product_name)+'</strong>'+(p.photo_path?'<img class="reviews-preview" alt="Fotografia deste artigo" src="'+esc(photoUrl(p.photo_path))+'">':'')+(v?'<form class="reviews-create-form" data-shared-photo="'+i+'"><label>Fotografia de '+esc(p.product_name)+'<input type="file" name="photo" accept="image/jpeg,image/png" required></label><label class="reviews-hint"><input type="checkbox" name="publishPhoto" '+(p.publish_photo?'checked':'')+'> Autorizada para publicação no site</label><button type="submit">Guardar fotografia deste artigo</button><p class="error" role="alert"></p></form>':'<p class="reviews-hint">Podes adicionar a fotografia quando receberes a avaliação.</p>')+'</div>').join('')+'</div>':'';
    openDrawer(content+association+sharedHtml+groupHtml(row));
    document.querySelectorAll('[data-shared-photo]').forEach(form=>form.addEventListener('submit',async e=>{
      e.preventDefault();const button=form.querySelector('button'),error=form.querySelector('.error');button.disabled=true;error.textContent='';
      try{
        const data=new FormData(form),file=data.get('photo'),p=shared[Number(form.dataset.sharedPhoto)];
        if(!file||!['image/jpeg','image/png'].includes(file.type)||file.size>2097152)throw Error('Escolhe uma fotografia JPG ou PNG até 2 MB.');
        const photoData=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('Erro ao ler a fotografia.'));reader.readAsDataURL(file)});
        await api('shared_photo',{invitationId:row.id,productName:p.product_name,photoData,publishPhoto:data.has('publishPhoto')});
        await load();showDetails(rows.find(x=>x.id===row.id));
      }catch(e){error.textContent=e.message;button.disabled=false}
    }));
    bindGroup(row);
    byId('reviews-associate-form').addEventListener('submit',async event=>{
      event.preventDefault();
      const form=event.currentTarget,button=form.querySelector('button[type=submit]');
      button.disabled=true;byId('reviews-associate-error').textContent='';
      try{
        const data=new FormData(form);
        const file=data.get('reviewPhoto');
        let photoData=null;
        if(file&&file.size){
          if(!['image/jpeg','image/png'].includes(file.type)||file.size>2097152)throw Error('Escolhe uma fotografia JPG ou PNG até 2 MB.');
          photoData=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(Error('Erro ao ler a fotografia.'));reader.readAsDataURL(file)});
        }
        await api('associate',{invitationId:row.id,productCode:data.get('productCode'),productName:data.get('productName'),photoData,publishPhoto:data.get('publishPhoto')==='true'});
        await load();
        showDetails(rows.find(item=>item.id===row.id));
      }catch(error){byId('reviews-associate-error').textContent=error.message;button.disabled=false}
    });
    document.querySelectorAll('#drawer-content [data-review-status]').forEach(button=>button.addEventListener('click',()=>moderate(v.id,button.dataset.reviewStatus,button)));
  }
  function showCreate() {
    if(creating)return;
    creating=true;
    const content='<p class="eyebrow">Avaliações</p><h2>Criar link de avaliação</h2><p class="reviews-hint">Envia por Instagram, WhatsApp ou outro canal, mesmo para encomendas não realizadas no site.</p>'+
      '<form id="reviews-create-form" class="reviews-create-form">'+
      '<label>Nome da cliente<input name="customerName" maxlength="100" required placeholder="Ex.: Catarina"></label>'+
      productSelect()+
      '<label>Canal<select name="channel"><option value="instagram">Instagram</option><option value="whatsapp">WhatsApp</option><option value="website">Site</option><option value="other">Outro</option></select></label>'+
      '<p class="reviews-hint">Podes enviar o convite só com o nome da cliente e o canal. Mais tarde, associa o artigo na avaliação antes de a publicares.</p>'+
      '<button type="submit">Criar link</button><p class="error" id="reviews-create-error" role="alert"></p></form><div id="reviews-created-link" hidden></div>';
    openDrawer(content);creating=false;
    byId('reviews-create-form').addEventListener('submit',async e=>{
      e.preventDefault();const form=e.currentTarget,button=form.querySelector('button[type=submit]');
      button.disabled=true;byId('reviews-create-error').textContent='';
      try {
        const response=await api('create',Object.fromEntries(new FormData(form)));
        sessionLinks.set(response.id,response.url);
        const box=byId('reviews-created-link');
        box.hidden=false;
        box.innerHTML='<div class="detail-section"><h3>Link criado 💜</h3><p class="reviews-hint">Copia e envia diretamente à cliente. Este link dá acesso apenas ao formulário dela.</p><p class="reviews-link">'+esc(response.url)+'</p><button type="button" id="reviews-copy-link">Copiar link</button></div>';
        byId('reviews-copy-link').onclick=async()=>{try{await navigator.clipboard.writeText(response.url);byId('reviews-copy-link').textContent='Copiado!'}catch{window.prompt('Copia o link:',response.url)}};
        const edit=document.createElement('button');edit.type='button';edit.className='secondary';edit.textContent='Editar convite / adicionar artigos';edit.onclick=()=>showDetails(rows.find(r=>r.id===response.id));box.append(edit);
        form.hidden=true;await load();
      }catch(err){byId('reviews-create-error').textContent=err.message;button.disabled=false}
    });
  }
  byId('reviews-new-link').addEventListener('click',showCreate);
  byId('reviews-refresh').addEventListener('click',load);
  for(const id of ['reviews-search','reviews-status','reviews-channel'])
    byId(id).addEventListener(id==='reviews-search'?'input':'change',render);
  return {load,openInvitation:async id=>{await load();showDetails(rows.find(r=>r.id===id));}};
}
