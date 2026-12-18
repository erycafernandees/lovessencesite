export function lastProjectQuote(project, paidOnly = false) {
  return [...(project.quotes || [])]
    .filter(q => !['expired','cancelled'].includes(q.status) && (!paidOnly || q.status === 'paid') && Number.isFinite(Number(q.total_amount)) && Number(q.total_amount) >= 0)
    .sort((a,b) => Number(b.version || 0) - Number(a.version || 0) || Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0] || null;
}

export function supplementOrders(project) {
  return (project.supplementary_orders || []).filter(o => !o.is_test && o.order_status !== 'cancelled' && o.payment_status !== 'cancelled');
}

function received(order) {
  if (order.payment_status === 'refunded') return 0;
  if (!['paid','partially_refunded'].includes(order.payment_status)) return Number(order.manual_received_amount || 0);
  return Math.max(0, Number(order.total_amount || 0) - (order.payments || []).reduce((n,p) => n + Number(p.refunded_amount || 0), 0));
}

export function projectQuoteWithSupplements(project, paidOnly = false) {
  const base = lastProjectQuote(project, paidOnly);
  if (!base) return null;
  return {...base, total_amount:Number(base.total_amount || 0) + supplementOrders(project).reduce((n,o) => n + Number(o.total_amount || 0), 0)};
}

export function projectReceivedAmount(project) {
  const paid = [...(project.orders || [])].sort((a,b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))
    .find(o => ['paid','partially_refunded','refunded'].includes(o.payment_status));
  const base = paid ? received(paid) : Number(project.payment_received_amount || 0);
  return base + supplementOrders(project).reduce((n,o) => n + received(o), 0);
}

export function projectArticleItems(project, paidOnly = false) {
  const quote = lastProjectQuote(project, paidOnly) || lastProjectQuote(project);
  return [...(quote?.quote_items || []), ...supplementOrders(project).flatMap(o => o.order_items || [])]
    .filter(i => !/^(portes(\s|$)|envio$|transporte$|shipping(\s|$))/i.test(String(i.description || i.name || '').trim()))
    .map(i => ({...i,name:i.description || i.name}));
}

export function projectUnitCount(project) {
  return projectArticleItems(project).reduce((n,i) => n + (Number(i.quantity) || 0), 0);
}
