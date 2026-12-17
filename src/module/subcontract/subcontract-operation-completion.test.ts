import { describe, it, expect } from 'vitest';
import { completedSubcontractEvidence } from './subcontract-operation-completion';
import type { SubcontractFlow } from './subcontract-flow.types';

function flow(quantity:number,id:string):SubcontractFlow {
  return {packageId:id,operationId:'operation',ofId:95,supplierId:'supplier',supplierName:'Fixture',orderId:'order',
    orderCode:'TEST',orderLineId:id,unit:'U',planned:quantity,issued:quantity,returned:quantity,custody:0,
    released:quantity,transferred:quantity,promisedDate:null,promiseSource:'ESTIMATE',
    departedAt:'2026-10-12T10:00:00Z',lastReturnAt:'2026-10-13T05:00:00Z',status:'CLOSED',version:'1',
    returns:[{id:'origin-'+id,packageId:id,operationId:'operation',receiptLineId:'receipt-'+id,receiptNumber:'TEST',
      lotId:'lot-'+id,lotCode:'TEST-'+id,quantity,returnedAt:'2026-10-13T05:00:00Z',released:quantity,
      transferred:quantity,transferable:0,blockers:[]}]};
}
describe('canonical external completion proof',()=>{
  it('finishes the20 population across18+2 without merging origins',()=>{
    const proof=completedSubcontractEvidence(20,[flow(18,'a'),flow(2,'b')]);
    expect(proof).toMatchObject({quantity:20,unit:'U',packageIds:['a','b']});
    expect(proof?.returns.map(r=>r.quantity)).toEqual([18,2]);
  });
  it.each(['SENT','CANCELLED'])('does not finish a%s dossier',status=>{
    expect(completedSubcontractEvidence(20,[flow(18,'a'),{...flow(2,'b'),status}])).toBeNull();
  });
  it('does not turn a completed partial batch into an entire operation',()=>{
    expect(completedSubcontractEvidence(20,[flow(18,'a')])).toBeNull();
  });
  it('only closes the 100-piece job after the last conforming piece',()=>{
    expect(completedSubcontractEvidence(100,[flow(99,'first')])).toBeNull();
    expect(completedSubcontractEvidence(100,[flow(99,'first'),flow(1,'last')])).toMatchObject({quantity:100});
    expect(completedSubcontractEvidence(63,[flow(63,'all')])).toMatchObject({quantity:63});
  });
  it('uses the posted stock output of a terminal operation as its single completion evidence',()=>{
    const a=flow(45,'a'),b=flow(55,'b');
    a.transferred=0; a.returns[0]={...a.returns[0],transferred:0,stockedAsOutput:45};
    expect(completedSubcontractEvidence(100,[a,b])).toBeNull();
    b.transferred=0; b.returns[0]={...b.returns[0],transferred:0,stockedAsOutput:55};
    expect(completedSubcontractEvidence(100,[a,b])?.returns.map(source=>source.stockedAsOutput)).toEqual([45,55]);
  });
  it.each(['issued','returned','released','transferred','custody'] as const)('checks%s independently',key=>{
    const b={...flow(2,'b'),[key]:key==='custody'?1:1};
    expect(completedSubcontractEvidence(20,[flow(18,'a'),b])).toBeNull();
  });
  it('does not infer a definitive loss from quality hold',()=>{
    const b=flow(2,'b');b.returns[0].released=1;b.released=1;
    expect(completedSubcontractEvidence(20,[flow(18,'a'),b])).toBeNull();
  });
  it('requires an actual receipt for every origin',()=>{
    const b=flow(2,'b');b.returns[0].receiptLineId=null;
    expect(completedSubcontractEvidence(20,[flow(18,'a'),b])).toBeNull();
  });
  it('preserves a newer quality blocker even on a historically closed dossier',()=>{
    const b=flow(2,'b');b.returns[0].blockers=['Quality hold'];
    expect(completedSubcontractEvidence(20,[flow(18,'a'),b])).toBeNull();
  });
  it.each(['MM','KG',''])('does not convert%s into piece counts',unit=>{
    expect(completedSubcontractEvidence(20,[flow(18,'a'),{...flow(2,'b'),unit}])).toBeNull();
  });
  it('refuses duplicate origins and excess transfers',()=>{
    const a=flow(10,'a');expect(completedSubcontractEvidence(20,[a,a])).toBeNull();
    a.returns[0].transferred=11;expect(completedSubcontractEvidence(10,[a])).toBeNull();
  });
  it.each([0,-1,NaN,Infinity])('rejects invalid target%s',target=>{
    expect(completedSubcontractEvidence(target,[flow(2,'b')])).toBeNull();
  });
});

describe('retour trié et isolement au contrôle',()=>{
  function sorted(good = 3) {
    const a=flow(4,'a');
    a.released=good;
    a.transferred=good;
    a.returns[0]={...a.returns[0], isolated:4-good, released:good, transferred:good};
    return a;
  }
  it('ne crédite que le libéré et conserve les deux provenances',()=>{
    expect(completedSubcontractEvidence(9,[sorted(),flow(5,'b')],true)).toMatchObject({
      quantity:8,receivedQuantity:9,isolatedQuantity:1,completionKind:'SORTED_RETURN_V1',
      returns:[{quantity:4,released:3,isolated:1},{quantity:5,released:5}],
    });
  });
  it('peut justifier une sortie nulle sans convertir les isolées en rebuts',()=>{
    expect(completedSubcontractEvidence(4,[sorted(0)],true)).toMatchObject({quantity:0,isolatedQuantity:4});
  });
  it('garde la phase ouverte après un retour trié ou accepté par dérogation',()=>{
    expect(completedSubcontractEvidence(4,[sorted()])).toBeNull();
    const derogation=flow(4,'a');
    derogation.returns[0].nonconformingInspection=true;
    expect(completedSubcontractEvidence(4,[derogation])).toBeNull();
  });
  it('vérifie la quantité réellement stockée si le traitement est terminal',()=>{
    const a=sorted();
    a.transferred=0; a.returns[0]={...a.returns[0],transferred:0,stockedAsOutput:3};
    expect(completedSubcontractEvidence(4,[a],true)).toMatchObject({quantity:3,isolatedQuantity:1});
    a.returns[0].stockedAsOutput=4;
    expect(completedSubcontractEvidence(4,[a],true)).toBeNull();
  });
  it.each([0,2,-1])('refuse un solde expliqué par %s pièce(s) isolée(s) au lieu d’une',isolated=>{
    const a=sorted();
    a.returns[0].isolated=isolated;
    expect(completedSubcontractEvidence(4,[a],true)).toBeNull();
  });
  it('refuse un transfert incomplet et une réserve qualité',()=>{
    const a=sorted();
    a.transferred=2; a.returns[0].transferred=2;
    expect(completedSubcontractEvidence(4,[a],true)).toBeNull();
    a.transferred=3; a.returns[0].transferred=3;
    a.returns[0].blockers.push('QUALITY_BLOCKED');
    expect(completedSubcontractEvidence(4,[a],true)).toBeNull();
  });
});
