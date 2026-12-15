const config=window.LOVE_COMMERCE_CONFIG||{},api=config.supabaseUrl+'/functions/v1/customer-reviews',token=new URLSearchParams(location.search).get('convite');
const state={product:0,experience:0};let groupItems=null,experienceAlreadyRated=false;
const notice=document.querySelector('#notice'),form=document.querySelector('#review-form');
const esc=s=>String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function request(action,extra={}){const r=await fetch(api,{method:'POST',headers:{'Content-Type':'application/json',apikey:config.supabaseAnonKey},body:JSON.stringify({action,token,...extra})});const d=await r.json();if(!r.ok)throw Error(d.message||'Não foi possível concluir.');return d}
function stars(div,value,onChange){
  div.innerHTML=Array.from({length:5},(_,i)=>'<button type="button" data-n="'+(i+1)+'" class="'+(i<value?'active':'')+'" aria-pressed="'+(i+1===value)+'" aria-label="'+(i+1)+' estrelas">★</button>').join('');
  div.querySelectorAll('button').forEach(b=>b.onclick=()=>{onChange(Number(b.dataset.n));stars(div,Number(b.dataset.n),onChange);div.querySelector('[data-n="'+b.dataset.n+'"]')?.focus();});
}
function setStars(type){stars(document.querySelector('#'+type+'-stars'),state[type],v=>state[type]=v)}
function productHtml(name,image){return (image?'<img alt="" src="'+esc(image)+'">':'')+'<div><strong>'+esc(name||'A tua encomenda Love Essences')+'</strong><div class="muted">Avaliação do teu artigo</div></div>'}
function renderGroup(items){
  groupItems=items.map(x=>({...x,rating:0,comment:''}));
  const product=document.querySelector('#product'),field=document.querySelector('#product-stars').closest('.field');
  product.hidden=true;field.hidden=true;document.querySelector('#photo').closest('.field').hidden=true;
  const group=document.createElement('div');group.id='group-articles';product.before(group);
  groupItems.forEach((item,index)=>{
    const section=document.createElement('section');section.className='field';
    section.innerHTML='<div class="product">'+productHtml(item.name,item.imageUrl)+'</div><strong>O que achaste deste artigo?</strong><div class="stars" aria-label="Classificação do artigo '+(index+1)+'"></div><label for="article-comment-'+index+'" style="display:block;margin-top:12px">Comentário sobre este artigo (opcional)</label><textarea id="article-comment-'+index+'" maxlength="1500" placeholder="Conta-nos o que achaste..."></textarea>';
    group.append(section);
    stars(section.querySelector('.stars'),0,v=>item.rating=v);
    section.querySelector('textarea').addEventListener('input',e=>item.comment=e.target.value);
  });
  const general=document.querySelector('label[for="comment"]');
  general.textContent='Queres deixar-nos umas palavrinhas sobre a experiência geral? (opcional)';
  document.querySelector('#comment').removeAttribute('minlength');
  if(experienceAlreadyRated){document.querySelector('#experience-stars').closest('.field').hidden=true;document.querySelector('#comment').closest('.field').hidden=true;const note=document.createElement('p');note.className='muted';note.textContent='A tua avaliação anterior da experiência já está guardada. Só faltam estes artigos.';group.before(note);}
}
async function load(){
  if(!token){notice.textContent='Abre o link de avaliação que recebeste da Love Essences.';return}
  try{
    const d=await request('view');
    if(d.submitted){notice.textContent='Obrigada pela tua opinião! 💜 É muito importante para nós e ajuda-nos a continuar a criar cada peça com atenção a cada detalhe.';return}
    if(d.expired){notice.textContent='Este convite expirou. Contacta a Love Essences para receberes um novo link.';return}
    experienceAlreadyRated=!!d.experienceAlreadyRated;
    if(Array.isArray(d.items)&&d.items.length)renderGroup(d.items);
    else{document.querySelector('#product').innerHTML=productHtml(d.productName,d.productImageUrl);setStars('product')}
    document.querySelector('#public-name').value='';
    notice.hidden=true;form.hidden=false;setStars('experience');
  }catch(e){notice.textContent=e.message}
}
form.addEventListener('submit',async e=>{
  e.preventDefault();const btn=document.querySelector('#submit');
  if(groupItems?groupItems.some(x=>!x.rating)||(!experienceAlreadyRated&&!state.experience):!state.product||!state.experience){alert('Indica todas as classificações.');return}
  const file=groupItems?null:document.querySelector('#photo').files[0];
  if(file&&(!['image/jpeg','image/png'].includes(file.type)||file.size>2097152)){alert('Escolhe um JPG ou PNG até 2 MB.');return}
  btn.disabled=true;
  try{
    let photoData=null;
    if(file)photoData=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('Erro ao ler a fotografia.'));reader.readAsDataURL(file)});
    const payload={productRating:state.product,experienceRating:state.experience,publicName:document.querySelector('#public-name').value,comment:document.querySelector('#comment').value,publicationConsent:document.querySelector('#consent').checked,publishPhoto:document.querySelector('#photo-consent').checked,photoData};
    if(groupItems)payload.items=groupItems.map(({id,rating,comment})=>({id,rating,comment}));
    await request('submit',payload);form.hidden=true;notice.hidden=false;notice.textContent='Obrigada pela tua opinião! 💜 É muito importante para nós e ajuda-nos a continuar a criar cada peça com atenção a cada detalhe.';
  }catch(err){alert(err.message)}finally{btn.disabled=false}
});load();
