// Supplements keep their own payment and invoice identity and share the project workspace.
export async function withProjectSupplements(client:any, projects:any[]) {
  const parents = projects.flatMap(p => (p.orders || []).map((o:any) => o.id));
  if (!parents.length) return projects.map(p => ({...p,supplementary_orders:[]}));
  const {data,error} = await client.from('orders')
    .select('id,parent_order_id,order_number,order_status,payment_status,payment_provider,total_amount,currency,manual_received_amount,is_test,notes,created_at,order_items(name,quantity,unit_amount,line_amount,personalization),payments(gross_amount,refunded_amount)')
    .in('parent_order_id',parents).eq('is_test',false);
  if (error) throw error;
  return projects.map(p => {
    const ids = new Set((p.orders || []).map((o:any) => o.id));
    return {...p,supplementary_orders:(data || []).filter((o:any) => ids.has(o.parent_order_id))};
  });
}
