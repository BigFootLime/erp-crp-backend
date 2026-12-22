import {describe,it,expect} from "vitest";
import {cutShortfallWithinTolerance,assertOperationQuantityCeiling,evaluateOperationReadiness,type OperationReadinessFacts} from "./operation-readiness";
const base:OperationReadinessFacts={id:"cut",label:"Découpe",phase:10,status:"TODO",targetQuantity:100,processedQuantity:0,dossierComplete:true,executionStatus:"BROUILLON",planned:true,machineBlocked:false,preparationMissing:false,programRequired:false,programReady:false,qualityBlocked:false,componentsMissing:false,materials:[{label:"Bruts",availableBlanks:60,allowPartial:true,blockers:[]}],predecessors:[]};
describe("Tolérance après découpe réelle",()=>{
  it.each([[42, true], [39, true], [38, false], [0, false], [43, false]] as const)("43 demandés, %i bons débités", (good, expected) => {
    expect(cutShortfallWithinTolerance(43, good)).toBe(expected);
  });
  it("ne crédite ni brut manquant ni quantité supplémentaire",()=>{
    const result=evaluateOperationReadiness({...base,status:"RUNNING",targetQuantity:43,processedQuantity:42,
      materials:[{label:"Barre",availableBlanks:42,allowPartial:false,shortfallAccepted:true,blockers:[]}]});
    expect(result.declarableQuantity).toBe(0);
    expect(result.blockers).toEqual([expect.objectContaining({code:"QUANTITY_COMPLETE",target:"operations"})]);
    expect(evaluateOperationReadiness({...base,targetQuantity:43,materials:[{label:"Barre",availableBlanks:42,allowPartial:false,blockers:[]}]}).blockers.map(b=>b.code)).toContain("FULL_MATERIAL_REQUIRED");
  });
});
describe("autorisation par opération et quantité",()=>{
  it("attend la séparation avant la finition et borne chaque côté aux paires conformes", () => {
    const finishing = { ...base, materials: [] };
    const split = { commonNumber: "OF-PAIRE-RECETTE", routeMatches: true, waiting: true, quantityCeiling: 0 };
    expect(evaluateOperationReadiness({ ...finishing, symmetricSplit: split })).toMatchObject({
      canStart: false, availableQuantity: 0,
      blockers: [expect.objectContaining({ code: "SYMMETRIC_SPLIT_WAITING" })],
    });
    const released = {
      ...finishing, targetQuantity: 90,
      symmetricSplit: { ...split, waiting: false, quantityCeiling: 90 },
    };
    expect(evaluateOperationReadiness(released)).toMatchObject({
      canStart: true, remainingQuantity: 90, availableQuantity: 90, declarableQuantity: 90,
    });
    expect(evaluateOperationReadiness({ ...released, status: "DONE", processedQuantity: 90 }))
      .toMatchObject({ canStart: false, remainingQuantity: 0, availableQuantity: 0, declarableQuantity: 0 });
    expect(evaluateOperationReadiness({ ...finishing, symmetricSplit: { ...split, waiting: false, routeMatches: false, quantityCeiling: 90 } }))
      .toMatchObject({ canStart: false, availableQuantity: 0,
        blockers: [expect.objectContaining({ code: "SYMMETRIC_SPLIT_ROUTE_CHANGED" })] });
  });
  it('conserve la cible de 50 et limite le cumul réel à 55 pièces physiquement disponibles',()=>{
    const running={...base,status:'RUNNING',executionStatus:'EN_COURS',targetQuantity:50,materials:[]};
    expect(evaluateOperationReadiness(running)).toMatchObject({remainingQuantity:50,availableQuantity:50,declarableQuantity:55});
    const afterOne={...running,processedQuantity:1};
    expect(evaluateOperationReadiness(afterOne).declarableQuantity).toBe(54);
    expect(evaluateOperationReadiness({...running,processedQuantity:50})).toMatchObject({remainingQuantity:0,declarableQuantity:5,canStart:true});
    expect(evaluateOperationReadiness({...running,processedQuantity:55})).toMatchObject({declarableQuantity:0,canStart:false});
    expect(evaluateOperationReadiness({...running,targetQuantity:5}).declarableQuantity).toBe(5);
    expect(evaluateOperationReadiness({...running,materials:[{...base.materials[0],availableBlanks:51}]}).declarableQuantity).toBe(51);
    expect(evaluateOperationReadiness({...running,componentCeiling:50}).declarableQuantity).toBe(50);
    expect(evaluateOperationReadiness({...running,predecessors:[{id:'p',label:'Découpe',done:false,good:1,transferred:0,partial:true,minimum:1}]}).declarableQuantity).toBe(1);
  });
  it('attend la confirmation du planning sans lever le manque matière après validation',()=>{
    const pending=evaluateOperationReadiness({...base,planningConfirmationRequired:true});
    expect(pending).toMatchObject({canStart:false,blockers:[expect.objectContaining({code:'PLANNING_CONFIRMATION_REQUIRED'})]});
    expect(evaluateOperationReadiness({...base,planningConfirmationRequired:true,executionStatus:'PLANIFIE'}).canStart).toBe(true);
    expect(evaluateOperationReadiness({...base,executionStatus:'PLANIFIE',materials:[],wholeOfMaterialBlockers:['Bruts manquants']}))
      .toMatchObject({canStart:false,blockers:[expect.objectContaining({code:'OF_FULL_MATERIAL_REQUIRED'})]});
  });
  it('un retour complet exige encore le transfert physique explicite',()=>expect(evaluateOperationReadiness({...base,materials:[],predecessors:[{id:'external',label:'Traitement',good:100,done:true,transferred:0,partial:false,minimum:1,requireTransfer:true}]}).canStart).toBe(false));
  it('40 retours transférés autorisent exactement 40 pièces si la gamme permet le partiel',()=>expect(evaluateOperationReadiness({...base,materials:[],predecessors:[{id:'external',label:'Traitement',good:40,done:false,transferred:40,partial:true,minimum:20,requireTransfer:true}]})).toMatchObject({canStart:true,availableQuantity:40}));
  it('40 retours libérés autorisent un passage partiel même sans ancien réglage de gamme',()=>expect(evaluateOperationReadiness({...base,materials:[],predecessors:[{id:'external',label:'Traitement',good:100,done:true,transferred:40,partial:false,minimum:1,requireTransfer:true}]})).toMatchObject({canStart:true,availableQuantity:40,warnings:[expect.objectContaining({code:'PREDECESSOR_PARTIAL:external'})]}));
  it("permet 60 sur 100 à la découpe sans exiger le programme d’usinage",()=>expect(evaluateOperationReadiness(base)).toMatchObject({canStart:true,availableQuantity:60,partial:true}));
  it("bloque le débit partiel si la gamme exige toute la matière",()=>expect(evaluateOperationReadiness({...base,materials:[{...base.materials[0],allowPartial:false}]}).canStart).toBe(false));
  it("retire du plafond les quantités déjà traitées",()=>expect(evaluateOperationReadiness({...base,processedQuantity:20})).toMatchObject({availableQuantity:40,remainingQuantity:80}));
  it("refuse une réserve mise en quarantaine après affectation",()=>expect(evaluateOperationReadiness({...base,materials:[{...base.materials[0],blockers:["Lot en quarantaine"]}]}).canStart).toBe(false));
  it("exige le programme uniquement pour l’opération concernée",()=>expect(evaluateOperationReadiness({...base,programRequired:true}).blockers).toContainEqual(expect.objectContaining({code:"PROGRAM_REQUIRED"})));
  it('explique la fiche manquante avant un démarrage, même avec un dossier complet',()=>expect(evaluateOperationReadiness({...base,inspectionMissing:true})).toMatchObject({canStart:false,blockers:[expect.objectContaining({code:'INSPECTION_REQUIRED',target:'qualite'})]}));
  it('refuse un montage dont la nomenclature ou les composants ne sont pas prêts',()=>expect(evaluateOperationReadiness({...base,materials:[],componentsMissing:true})).toMatchObject({canStart:false,blockers:[expect.objectContaining({code:'COMPONENTS_MISSING'})]}));
  it("signale la phase précédente en cours sans bloquer les 20 pièces disponibles",()=>expect(evaluateOperationReadiness({...base,materials:[],predecessors:[{id:"cut",label:"Découpe",good:20,done:false,transferred:0,partial:true,minimum:1}]})).toMatchObject({canStart:true,availableQuantity:20,warnings:[expect.objectContaining({code:'PREDECESSOR_PARTIAL:cut'})]}));
  it("retranche l’avancement de la quantité bonne disponible en amont",()=>expect(evaluateOperationReadiness({...base,processedQuantity:5,materials:[],predecessors:[{id:"cut",label:"Découpe",good:30,done:false,transferred:20,partial:true,minimum:1}]})).toMatchObject({canStart:true,availableQuantity:25}));
  it("annonce le reste déclarable de la phase, même après un premier passage partiel", () => {
    const amont = { id: "p", label: "Fraisage", done: false, good: 1, transferred: 0, partial: false, minimum: 1 };
    const facts = { ...base, materials: [], predecessors: [{ ...amont, id: "autre", good: 7 }, amont] };
    expect(evaluateOperationReadiness(facts).warnings[0]?.message).toContain("Une pièce disponible");
    const result = evaluateOperationReadiness({ ...facts, processedQuantity: 1 });
    expect(result).toMatchObject({ canStart: true, availableQuantity: 0, declarableQuantity: 0 });
    expect(result.warnings).toHaveLength(2);
    for (const warning of result.warnings) expect(warning.message).toContain("Aucune pièce supplémentaire");
  });
  it('permet le réglage avec une alerte mais aucune déclaration sans pièce disponible',()=>{
    const readiness=evaluateOperationReadiness({...base,materials:[],predecessors:[{id:'cut',label:'Découpe',good:0,done:false,transferred:0,partial:false,minimum:100}]});
    expect(readiness).toMatchObject({canStart:true,availableQuantity:0,warnings:[expect.objectContaining({code:'PREDECESSOR_PARTIAL:cut'})]});
    expect(()=>assertOperationQuantityCeiling({executionStatus:'EN_COURS',operationStatus:'RUNNING',available:readiness.availableQuantity,consumedAvailable:null,good:1,scrap:0,pending:0,rework:0})).toThrow('dépasse');
  });
  it("64 bonnes sur 65 après un rebut déclaré passent sans confirmation et sans créer la 65e pièce",()=>{
    const phase={id:"mill",label:"Fraisage",done:true,good:64,transferred:0,partial:false,minimum:65};
    const result=(accountedForByScrap:boolean)=>evaluateOperationReadiness({...base,targetQuantity:65,materials:[],
      predecessors:[{...phase,accountedForByScrap}]});
    expect(result(true)).toMatchObject({canStart:true,availableQuantity:64,declarableQuantity:64,warnings:[]});
    expect(result(false)).toMatchObject({canStart:true,availableQuantity:64,declarableQuantity:64,warnings:[]});
  });

  it.each([[65,64],[65,59],[10,9],[9,8],[2,1],[100,90]])("réglage sur %i, disponibilité réelle %i sans confirmation", (targetQuantity,good)=>{
    const phase={id:"mill",label:"Fraisage",done:true,good,transferred:0,partial:false,minimum:targetQuantity};
    const result=evaluateOperationReadiness({...base,targetQuantity,materials:[],predecessors:[phase]});
    expect(result).toMatchObject({canStart:true,availableQuantity:good,declarableQuantity:good,partial:true,warnings:[]});
    expect(()=>assertOperationQuantityCeiling({executionStatus:"EN_COURS",operationStatus:"RUNNING",available:result.availableQuantity,
      consumedAvailable:null,good:good+1,scrap:0,pending:0,rework:0})).toThrow("dépasse");
  });
  it.each([[65,58],[11,9],[10,8],[1,0],[100,89]])("signale le manque au-delà du seuil sur %i, disponible %i", (targetQuantity,good)=>{
    const phase={id:"mill",label:"Fraisage",done:true,good,transferred:0,partial:false,minimum:targetQuantity};
    expect(evaluateOperationReadiness({...base,targetQuantity,materials:[],predecessors:[phase]}))
      .toMatchObject({availableQuantity:good,warnings:[expect.objectContaining({code:"PREDECESSOR_PARTIAL:mill"})]});
  });
  it("maintient les avertissements de phase en cours, de transfert et les blocages qualité",()=>{
    const phase={id:"mill",label:"Fraisage",done:true,good:64,transferred:64,partial:false,minimum:65};
    for(const facts of [{...phase,done:false},{...phase,requireTransfer:true},{...phase,requireTransfer:"conversion" as const}]) {
      const result=evaluateOperationReadiness({...base,targetQuantity:65,materials:[],predecessors:[facts]});
      expect(result.warnings).toMatchObject([{code:"PREDECESSOR_PARTIAL:mill"}]);
    }
    expect(evaluateOperationReadiness({...base,targetQuantity:65,materials:[],predecessors:[phase],qualityBlocked:true}).canStart).toBe(false);
  });
  it("conserve le manque de pièces après une opération achevée avec rebut",()=>expect(evaluateOperationReadiness({...base,materials:[],predecessors:[{id:"cut",label:"Découpe",good:90,done:true,transferred:0,partial:false,minimum:100}]})).toMatchObject({availableQuantity:90,partial:true}));
  it.each(["ANNULE","CLOTURE","TERMINE"])("refuse le démarrage de l’OF %s",executionStatus=>expect(evaluateOperationReadiness({...base,executionStatus}).canStart).toBe(false));
  it("refuse le dossier à revalider et une simple simulation",()=>expect(evaluateOperationReadiness({...base,dossierComplete:false,planned:false}).blockers.map(b=>b.code)).toEqual(expect.arrayContaining(["DOSSIER_INCOMPLETE","OPERATION_NOT_PLANNED"])));
});

describe('déclaration des quantités effectivement autorisées',()=>{
  const facts={executionStatus:'EN_COURS',operationStatus:'RUNNING',available:60,consumedAvailable:20,good:18,scrap:2,pending:0,rework:0};
  it('permet 18 bonnes et 2 rebuts issus du débit de 20 bruts',()=>expect(()=>assertOperationQuantityCeiling(facts)).not.toThrow());
  it('exige le débit effectif même si 60 bruts sont réservés',()=>expect(()=>assertOperationQuantityCeiling({...facts,good:21,scrap:0})).toThrow('Déclarez le débit'));
  it('compte les pièces en attente de contrôle et de reprise dans le plafond',()=>expect(()=>assertOperationQuantityCeiling({...facts,consumedAvailable:60,good:55,pending:3,rework:3,scrap:0})).toThrow('dépasse'));
  it('refuse une déclaration faite avant le démarrage réel',()=>expect(()=>assertOperationQuantityCeiling({...facts,executionStatus:'BROUILLON'})).toThrow('Démarrez'));
  it('permet la fin sans nouveau delta après déclaration de tout le lot',()=>expect(()=>assertOperationQuantityCeiling({...facts,available:0,consumedAvailable:0,good:0,scrap:0})).not.toThrow());
  it('le fraisage ne consomme pas une seconde fois la matière de la découpe',()=>expect(()=>assertOperationQuantityCeiling({...facts,consumedAvailable:null,available:20})).not.toThrow());
});

describe("Lancement des bruts utilisables",()=>{
  it("permet le débit disponible mais jamais le manque",()=>{
    const result=evaluateOperationReadiness({...base,permitCoveredBlanks:true,materials:[{...base.materials[0],allowPartial:false}]})
    expect(result).toMatchObject({canStart:true,partial:true,availableQuantity:60,declarableQuantity:60})
    expect(evaluateOperationReadiness({...base,permitCoveredBlanks:true,materials:[{...base.materials[0],availableBlanks:0}]}).canStart).toBe(false)
    expect(evaluateOperationReadiness({...base,permitCoveredBlanks:true,materials:[{...base.materials[0],blockers:["Certificat absent"]}]}).canStart).toBe(false)
    expect(evaluateOperationReadiness({...base,permitCoveredBlanks:true,wholeOfMaterialBlockers:["Origine interdite"]}).canStart).toBe(false)
  })
})

describe("Règle de découpe et unité du manque", () => {
  it.each([
    ["PENDING", "Confirmez la règle de débit"],
    ["PIECES", "3 sur 10 pièces nécessaires"],
    [undefined, "3 sur 10 bruts nécessaires"],
  ] as const)("exprime les contraintes dans la bonne unité (%s)", (quantityUnit, expected) => {
    const result = evaluateOperationReadiness({
      ...base, targetQuantity: 10,
      materials: [{ label: "Barre", quantityUnit, availableBlanks: 3, allowPartial: false, blockers: [] }],
    });
    const error = result.blockers.find(({code}) => code === "FULL_MATERIAL_REQUIRED");
    expect(error?.message).toContain(expected);
    if (quantityUnit === "PENDING") expect(error?.message).not.toContain("10");
    expect(result.canStart).toBe(false);
  });
});
