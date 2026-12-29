import {beforeEach,expect,it,vi} from 'vitest';
import {materialOriginQueryFixture} from '../../../__tests__/fixtures/material-origin-queries.fixture';
const m=vi.hoisted(()=>({connect:vi.fn()}));
vi.mock('../../../config/database',()=>({default:{connect:m.connect}}));
vi.mock('./of-dossier.repository',()=>({materialWorkflowEnabled:async()=>true,readMaterialDossiersTx:async()=>()=>({version:'dossier',number:'OF-TEST',quantity:100,status:'COMPLETE',operations:[{id:'cut',label:'Découpe',phase:10}]})}));
vi.mock('./material-future-supply.repository',()=>({readFutureMaterialSupplyTx:async()=>[]}));
vi.mock('./customer-material-read.repository',()=>({readCustomerMaterialCallsByOrderTx:async()=>()=>[]}));
vi.mock('./material-debit-history.repository',()=>({readMaterialDebitsByOrderTx:async()=>()=>[]}));
vi.mock('./production-preparation.repository',()=>({preparationAudit:async()=>{}}));
import {readMaterialTx,configureOfMaterial} from './of-material.repository';
const requirements={grade:'6082',condition:'T651',ownerClientId:null,dimensions:{longueur_mm:85},certificates:[],manualChecks:[]};
const rule={form:'UNIT' as const,stockUnit:'u',unitsPerBlank:1,kerfPerBlank:0,yieldValidated:true};
let disposition='CARRY';
const tx={query:vi.fn(),release:vi.fn()};
beforeEach(()=>{vi.clearAllMocks();disposition='CARRY';m.connect.mockResolvedValue(tx);
  const base={article_id:'article',operation_id:'cut',unit:'u',supply_mode:'PURCHASE',requirements,debit_rule:rule,required_qty:100,specification_reviewed_at:'reviewed',technical_hash:'hash',row_version:1,designation:'Plat alu',supplier_id:'supplier',allow_partial:true,destination_id:null};
  tx.query.mockImplementation(async(sql:string,params:unknown[]=[])=>materialOriginQueryFixture(sql,params,{old:19,current:19},['material-lot'])??({rows:
    sql.includes('AS purchases')?[{revision:'new-revision',hash:'hash',frozen_operations:[{phase:10,type_operation:'DECOUPE'}],client_id:null,purchases:[{id:'new-source',article_id:'article',type_achat:'MATIERE',quantite:1,unite_prix:'u',fournisseur_id:'supplier',pu_achat:2}]}]:
    sql.startsWith('SELECT * FROM public.of_material_needs')?[{...base,id:'old',source_ref:'old-source',technical_version_id:'old-revision'},{...base,id:'current',source_ref:'new-source',technical_version_id:'new-revision'}]:
    sql.includes('FROM public.v_of_material_need_destinations')?[{source_need_id:'old',target_need_id:disposition==='CARRY'?'current':'old'},{source_need_id:'current',target_need_id:'current'}]:
    sql.includes('FROM public.of_material_revision_resolutions r')?[{id:'resolution',previous_need_id:'old',target_need_id:disposition==='CARRY'?'current':null,disposition}]:
    sql.includes('AS adjustment')?[{need_id:'old',adjustment:5}]:
    sql.includes('FROM public.stock_reservations r LEFT JOIN')?[{id:'reservation',material_need_id:'old',article_id:'article',qty_reserved:60,qty_consumed:25,status:'ACTIVE',unexpired:true}]:
    sql.startsWith('WITH allocations')?[{id:'allocation',material_need_id:'old',assigned:40,received:0,transferred:0,unite:'u'}]:
    sql.startsWith('SELECT a.id::text,a.code,a.unite')?[{id:'article',code:'ALU',unite:'u'}]:sql.startsWith('SELECT unite FROM public.articles')?[{unite:'u'}]:[]
  }));
});
it('reads original reservations, actual debit variance and promised purchases once under the new need',async()=>{
  const data=await readMaterialTx(tx as never,19);
  expect(data.previousNeeds).toHaveLength(0);expect(data.needs).toHaveLength(1);
  expect(data.needs[0]).toMatchObject({id:'current',required:105,reserved:35,consumed:25,expected:40,missing:5,consumptionAdjustment:5});
  expect(data.needs[0].reservations[0].material_need_id).toBe('old');
});
it('keeps explicitly separated historical commitments out of the new coverage',async()=>{
  disposition='KEEP_SEPARATE';const data=await readMaterialTx(tx as never,19);
  expect(data.previousNeeds).toHaveLength(0);expect(data.reconciliations[0].disposition).toBe('KEEP_SEPARATE');
  expect(data.needs[0]).toMatchObject({required:100,reserved:0,consumed:0,expected:0,missing:100});
});
it('refuses to rewrite the debit conversion after material has been consumed',async()=>{
  const current=await readMaterialTx(tx as never,19);
  await expect(configureOfMaterial(19,'new-source',{expectedVersion:current.version,idempotencyKey:'key',configuration:{operationId:'cut',requirements,supplyMode:'PURCHASE',debitRule:{...rule,unitsPerBlank:2},allowPartial:true,supplierId:'supplier',destinationId:null}},{user_id:1} as never)).rejects.toMatchObject({code:'MATERIAL_DEBIT_DEFINITION_FROZEN'});
  expect(tx.query.mock.calls.some(c=>c[0].startsWith('INSERT INTO public.of_material_needs'))).toBe(false);
  expect(tx.query).toHaveBeenCalledWith('ROLLBACK');
});
it('archives the covered configuration before creating a changed partial-lot policy',async()=>{
  const current=await readMaterialTx(tx as never,19);
  await configureOfMaterial(19,'new-source',{expectedVersion:current.version,idempotencyKey:'key',configuration:{operationId:'cut',requirements,supplyMode:'PURCHASE',debitRule:rule,allowPartial:false,supplierId:'supplier',destinationId:null}},{user_id:1} as never);
  const supersede=tx.query.mock.calls.findIndex(c=>c[0].startsWith('UPDATE public.of_material_needs SET superseded_at'));
  const insert=tx.query.mock.calls.findIndex(c=>c[0].startsWith('INSERT INTO public.of_material_needs'));
  expect(supersede).toBeGreaterThan(-1);expect(insert).toBeGreaterThan(supersede);
  expect(tx.query.mock.calls[supersede][1]).toEqual(['current',1]);
});
it('does not create another historical need for an unchanged JSONB configuration',async()=>{
  const current=await readMaterialTx(tx as never,19);
  await configureOfMaterial(19,'new-source',{expectedVersion:current.version,idempotencyKey:'key',configuration:{operationId:'cut',requirements:Object.fromEntries(Object.entries(requirements).reverse()) as typeof requirements,supplyMode:'PURCHASE',debitRule:rule,allowPartial:true,supplierId:'supplier',destinationId:null}},{user_id:1} as never);
  expect(tx.query.mock.calls.some(c=>c[0].startsWith('UPDATE public.of_material_needs SET superseded_at'))).toBe(false);
});

it('prévisualise le brut et la phase de la PT avant la création des opérations OF',async()=>{
  tx.query.mockImplementation(async(sql:string,params:unknown[]=[])=>materialOriginQueryFixture(sql,params,{current:19},[])??({rows:
    sql.includes('AS purchases')?[{revision:'draft-version',hash:null,client_id:null,purchases:[
      {id:'source',article_id:'article',type_achat:'MATIERE',quantite:1,unite_prix:'u',gamme_operation_id:'source-cut',fournisseur_id:null}
    ]}]:sql.includes('FROM public.pieces_techniques_operations p')?[{id:'source-cut',phase:10,label:'Débit',sourceId:'source-cut',type_operation:'DECOUPE'}]:
    sql.startsWith('SELECT a.id::text,a.code,a.unite')?[{id:'article',code:'ALU',unite:'u',grade:'7075'}]:[]
  }));
  const data=await readMaterialTx(tx as never,19,true);
  expect(data.cuttingOperationIds).toEqual(['source-cut']);
  expect(data.needs[0]).toMatchObject({id:null,operationId:'source-cut',operationLabel:'Débit',unit:'u',required:100,purchaseMissing:100,
    reviewed:false,debitRule:{form:'UNIT'},requirements:{grade:'7075'}});
});

it.each([false, 'launch-quantity'] as const)('rattache la seule découpe figée même sans rattachement PT (aperçu %s)',async preview=>{
  const original=tx.query.getMockImplementation()!;
  tx.query.mockImplementation(async(sql:string,params:unknown[]=[])=>sql.startsWith('SELECT * FROM public.of_material_needs')
    ? {rows:[]} : original(sql,params));
  const data=await readMaterialTx(tx as never,19,preview);
  expect(data.cuttingOperationIds).toEqual(['cut']);
  expect(data.needs[0]).toMatchObject({operationId:'cut',reviewed:false,configurationProposal:{operationId:'cut'}});
});

it('distingue le brut déjà découpé du débit de barre sur une phase de tournage',async()=>{
  const original=tx.query.getMockImplementation()!;
  tx.query.mockImplementation(async(sql:string,params:unknown[]=[])=>{
    if(sql.startsWith('SELECT * FROM public.of_material_needs'))return {rows:[]};
    const result=await original(sql,params);
    if(sql.includes('AS purchases'))result.rows[0].frozen_operations=[{phase:10,type_operation:'TOURNAGE'}];
    return result;
  });
  const data=await readMaterialTx(tx as never,19);
  expect(data.cuttingOperationIds).toEqual([]);
  expect(data.needs[0]).toMatchObject({precutOperationId:'cut',configurationProposal:{operationId:'cut',debitRule:{form:'UNIT'}}});
  await expect(configureOfMaterial(19,'new-source',{expectedVersion:data.version,idempotencyKey:'key',
    configuration:{operationId:'cut',requirements,supplyMode:'PURCHASE',debitRule:{...rule,kerfPerBlank:1},allowPartial:false,supplierId:null,destinationId:null}},
    {user_id:1} as never)).rejects.toMatchObject({code:'MATERIAL_CUTTING_OPERATION_REQUIRED'});
  expect(tx.query.mock.calls.some(c=>c[0].startsWith('INSERT INTO public.of_material_needs'))).toBe(false);
});

it.each(['TOURNAGE',null])('refuse le débit d’une barre sur une phase nommée Découpe de type %s',async kind=>{
  const original=tx.query.getMockImplementation()!;
  tx.query.mockImplementation(async(sql:string,params:unknown[]=[])=>{
    if(sql.startsWith('SELECT * FROM public.of_material_needs'))return {rows:[]};
    const result=await original(sql,params);
    if(sql.includes('AS purchases'))result.rows[0].frozen_operations=[{phase:10,type_operation:kind}];
    if(sql.startsWith('SELECT a.id::text,a.code,a.unite'))result.rows[0].source_bar_length_mm=6000;
    return result;
  });
  const data=await readMaterialTx(tx as never,19);
  expect(data.cuttingOperationIds).toEqual([]);
  expect(data.needs[0].configurationProposal.operationId).toBeNull();
  await expect(configureOfMaterial(19,'new-source',{expectedVersion:data.version,idempotencyKey:'key',
    configuration:{operationId:'cut',requirements,supplyMode:'PURCHASE',debitRule:rule,allowPartial:false,supplierId:null,destinationId:null}},
    {user_id:1} as never)).rejects.toMatchObject({code:'MATERIAL_CUTTING_OPERATION_REQUIRED'});
  expect(tx.query.mock.calls.some(c=>c[0].startsWith('INSERT INTO public.of_material_needs'))).toBe(false);
});
