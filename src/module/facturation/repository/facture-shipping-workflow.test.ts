import { beforeEach,describe,expect,it,vi } from 'vitest';
const mocks=vi.hoisted(()=>({query:vi.fn(),release:vi.fn(),acquire:vi.fn(),audit:vi.fn(),event:vi.fn(),receipt:vi.fn()}));
vi.mock('../../../config/database',()=>({default:{query:mocks.query,connect:async()=>({query:mocks.query,release:mocks.release})}}));
vi.mock('./workflow.repository.shared',async()=>({
  ...await vi.importActual<typeof import('./workflow.repository.shared')>('./workflow.repository.shared'),
  acquireFinanceIdempotency:mocks.acquire,insertGlobalFinanceAudit:mocks.audit,insertFinanceEvent:mocks.event,
  saveFinanceReceipt:mocks.receipt,nextLegacyId:async()=>1,issuerSnapshotAt:async()=>({name:'Fixture issuer'}),
}));
import {repoPreviewFacture,repoCreateFactureDraft} from './facture-workflow.repository';
import {facturePreviewBodySchema} from '../validators/workflow.validators';
import {readInvoiceShippingChargesTx} from './facture-shipping-charges.repository';
import {originalInvoiceCreditBudgets,originalInvoiceLineCredit} from '../domain/invoice-credit-budget';
const input=facturePreviewBodySchema.parse({client_id:'C1',currency:'EUR',
  sources:[{source_type:'DELIVERY_LINE',source_id:'BL1',source_line_id:'line1',quantity:'2.000'},
    {source_type:'DELIVERY_LINE',source_id:'BL2',source_line_id:'line2',quantity:'3.000'}],
  due_dates:[{due_date:'2026-12-01',label:'Solde'}],
  regulatory:{billing_frame_code:'B1',operation_category:'GOODS',transaction_scope:'FR_PRIVATE_B2B'}});
const actor={userId:8,path:'/factures',requestId:'fixture'};
const charge={id:'00000000-0000-4000-8000-000000000021',commande_id:'10',numero:'CC10',client_id:'C1',amount_ht:'35.50',currency:'EUR',tax_rate_percent:'20.0000',settings_version:1};
const port={commande_id:'10',numero:'CC10',client_id:'C1',amount_ht:'8.50',currency:'EUR',tax_rate_percent:'20.0000',delivery_line_id:null};
let shipping:typeof port|null, urgent:boolean, lineNumber:number;
beforeEach(()=>{
  vi.clearAllMocks();urgent=false;shipping=port;lineNumber=0;mocks.acquire.mockResolvedValue({replay:null,idempotencyKey:'key',requestHash:'hash'});
  mocks.query.mockImplementation(async(sql:string,values:unknown[]=[])=>{
    if(sql.includes('FROM public.finance_billing_policies'))return {rows:[{policy_version:'1',legal_entity_code:'1',eligible_delivery_statuses:['SHIPPED'],active:true}]};
    if(sql.includes('AS quantity_source'))return {rows:input.sources.map(s=>({source_id:s.source_id,source_line_id:s.source_line_id,commande_id:'10',affaire_id:'1',
      delivery_status:'SHIPPED',client_id:'C1',client_blocked:false,commande_line_id:'1',designation:'Pièce',code_piece:'P1',
      unit:'u',quantity_source:'10.000',quantity_already_invoiced:'0.000',unit_price_ex_tax:'10.0000',discount_percent:'0.0000',tax_rate_percent:'20.0000',pricing_version:'1'}))};
    if(sql.includes('FROM public.delivery_urgency_order_charges'))return {rows:urgent?[charge]:[]};
    if(sql.includes('LEFT JOIN public.facture_shipping_charges'))return {rows:shipping?[shipping]:[]};
    if(sql.includes('buyer_siren'))return {rows:[{buyer_siren:'987654321',delivery_address:null,
      buyer_electronic_address:{scheme:'0225',value:'buyer',directory_entry_id:'entry',verified_at:'2026-10-01'},
      seller_electronic_address:{scheme:'0225',value:'seller',directory_entry_id:'entry',verified_at:'2026-10-01'}}]};
    if(sql.includes('SELECT gen_random_uuid()'))return {rows:[{uuid:'00000000-0000-4000-8000-000000000001'}]};
    if(sql.includes('AS snapshot'))return {rows:[{snapshot:{client_id:'C1'}}]};
    if(sql.includes('INSERT INTO public.facture_ligne'))return {rows:[{id:String(++lineNumber)}]};
    if(sql.includes('INSERT INTO public.facture_shipping_charges'))shipping=null;
    return {rows:[]};
  });
});
describe('Commercial shipping charged on the first delivery invoice',()=>{
  it('anchors one fee to two partial deliveries without a phantom quantity or an urgency',async()=>{
    const preview=await repoPreviewFacture(input);
    expect(preview.blockers).toEqual([]);
    expect(preview.lines).toHaveLength(3);
    expect(preview.lines[2]).toMatchObject({source_type:'ORDER_CHARGE',rule_code:'SHIPPING_ONCE_PER_ORDER',
      shipping_delivery_line_id:'line1',source_line_id:'shipping:10',tax_amount:'1.70',total_incl_tax:'10.20'});
    expect(preview.due_dates[0].amount).toBe('70.20');
    await repoCreateFactureDraft({input:{...input,preview_hash:preview.preview_hash},actor,idempotencyKey:'key'});
    const sqls=mocks.query.mock.calls.map(([sql])=>String(sql));
    const lock=sqls.findIndex(sql=>sql.includes('ORDER BY id FOR UPDATE')&&sql.includes('FROM public.commande_client'));
    expect(lock).toBeGreaterThan(0);
    expect(sqls.slice(lock+1).some(sql=>sql.includes('NOT public.order_shipping_started(cc.id)'))).toBe(true);
    expect(sqls.filter(sql=>sql.includes('INSERT INTO public.facture_source_allocations'))).toHaveLength(2);
    expect(sqls.some(sql=>sql.includes('INSERT INTO public.facture_urgency_charges'))).toBe(false);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.facture_shipping_charges'),['10',1,'3','line1',8]);
    expect(sqls.at(-1)).toBe('COMMIT');
    const next=await repoPreviewFacture({...input,sources:[input.sources[1]]});
    expect(next.lines).toHaveLength(1);
    expect(next.totals.total_incl_tax).toBe('36.00');
  });
  it('does not rebind shipping on issue and rejects a different delivery, client or currency',async()=>{
    const query=vi.fn().mockResolvedValue({rows:[{...port,delivery_line_id:'line2'}]});
    const args={deliveries:[{commande_id:'10',source_line_id:'line2'}],clientId:'C1',currency:'EUR',invoiceId:75,lock:true};
    const lines=await readInvoiceShippingChargesTx({query},args);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('binding.facture_id=$2'),[['10'],75]);
    expect(lines[0].shipping_delivery_line_id).toBe('line2');
    for(const delta of [{deliveries:[{commande_id:'10',source_line_id:'line1'}]},{currency:'USD'},{clientId:'C2'}]){
      await expect(readInvoiceShippingChargesTx({query},{...args,...delta})).rejects.toMatchObject({code:'SHIPPING_INVOICE_SCOPE_MISMATCH'});
    }
    query.mockClear();
    expect(await readInvoiceShippingChargesTx({query},{...args,deliveries:[]})).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
  it('rejects a stale confirmation when a concurrent draft took the first delivery',async()=>{
    const preview=await repoPreviewFacture(input);
    shipping=null;
    await expect(repoCreateFactureDraft({input:{...input,preview_hash:preview.preview_hash},actor,idempotencyKey:'key'}))
      .rejects.toMatchObject({code:'FACTURE_PREVIEW_CHANGED'});
    expect(lineNumber).toBe(0);
    expect(mocks.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });
  it('keeps an independent urgency charge and rounds the transport tax once',async()=>{
    urgent=true;
    shipping={...port,amount_ht:'0.03'};
    const preview=await repoPreviewFacture(input);
    expect(preview.lines.slice(2).map(line=>line.rule_code)).toEqual(['URGENCY_ONCE_PER_ORDER','SHIPPING_ONCE_PER_ORDER']);
    expect(preview.totals.total_incl_tax).toBe('102.64');
    expect(preview.lines[3].tax_amount).toBe('0.01');
    expect(facturePreviewBodySchema.safeParse({...input,sources:[preview.lines[3]]}).success).toBe(false);
  });
  it.each([['5.5000','0.47','8.97','62.97'],['20.0000','1.70','10.20','64.20'],['0.0000','0.00','8.50','62.50']])(
    'keeps the fixed rate %s and exact credit after a 10 percent goods discount',async(rate,tax,gross,due)=>{
      shipping={...port,tax_rate_percent:rate};
      const preview=await repoPreviewFacture({...input,global_discount_percent:'10.0000'});
      expect(preview.totals.global_discount_amount).toBe('5.00');
      expect(preview.due_dates[0].amount).toBe(due);
      const lines=preview.lines.map(line=>({id:line.source_line_id,quantity:line.quantity,net:line.total_ex_tax,
        gross:line.total_incl_tax,tax:line.tax_amount,fixed:line.rule_code==='SHIPPING_ONCE_PER_ORDER',rate:line.tax_rate_percent,
        discount:line.discount_percent,creditedQuantity:'0.000',creditedNet:'0.00',creditedTax:'0.00',creditedGross:'0.00'}));
      const budgets=originalInvoiceCreditBudgets({snapshot:preview,lines,net:preview.totals.total_ex_tax,tax:preview.totals.total_tax,gross:due});
      expect(originalInvoiceLineCredit(lines[2],budgets.get('shipping:10')!,'1.000')).toEqual({net:'8.50',tax,gross});
      expect(budgets.get('line1')?.gross).toBe(2160n);
      expect(budgets.get('line2')?.gross).toBe(3240n);
    });
});
