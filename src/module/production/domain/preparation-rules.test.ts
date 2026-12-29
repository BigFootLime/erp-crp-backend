import { describe, expect, it } from "vitest";
import {
  evaluatePreparation,
  materialDecisionMode,
  isPreparationReady,
  preparationWarnings,
  programmingDecisionDefined,
  preparationRulesVersion,
  PREPARATION_RULES_VERSION,
  planningUrgency,
  preparationOperationIssues,
  sourceHash,
  type PreparationFacts,
} from "./preparation-rules";

describe("preparation policy lifecycle", () => {
  const draft = { statut: "BROUILLON", preparation_rules_version: 1, technical_snapshot_sha256: null };
  it("reviews an unfrozen legacy draft with current rubrics and visible optional warnings", () => {
    const version = preparationRulesVersion(draft);
    const facts = { ...complete(), sheet_current: false, stock_review_current: false,
      quality_plan_id: null, quality_characteristic_count: 0 };
    const items = evaluatePreparation(facts, version);
    expect(version).toBe(PREPARATION_RULES_VERSION);
    expect(isPreparationReady(items)).toBe(false);
    expect(items.find(item => item.key === "stock_compatibility")).toMatchObject({
      label: "Quantité à fabriquer", required: true, status: "MISSING", scope: "OF",
    });
    expect(preparationWarnings(items).map(item => item.key)).toEqual(["quality", "self_inspection"]);
    expect(isPreparationReady(evaluatePreparation({ ...facts, stock_review_current: true }, version))).toBe(true);
    expect(draft.preparation_rules_version).toBe(1);
  });
  it.each(["BROUILLON", "PLANIFIE", "EN_COURS", "TERMINE"])("retains approved policy and evidence for a frozen %s", statut => {
    const version = preparationRulesVersion({ ...draft, statut, technical_snapshot_sha256: "frozen-proof" });
    const items = evaluatePreparation({ ...complete(), sheet_current: false }, version);
    expect(version).toBe(1);
    expect(isPreparationReady(items)).toBe(false);
    expect(items.find(item => item.key === "self_inspection")?.required).toBe(true);
  });
  it.each(["PLANIFIE", "EN_COURS", "EN_PAUSE", "TERMINE", "ANNULE"])("does not retroactively change an unfrozen historical %s", statut => {
    expect(preparationRulesVersion({ ...draft, statut })).toBe(1);
  });
  it("uses the default only for an unversioned order and never downgrades a newer policy", () => {
    expect(preparationRulesVersion({ ...draft, preparation_rules_version: null })).toBe(PREPARATION_RULES_VERSION);
    expect(preparationRulesVersion({ ...draft, preparation_rules_version: 6 })).toBe(6);
    expect(preparationRulesVersion({ ...draft, preparation_rules_version: null, technical_snapshot_sha256: "frozen" })).toBe(4);
    expect(preparationRulesVersion({ ...draft, preparation_rules_version: null, statut: "EN_COURS" })).toBe(4);
  });
});

describe("programming choices frozen before planning", () => {
  it.each([
    undefined,
    { mode: "NONE" as const },
    { mode: "NONE" as const, reason: "  " },
    { mode: "EXISTING" as const, reference: " " },
    { mode: "TASK" as const, task_id: "task", estimated_hours: 0 },
    { mode: "TASK" as const, task_id: " ", estimated_hours: 1 },
    { mode: "TASK" as const, task_id: "task", estimated_hours: Infinity },
  ])("allows completing an unfinished choice without rewriting the frozen definition", (decision) => {
    expect(programmingDecisionDefined(decision)).toBe(false);
  });
  it.each([
    { mode: "NONE" as const, reason: "Travail manuel" },
    { mode: "EXISTING" as const, reference: "  CN-42  " },
    { mode: "TASK" as const, task_id: "task", estimated_hours: 0.5 },
  ])("protects an already defined programming choice", (decision) => {
    expect(programmingDecisionDefined(decision)).toBe(true);
  });
});

describe("operation-specific preparation evidence", () => {
  const manual = { designation: "Contrôle final", type_operation: "CONTROLE", cf_id: null, machine_family_code: null, tp: 0.1, tf_unit: 0.02 };
  it.each(["CONTROLE", "DECOUPE", "ASSEMBLAGE", "LAVAGE", "EMBALLAGE", "AUTRE"])("does not invent a CNC family for %s", (type_operation) => {
    expect(preparationOperationIssues({ ...manual, type_operation })).toEqual([]);
  });
  it.each(["FRAISAGE", "TOURNAGE", "REPRISE", null])("requires CNC qualification for %s", (type_operation) => {
    expect(preparationOperationIssues({ ...manual, type_operation })).toEqual(["Centre de frais manquant", "Famille machine manquante"]);
  });
  it("keeps unknown external lead time distinct from productive machine time", () => {
    expect(preparationOperationIssues({ ...manual, type_operation: "SOUS_TRAITANCE", tp: 0, tf_unit: 0 })).toEqual([]);
    expect(preparationOperationIssues({ ...manual, tp: 0, tf_unit: 0 })).toContain("Temps de préparation ou de fabrication requis");
  });
  it.each([-1, NaN, Infinity])("rejects invalid observed route times %s", (tp) => {
    expect(preparationOperationIssues({ ...manual, tp })).toContain("Temps invalide");
  });
});
function complete(): PreparationFacts {
  return {
    version_id: "v2",
    version_status: "APPLICABLE",
    version_current: true,
    manufacturing_mode: "SIMPLE",
    decisions: {
      treatment: { mode: "NOT_REQUIRED", reason: "Pièce brute" },
      subcontract: { mode: "NOT_REQUIRED", reason: "Fabrication interne" },
      programming: { mode: "NONE", reason: "Travail manuel" },
    },
    purchases: [
      {
        id: "mp",
        type_achat: "MATIERE",
        article_id: "a",
        designation: "Aluminium 6082",
        quantite: 1,
        unite_prix: "KG",
        fournisseur_id: null,
        piece_technique_version_id: "v2",
      },
    ],
    client_plan_count: 1,
    manufacturing_plan_count: 0,
    required_documents_missing: 0,
    routing_count: 2,
    invalid_operations: 0,
    component_count: 0,
    invalid_components: 0,
    quality_plan_id: "q2",
    quality_characteristic_count: 3,
    programming_task_valid: false,
    stock_review_current: true,
    sheet_current: true,
  };
}
describe("Source-backed production preparation", () => {
  it("preserves version-1 required sections and the historical material exemption", () => {
    const f = complete();
    f.purchases=[];
    f.decisions.material={mode:'NOT_REQUIRED',reason:'Brut client déjà couvert'};
    expect(isPreparationReady(evaluatePreparation(f,1))).toBe(true);
    expect(isPreparationReady(evaluatePreparation(f,2))).toBe(false);
    f.sheet_current=false;
    expect(evaluatePreparation(f,1).find(item=>item.key==='self_inspection')?.required).toBe(true);
    expect(isPreparationReady(evaluatePreparation(f,1))).toBe(false);
    expect(evaluatePreparation({...complete(),decisions:{...complete().decisions,manufacturing_plan_required:true}},1)
      .find(item=>item.key==='manufacturing_plan')?.required).toBe(true);
  });
  it("accepts a complete manual piece with justified non-applicable services", () =>
    expect(isPreparationReady(evaluatePreparation(complete()))).toBe(true));
  it.each(["client_plan_count"] as const)(
    "blocks missing %s even with arbitrary confirmation metadata",
    (key) => {
      const f = {
        ...complete(),
        [key]: 0,
        sections: {
          plan: { confirmed: true },
          routing: { confirmed: true },
          quality: { confirmed: true },
        },
      };
      expect(isPreparationReady(evaluatePreparation(f))).toBe(false);
    },
  );
  it("never accepts material from another revision", () => {
    const f = complete();
    f.purchases[0].piece_technique_version_id = "v1";
    expect(
      evaluatePreparation(f).find((i) => i.key === "material")?.status,
    ).toBe("MISSING");
  });
  it("requires a positive quantity and a stock article for the material", () => {
    const f = complete();
    f.purchases[0].quantite = 0;
    f.purchases[0].article_id = null;
    expect(isPreparationReady(evaluatePreparation(f))).toBe(false);
  });
  it("does not hide contradictory purchases behind a non-applicable decision", () => {
    const f = complete();
    f.purchases.push({
      ...f.purchases[0],
      id: "tr",
      type_achat: "TRAITEMENT",
      fournisseur_id: null,
    });
    expect(evaluatePreparation(f).find((i) => i.key === "treatment")).toMatchObject({
      status: "MISSING", detail: expect.stringContaining("phase de sous-traitance"),
    });
  });
  it("accepts a complete special-process purchase without another confirmation", () => {
    const f = complete();
    delete f.decisions.treatment;
    f.operations = [{ id: "op", phase: 20, type_operation: "SOUS_TRAITANCE" }];
    f.purchases.push({
      ...f.purchases[0], gamme_operation_id: "op", id: "tr", type_achat: "TRAITEMENT",
      designation: "Passivation", unite_prix: "u", fournisseur_id: null,
    });
    expect(evaluatePreparation(f).find(item => item.key === "treatment")?.status).toBe("READY");
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
  });
  it("warns about a requested manufacturing drawing without blocking planning", () => {
    const f = complete();
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
    f.decisions.manufacturing_plan_required = true;
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
    expect(preparationWarnings(evaluatePreparation(f)).map(i => i.key)).toContain("manufacturing_plan");
  });
  it("keeps missing assembly components visible before their execution gate", () => {
    const f = complete();
    f.manufacturing_mode = "ASSEMBLY";
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
    expect(preparationWarnings(evaluatePreparation(f)).map(i => i.key)).toContain("structure");
    f.component_count = 2;
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
  });
  it("warns about an unassigned programming task and allows planning", () => {
    const f = complete();
    f.decisions.programming = {
      mode: "TASK",
      task_id: "task",
      estimated_hours: 2,
    };
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
    expect(preparationWarnings(evaluatePreparation(f)).map(i => i.key)).toContain("programming");
    f.programming_task_valid = true;
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
  });
  it.each([2, 3, 4])("preserves optional stock review on previously approved v%s orders", (version) => {
    const items = evaluatePreparation({ ...complete(), stock_review_current: false, sheet_current: false }, version);
    expect(isPreparationReady(items)).toBe(true);
    expect(preparationWarnings(items).map(i => i.key)).toEqual(["stock_compatibility", "self_inspection"]);
  });
  it("rejects obsolete revisions and retains an explicitly selected non-current revision (#1833)", () => {
    const f = complete();
    f.version_status = "OBSOLETE";
    expect(isPreparationReady(evaluatePreparation(f))).toBe(false);
    f.version_status = "APPLICABLE";
    f.version_current = false;
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
  });
  it("keeps the former empty-routing input blocked while quality and other secondary sections remain warnings", () => {
    const f = {...complete(), routing_count:0, invalid_operations:1, quality_plan_id:null,
      quality_characteristic_count:0, required_documents_missing:2, stock_review_current:false, sheet_current:false,
      decisions:{treatment:complete().decisions.treatment,subcontract:complete().decisions.subcontract}};
    const items = evaluatePreparation(f);
    expect(isPreparationReady(items)).toBe(false);
    expect(items.find(i => i.key === "documents")).toMatchObject({ label: "Documents", required: false, status: "MISSING" });
    expect(preparationWarnings(items).map(i=>i.key)).toEqual(["quality","programming","self_inspection"]);
    expect(items.filter(i=>i.required).map(i=>i.key)).toEqual(["plan","material","routing","stock_compatibility"]);
    expect(isPreparationReady(evaluatePreparation({...f,routing_count:1,invalid_operations:0,stock_review_current:true}))).toBe(true);
  });
  it("does not invent material, services or programming for an assembly of subcomponents with consumables", () => {
    const f = complete();
    f.manufacturing_mode = "ASSEMBLY";
    f.component_count = 2;
    f.decisions = {};
    f.operations = ["AUTRE", "ASSEMBLAGE", "CONTROLE", "EMBALLAGE"].map(type_operation => ({ type_operation }));
    f.purchases = [{ ...f.purchases[0], type_achat:"CONSOMMABLE", designation:"Colle",
      article_policy:{ stock_managed:true, consumption_mode:"GLOBAL_PACK", receipt_quality_required:false, unit:"tube", consumable:true } }];
    const items = evaluatePreparation(f);
    expect(isPreparationReady(items)).toBe(true);
    for (const key of ["material", "treatment", "subcontract", "programming"]) {
      expect(items.find(i => i.key === key)).toMatchObject({ status:"NOT_REQUIRED", required:false });
    }
    expect(items.find(i => i.key === "consumables")?.status).toBe("READY");
    expect(items.find(i => i.key === "structure")?.status).toBe("READY");
    expect(isPreparationReady(evaluatePreparation(f, 1))).toBe(false);
    expect(isPreparationReady(evaluatePreparation({ ...f, manufacturing_mode:"SIMPLE" }))).toBe(false);
    expect(isPreparationReady(evaluatePreparation({ ...f, client_plan_count:0 }))).toBe(false);
    expect(isPreparationReady(evaluatePreparation({ ...f, invalid_operations:1 }))).toBe(false);
  });
  it("preserves declared assembly requirements, external phases and cutting operations", () => {
    const f = complete();
    f.manufacturing_mode = "ASSEMBLY";
    f.component_count = 2;
    f.decisions = {};
    f.purchases = [];
    f.operations = [{ type_operation:"ASSEMBLAGE" }];
    for (const key of ["material", "treatment", "subcontract"] as const) {
      const items = evaluatePreparation({ ...f, decisions:{ [key]:{mode:"REQUIRED"} } });
      expect(items.find(i => i.key === key)).toMatchObject({ required:true, status:"MISSING" });
    }
    for (const [type_operation, key] of [["DECOUPE","material"],["SOUS_TRAITANCE","subcontract"],["FRAISAGE","programming"]]) {
      const items = evaluatePreparation({ ...f, operations:[...f.operations, { type_operation }] });
      expect(items.find(i => i.key === key)?.status).toBe("MISSING");
    }
    const purchase = { ...complete().purchases[0], type_achat:"TRAITEMENT", gamme_operation_id:"external" };
    const treatment = evaluatePreparation({ ...f, purchases:[purchase] }).find(i => i.key === "treatment");
    expect(treatment).toMatchObject({ status:"MISSING", required:true, detail:expect.stringContaining("phase de sous-traitance") });
    expect(evaluatePreparation({ ...f, decisions:{programming:{mode:"TASK"}} }).find(i=>i.key==="programming")?.status).toBe("MISSING");
  });
  it("only offers a manual material exemption when the chosen rules allow one", () => {
    const f = complete();
    f.purchases = [];
    expect(materialDecisionMode(f)).toBe("REQUIRED");
    expect(materialDecisionMode(f, 1)).toBe("CHOICE");
    expect(materialDecisionMode({...f, index_rework: true})).toBe("AUTOMATIC");
    expect(materialDecisionMode({...f, symmetric_finishing: {common_number:"OF-157",route_current:true}})).toBe("AUTOMATIC");
    f.manufacturing_mode = "ASSEMBLY";
    expect(materialDecisionMode(f)).toBe("CHOICE");
    f.purchases = complete().purchases;
    expect(materialDecisionMode(f)).toBe("REQUIRED");
  });
  it("accepts no direct material only for a justified assembly without material purchases", () => {
    const f = complete();
    f.purchases=[];
    f.decisions.material={mode:"NOT_REQUIRED",reason:"Montage de sous-pièces"};
    expect(isPreparationReady(evaluatePreparation(f))).toBe(false);
    f.manufacturing_mode="ASSEMBLY";
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
    expect(evaluatePreparation(f).find(i=>i.key==="material")?.status).toBe("NOT_REQUIRED");
    f.purchases=complete().purchases;
    f.purchases[0].quantite=0;
    expect(isPreparationReady(evaluatePreparation(f))).toBe(false);
  });
  it("recognises the blank from the supplier linked to the first phase without another material purchase", () => {
    const f = complete();
    delete f.decisions.subcontract;
    f.operations = [
      { id: "finish", phase: 30, type_operation: "TOURNAGE" },
      { id: "blank", phase: 20, type_operation: "SOUS_TRAITANCE" },
    ];
    f.purchases = [{
      ...f.purchases[0], type_achat: "SOUS_TRAITANCE", supplier_material: true,
      fournisseur_id: null, gamme_operation_id: "blank", designation: "Ébauche avec matière",
    }];

    expect(evaluatePreparation(f).find(item => item.key === "material")).toMatchObject({
      required: false, status: "NOT_REQUIRED", detail: expect.stringContaining("fournisseur"),
    });
    expect(isPreparationReady(evaluatePreparation(f))).toBe(true);
    expect(isPreparationReady(evaluatePreparation(f, 2))).toBe(false);
    expect(isPreparationReady(evaluatePreparation({ ...f, client_plan_count: 0 }))).toBe(false);

    expect(isPreparationReady(evaluatePreparation(f, 3))).toBe(false);
    expect(materialDecisionMode(f)).toBe("SUPPLIER");
    expect(materialDecisionMode(f, 2)).toBe("REQUIRED");
    expect(materialDecisionMode({...f, decisions:{material:{mode:"REQUIRED"}}})).toBe("SUPPLIER");
    const [blank] = f.purchases;
    for (const candidate of [
      { ...blank, supplier_material: false },
      { ...blank, gamme_operation_id: null },
      { ...blank, quantite: 0 },
      { ...blank, piece_technique_version_id: "other-version" },
    ]) {
      expect(evaluatePreparation({ ...f, purchases: [candidate] }).find(item => item.key === "material"))
        .toMatchObject({ required: true, status: "MISSING" });
    }

    const earlierCut = { id: "cut", phase: 10, type_operation: "DECOUPE" };
    expect(isPreparationReady(evaluatePreparation({ ...f, operations: [...f.operations, earlierCut] }))).toBe(false);
    expect(isPreparationReady(evaluatePreparation({
      ...f, decisions: { ...f.decisions, material: { mode: "REQUIRED" } },
    }))).toBe(false);
  });
  it("hashes field order identically, while preserving phase order and changes", () => {
    expect(sourceHash({ b: 2, a: { x: 1, y: 2 } })).toBe(
      sourceHash({ a: { y: 2, x: 1 }, b: 2 }),
    );
    expect(sourceHash([1, 2])).not.toBe(sourceHash([2, 1]));
  });
});
describe("finition issue d’un usinage commun", () => {
  const material = (facts: PreparationFacts) => evaluatePreparation(facts).find(item => item.key === "material");
  const bare = {...complete(), purchases: [], operations: [{id:"finish", phase:20, type_operation:"CONTROLE"}]};
  const linked = {...bare, symmetric_finishing:{common_number:"OF-COMMUN",route_current:true}};

  it("dispense uniquement l’OF de finition rattaché d’acheter le brut", () => {
    expect(material(bare)).toMatchObject({status:"MISSING",required:true});
    expect(material(linked)).toMatchObject({status:"NOT_REQUIRED",required:false,scope:"OF",detail:expect.stringContaining("OF-COMMUN")});
  });

  it("bloque le dossier si la gamme commune change ou si le brut est ajouté en double", () => {
    expect(material({...linked, symmetric_finishing:{...linked.symmetric_finishing,route_current:false}})?.status).toBe("BLOCKED");
    expect(material({...linked, purchases:complete().purchases})?.status).toBe("BLOCKED");
    expect(material({...linked, operations:[{id:"cut",phase:10,type_operation:"DECOUPE"}]})?.status).toBe("BLOCKED");
  });
});

describe("48 elapsed hours, using the production clock", () => {
  const base = {
    waitStartedAt: "2026-10-24T12:00:00+02:00",
    status: "BROUILLON",
    totalOperations: 2,
    plannedOperations: 0,
    covered: false,
  };
  it.each([
    ["2026-10-26T09:59:00Z", false],
    ["2026-10-26T10:00:00Z", true],
    ["2026-10-26T10:01:00Z", true],
  ] as const)(
    "handles exact threshold and daylight saving: %s",
    (now, overdue) =>
      expect(planningUrgency({ ...base, now: new Date(now) }).overdue).toBe(
        overdue,
      ),
  );
  it("remains urgent when PLANIFIE is only partially scheduled", () =>
    expect(
      planningUrgency({
        ...base,
        now: new Date("2026-10-27Z"),
        status: "PLANIFIE",
        plannedOperations: 1,
      }),
    ).toMatchObject({ overdue: true, planning_state: "PARTIAL" }));
  it.each(["TERMINE", "ANNULE", "EN_COURS", "EN_PAUSE"])(
    "does not prioritise closed or already running OFs: %s",
    (status) =>
      expect(
        planningUrgency({ ...base, status, now: new Date("2026-10-27Z") })
          .overdue,
      ).toBe(false),
  );
  it("removes only covered sources and fully planned OFs from the urgent queue", () => {
    expect(
      planningUrgency({ ...base, covered: true, now: new Date("2026-10-27Z") })
        .overdue,
    ).toBe(false);
    expect(
      planningUrgency({
        ...base,
        plannedOperations: 2,
        now: new Date("2026-10-27Z"),
      }).overdue,
    ).toBe(false);
  });
});
