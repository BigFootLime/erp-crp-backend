import {beforeEach,describe,expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({begin:vi.fn(),complete:vi.fn(),quality:vi.fn(),create:vi.fn(),post:vi.fn(),states:vi.fn(),assert:vi.fn(),tracked:vi.fn(),physicalExtra:vi.fn(),physicalOwner:vi.fn()}));
vi.mock('./stock.repository',()=>({beginStockCommand:m.begin,completeStockCommand:m.complete,repoCreateMovement:m.create,repoPostMovement:m.post,lockStockStates:m.states,assertStockConsumptionAllowed:m.assert,stockTargetKey:()=> 'source'}));
vi.mock('../../qualite/repository/quality-operational-gate.repository',()=>({assertOperationalLotQualityEligibility:m.quality}));
vi.mock('./material-bar-holds.repository',()=>({reservationHasPhysicalBarsTx:m.tracked}));
vi.mock('./material-bar-debit.repository',()=>({materialBarConsumptionExtra:m.physicalExtra,materialBarDebitPostingOwner:m.physicalOwner}));
import {consumeMaterialReservationTx} from './partial-reservation-consumption.repository';
const input={reservationId:'reservation',ofId:19,operationId:'cut',quantity:20,expectedVersion:4,idempotencyKey:'debit-20',reason:'Débit de 20 bruts'};
const audit={user_id:1} as never;
function client(){return {query:vi.fn(async(sql:string)=>{
  if(sql.startsWith('SELECT lot_id::text'))return {rows:[{lot_id:'lot'}]};
  if(sql.includes('FROM public.stock_reservations r'))return {rows:[{article_id:'article',lot_id:'lot',stock_batch_id:'batch',stock_level_id:'level',magasin_id:'magasin',emplacement_id:1,unit:'u',qty_reserved:60,qty_consumed:0,qty_prepared:0,row_version:4,status:'ACTIVE',unexpired:true}]};
  return {rows:[]};
})};}
beforeEach(()=>{
  vi.resetAllMocks();
  m.tracked.mockResolvedValue(false);
  m.begin.mockResolvedValue({key:'command',existing:null});m.quality.mockResolvedValue({});
  m.states.mockResolvedValue(new Map([['source',{}]]));
  m.create.mockResolvedValue({movement:{id:'movement'}});m.post.mockResolvedValue({movement:{id:'movement',status:'POSTED'}});
});
describe('orchestration du débit de réservation dans la transaction propriétaire',()=>{
  it('rejects a tracked bar consumption without the prepared physical plan before stock changes',async()=>{
    m.tracked.mockResolvedValue(true);const tx=client();
    await expect(consumeMaterialReservationTx(tx as never,input,audit)).rejects.toMatchObject({code:'MATERIAL_BAR_DEBIT_REQUIRED'});
    expect(m.create).not.toHaveBeenCalled();expect(tx.query.mock.calls.some(([sql])=>sql.startsWith('UPDATE'))).toBe(false);
  });
  it('extends only the discarded free length while retaining the hold on another bar',async()=>{
    m.tracked.mockResolvedValue(true);m.physicalExtra.mockReturnValue({extra:400,extraCut:0});m.states.mockResolvedValue(new Map([['source',{qty_reserved:250}]]));
    const tx={query:vi.fn(async(sql:string)=>({rows:sql.startsWith('SELECT lot_id::text')?[{lot_id:'lot'}]:sql.includes('FROM public.stock_reservations r')?
      [{article_id:'article',lot_id:'lot',stock_batch_id:'batch',stock_level_id:'level',magasin_id:'magasin',emplacement_id:1,unit:'mm',
        qty_reserved:200,qty_consumed:0,qty_prepared:0,row_version:4,status:'ACTIVE',unexpired:true}]:[]}))};
    const physicalBarDebit={reservationId:input.reservationId,quantityMm:500,extraMm:400,barIds:['bar']};
    const owner={kind:'DEBIT'};m.physicalOwner.mockReturnValue(owner);
    const result=await consumeMaterialReservationTx(tx as never,{...input,quantity:500,barDiscardAllowance:400,physicalBarDebit},audit);
    expect(result).toMatchObject({quantity:500,remaining:100,extendedQuantity:400,status:'ACTIVE'});
    expect(m.physicalExtra).toHaveBeenCalledWith(tx,physicalBarDebit,input.reservationId,500);
    expect(m.physicalOwner).toHaveBeenCalledWith(tx,physicalBarDebit,'movement');
    expect(m.post.mock.calls[0][6]).toBe(owner);
    expect(m.quality).toHaveBeenCalledWith(expect.objectContaining({qty:400,unit:'mm'}));
  });
  it('refuses a physical surplus if the locked batch no longer has free stock',async()=>{
    m.tracked.mockResolvedValue(true);m.physicalExtra.mockReturnValue({extra:3,extraCut:3});
    m.assert.mockImplementation((_state,action)=>{if(action.movement_type==='RESERVE')throw new Error('stock libre insuffisant');});
    const tx=client(),physicalBarDebit={reservationId:input.reservationId,quantityMm:63,extraMm:3,barIds:['bar']};
    await expect(consumeMaterialReservationTx(tx as never,{...input,quantity:63,physicalBarDebit},audit)).rejects.toThrow(/stock libre insuffisant/);
    expect(m.quality).toHaveBeenCalledWith(expect.objectContaining({qty:3,lotId:'lot'}));
    expect(tx.query.mock.calls.some(([sql])=>sql.startsWith('UPDATE'))).toBe(false);
    expect(m.create).not.toHaveBeenCalled();
  });
  it('retire uniquement 20 du stock réservé, publie la sortie et conserve 40',async()=>{
    const tx=client();
    await expect(consumeMaterialReservationTx(tx as never,input,audit)).resolves.toMatchObject({quantity:20,remaining:40,status:'ACTIVE',stockMovementId:'movement'});
    const changes=tx.query.mock.calls.filter(([sql])=>sql.startsWith('UPDATE public.stock_'));
    expect(changes).toHaveLength(3);
    expect(m.assert).toHaveBeenCalledWith({}, {movement_type:'UNRESERVE',qty:20});
    expect(m.post).toHaveBeenCalledWith('movement',{},audit,'command:post',tx,{reservationId:'reservation'},undefined);
    expect(m.quality).toHaveBeenCalledWith(expect.objectContaining({qty:0,lotId:'lot'}));
    expect(tx.query.mock.calls.some(([sql])=>/COMMIT|ROLLBACK/.test(sql))).toBe(false);
  });
  it('rejoue la preuve sans une nouvelle sortie ni une nouvelle déduction',async()=>{
    const result={reservationId:'reservation',stockMovementId:'movement',quantity:20,remaining:40,status:'ACTIVE'};
    m.begin.mockResolvedValue({existing:{result_payload:result}});
    const tx=client();await expect(consumeMaterialReservationTx(tx as never,input,audit)).resolves.toEqual(result);
    expect(tx.query).not.toHaveBeenCalled();expect(m.create).not.toHaveBeenCalled();expect(m.post).not.toHaveBeenCalled();
  });
  it('refuse avant toute modification si la réserve a changé',async()=>{
    const tx=client();await expect(consumeMaterialReservationTx(tx as never,{...input,expectedVersion:3},audit)).rejects.toMatchObject({code:'CONCURRENT_MODIFICATION'});
    expect(tx.query.mock.calls.some(([sql])=>sql.startsWith('UPDATE'))).toBe(false);expect(m.create).not.toHaveBeenCalled();
  });
  it('remonte un échec de comptabilisation à la transaction propriétaire sans enregistrer de succès',async()=>{
    m.post.mockRejectedValue(new Error('stock unavailable'));
    await expect(consumeMaterialReservationTx(client() as never,input,audit)).rejects.toThrow('stock unavailable');
    expect(m.complete).not.toHaveBeenCalled();
  });
});
