/** The customer schedule is stable across imports, even when its date or article changes.
 * SQL fragment for queries whose current revision has alias r. No customer data is interpolated.
 */
export const firmScheduleBound = `(r.kind='FIRM' AND (
  EXISTS (SELECT 1 FROM public.demand_pilot_firm_binding_scopes bs
    WHERE bs.client_id=r.client_id AND bs.external_site=r.external_site
      AND bs.external_order_key=r.external_order_key AND bs.external_line_key=r.external_line_key
      AND bs.external_schedule_key=r.external_schedule_key)
  OR EXISTS (SELECT 1 FROM public.demand_pilot_firm_bindings fb
    JOIN public.demand_pilot_revisions previous ON previous.id=fb.revision_id
    WHERE previous.client_id=r.client_id AND previous.external_site=r.external_site
      AND previous.external_order_key=r.external_order_key AND previous.external_line_key=r.external_line_key
      AND previous.external_schedule_key=r.external_schedule_key)
))`;
