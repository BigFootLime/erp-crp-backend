import type { PoolClient } from "pg";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { receiveCustomerReturnTx } from "./customer-return.repository";
import { readCustomerReturns, creditDeliveryLinks } from "./customer-return-read.repository";

const mocks = vi.hoisted(() => ({ post:vi.fn(), create:vi.fn(), event:vi.fn(), connect:vi.fn(), query:vi.fn() }));
vi.mock("../../../config/database",()=>({default:{connect:mocks.connect,query:mocks.query}}));
vi.mock("../../../shared/realtime/realtime-outbox-transaction",()=>({withRealtimeOutboxTransaction:vi.fn()}));
vi.mock("../../../shared/codes/stock-lot-code.service",()=>({generateStockLotCode:vi.fn(async()=>"LOT-49")}));
vi.mock("../../stock/repository/stock-movement-core.repository",()=>({repoCreateMovement:mocks.create,repoPostMovement:mocks.post}));
vi.mock("./delivery-events.repository",()=>({insertEvent:mocks.event}));

const source={allocation_id:"a",line_id:"ln",lot_id:"old",lot_code:"LOT-20",article_id:"t87",remaining:2,unit:"u",
  movement_id:"issue",movement_line_id:"issue-line",category:"fabrique"};
const request={delivery_id:"bl",allocation_id:"a",quantity:2,key:"key",reason:"Refus du client"};
const audit={user_id:2} as never;
const data={...request,id:"ret",actor_id:2,lot_id:"new",lot_code:"LOT-49",movement_id:"receipt",movement_no:"SM-12"};

function fixture(options:{previous?:boolean;remaining?:number;locations?:number}={}){
  const statements:string[]=[];
  const tx={query:vi.fn(async (sql:string)=>{
    const text=sql.replace(/\s+/g," ").trim();
    statements.push(text);
    if(text.includes("r.idempotency_key=")) return {rows:options.previous?[data]:[]};
    if(text.includes("FROM public.bon_livraison WHERE")) return {rows:[{delivery_id:"bl",delivery_number:"BL-25",status:"SHIPPED",intercompany:false}]};
    if(text.includes("FOR UPDATE OF a")) return {rows:[{id:"issue"}]};
    if(text.includes("e.location_type='QUARANTINE'")) return {rows:Array(options.locations??1).fill({code:"Q",magasin_id:"m",emplacement_id:4})};
    if(text.startsWith("WITH previous"))return {rows:[{...source,remaining:options.remaining??2}]};
    if(text.includes("INSERT INTO public.lots")) return {rows:[{id:"new"}]};
    return {rows:[]};
  }),release:vi.fn()};
  return {tx:tx as unknown as PoolClient,statements};
}
describe("Retour et preuve dans une même transaction de stock",()=>{
  beforeEach(()=>{
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({movement:{id:"receipt"}});
    mocks.post.mockResolvedValue({movement:{id:"receipt",movement_no:"SM-12",status:"POSTED"}});
  });
  it("verrouille le BL avant le solde, poste une entrée isolée, journalise et conserve la généalogie", async()=>{
    const {tx,statements}=fixture();
    await expect(receiveCustomerReturnTx(tx,request,audit)).resolves.toMatchObject({replayed:false,lot_id:"new",movement_no:"SM-12"});
    const lock=statements.findIndex(s=>s.includes("FROM public.bon_livraison WHERE")&&s.includes("FOR UPDATE"));
    const sum=statements.findIndex(s=>s.startsWith("WITH previous"));
    expect(lock).toBeGreaterThan(0);
    expect(sum).toBeGreaterThan(lock);
    expect(statements[sum]).toContain("b.quantite-COALESCE(pl.qty,0)");
    expect(statements[sum]).toContain("ml.qty-COALESCE(pi.qty,0)");
    expect(statements[sum]).toContain("r.reversal_of_id=m.id");
    expect(statements[sum]).toContain("AND p.lot_tracking");
    expect(statements.some(s=>s.includes("'NEW','NEW','NEW','QUARANTAINE'"))).toBe(true);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({movement_type:"IN",source_document_id:"bl",reason_code:"CUSTOMER_RETURN",
      lines:[{article_id:"t87",lot_id:"new",qty:2,unite:"u",dst_magasin_id:"m",dst_emplacement_id:4}]}),audit,{client:tx,trusted_source_flow:true});
    expect(mocks.post).toHaveBeenCalledWith("receipt",{},audit,expect.stringMatching(/:post$/),tx);
    for(const table of ["delivery_customer_returns","stock_lot_event_log","stock_lot_genealogy_edges"])
      expect(statements.filter(s=>s.includes("INSERT INTO public."+table))).toHaveLength(1);
    expect(mocks.event).toHaveBeenCalledWith(tx,expect.objectContaining({bon_livraison_id:"bl",event_type:"CUSTOMER_RETURN_RECEIVED"}));
  });
  it("restitue la preuve sur réponse perdue même si le solde est épuisé",async()=>{
    const {tx,statements}=fixture({previous:true,remaining:0});
    await expect(receiveCustomerReturnTx(tx,request,audit)).resolves.toMatchObject({id:"ret",replayed:true});
    expect(statements).toHaveLength(2);
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it.each([{remaining:1},{locations:0},{locations:2}])("aucune mutation si prérequis perdu %j",async options=>{
    const {tx,statements}=fixture(options);
    await expect(receiveCustomerReturnTx(tx,request,audit)).rejects.toMatchObject({status:409});
    expect(statements.some(s=>s.includes("INSERT INTO"))).toBe(false);
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("fait échouer toute la transaction si l’entrée n’est pas comptabilisée",async()=>{
    mocks.post.mockResolvedValueOnce({movement:{status:"DRAFT"}});
    const {tx,statements}=fixture();
    await expect(receiveCustomerReturnTx(tx,request,audit)).rejects.toMatchObject({code:"CUSTOMER_RETURN_NOT_POSTED"});
    expect(mocks.event).not.toHaveBeenCalled();
    expect(statements.some(s=>s.includes("INSERT INTO public.delivery_customer_returns"))).toBe(false);
  });
  it("lit un instantané sans écriture ni réservation",async()=>{
    const {tx,statements}=fixture();
    mocks.connect.mockResolvedValueOnce(tx);
    await expect(readCustomerReturns("bl",true)).resolves.toMatchObject({can_receive:true,quarantine_code:"Q"});
    expect(statements[0]).toContain("READ ONLY");
    expect(statements.join(" ")).not.toMatch(/INSERT INTO|FOR UPDATE|FOR SHARE|stock_reservations/);
    expect(tx.release).toHaveBeenCalledOnce();
  });
  it("n’utilise que les liaisons consommées et non ambiguës de la facture du client",async()=>{
    mocks.query.mockResolvedValue({rows:[]});
    expect(await creditDeliveryLinks(13)).toEqual([]);
    const sql=mocks.query.mock.calls[0][0];
    for(const s of ["av.statut='ISSUED'","c.source_type='INVOICE_LINE'","src.source_type='DELIVERY_LINE'","bl.client_id=f.client_id","count(DISTINCT line.id)=1"])
      expect(sql).toContain(s);
  });
});
