import {beforeEach,describe,expect,it,vi} from 'vitest';
import {materialOriginQueryFixture} from '../../../__tests__/fixtures/material-origin-queries.fixture';
const m=vi.hoisted(()=>({reserve:vi.fn(),audit:vi.fn(),customer:vi.fn()}));
vi.mock('../../stock/repository/stock-reservation.repository',()=>({repoCreateStockReservation:m.reserve}));
vi.mock('./production-preparation.repository',()=>({preparationAudit:m.audit}));
vi.mock('./customer-material-receipts.repository',()=>({transferCustomerMaterialReceiptTx:m.customer}));
import {transferMaterialReceiptTx} from './of-material-receipts.repository';
beforeEach(()=>{vi.clearAllMocks();m.reserve.mockResolvedValue({reservation:{id:'reservation'}})});
function fixture(start:number,qty:number,offset:number,assigned:number,here=0,statut="BROUILLON"){
  const tx={query:vi.fn(async(sql:string,params:unknown[]=[])=>{
    if(sql.startsWith("SELECT statut FROM public.ordres_fabrication"))return {rows:[{statut}]};
    const policy=materialOriginQueryFixture(sql,params,{need:20});if(policy)return policy;
    if(sql.includes('receipt_start'))return {rows:[{line_id:'line',qty,receipt_start:start,movement_status:'POSTED',article_id:'article',lot_id:'lot',unite:'m',dst_magasin_id:'store',dst_emplacement_id:1}]};
    if(sql.includes('FOR UPDATE OF b'))return {rows:[{id:'allocation',material_need_id:'need',of_id:20,article_id:'article',unit:'m',assigned,receipt_offset:offset,transferred:here}]};
    if(sql.includes('sum(r.qty_reserved)'))return {rows:[{qty:here}]};
    return {rows:[]};
  })};return tx;
}
describe('posting future allocations after prior receipts',()=>{
  it.each(["ANNULE","TERMINE","CLOTURE"])("keeps the supplier receipt in free stock when the OF is %s",async statut=>{
    const tx=fixture(20,30,20,30,0,statut);
    const audit={user_id:1} as never;
    expect(await transferMaterialReceiptTx(tx as never,'receipt',audit)).toEqual([]);
    expect(m.reserve).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith(tx,audit,20,'production.of.material.receipt_of_closed',
      {receiptId:'receipt',purchaseNeedId:'allocation',lotId:'lot',quantity:30,statut});
  });
  it("rejects an explicit bar assignment to a cancelled OF",async()=>{
    const tx=fixture(20,30,20,30,0,"ANNULE");
    const selected={purchaseNeedId:'allocation',ofId:20,needId:'need',lotId:'lot',
      bars:[{barId:'bar',expectedVersion:1,quantityMm:30}]};
    await expect(transferMaterialReceiptTx(tx as never,'receipt',{user_id:1} as never,undefined,selected))
      .rejects.toMatchObject({code:'MATERIAL_OF_CLOSED'});
    expect(m.reserve).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
  it('assigns the full new receipt even when earlier unassigned material is quarantined',async()=>{
    const tx=fixture(20,30,20,30);const result=await transferMaterialReceiptTx(tx as never,'receipt',{user_id:1} as never);
    expect(result[0].quantity).toBe(30);expect(m.reserve.mock.calls[0][0].qty).toBe(30);
    expect(m.reserve.mock.calls[0][3]).toBe(tx);
  });
  it('leaves stock received before the promise unallocated',async()=>{
    expect(await transferMaterialReceiptTx(fixture(0,20,20,30) as never,'receipt',{user_id:1} as never)).toEqual([]);
    expect(m.reserve).not.toHaveBeenCalled();
  });
  it('does not reserve twice on replay',async()=>{
    expect(await transferMaterialReceiptTx(fixture(20,30,20,30,30) as never,'receipt',{user_id:1} as never)).toEqual([]);
    expect(m.reserve).not.toHaveBeenCalled();
  });
});
