import { describe, expect, it, vi } from "vitest";

import {
  assertOperationalLotQualityEligibility,
  lockFinishedPackagingQuality,
  assertReceiptLotQualityEligibility,
  readOperationalLotQualityEligibility,
  recordDirectLotQualityConsumption,
} from "./quality-operational-gate.repository";

const LOT_ID = "00000000-0000-4000-8000-000000000616";

function queryClient(input: {
  status?: "LIBERE" | "EN_ATTENTE" | "QUARANTAINE" | "BLOQUE";
  released?: number;
  historicalMaterial?: boolean;
  historicalComponent?: boolean;
  customerReturn?: { quantity: number; released: number; spent: number };
  historicalOpening?: { physical: number; reserved: number };
  withoutControl?: boolean;
  consumed?: number;
  pending?: boolean;
  openNc?: number;
  committed?: number;
  activeUnconsumed?: number;
  articleUnit?: string | null;
  controlUnit?: string | null;
  expiryAt?: string | null;
  receiptLineId?:string;
  concession?: { status: string; valid_to: string | null } | null;
}) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM public.reception_stock_portions') || sql.includes('FROM public.stock_lot_genealogy_edges edge')) return { rows: [] };
    if (sql.includes("FROM public.lots")) return { rows: [{ lot_code: "LOT-616", lot_status: input.status ?? "LIBERE", article_unit: input.articleUnit ?? "PCS", expiry_at: input.expiryAt ?? null, historical_material: input.historicalMaterial ?? false, historical_component: input.historicalComponent ?? false, customer_return_quantity: input.customerReturn?.quantity ?? null }] };
    if (sql.includes("FROM public.delivery_customer_returns r")) return { rows: input.customerReturn ? [input.customerReturn] : [] };
    if (sql.includes("FROM public.quality_control qc")) {
      return {
        rows: input.withoutControl ? [] : [{ id: "00000000-0000-4000-8000-000000000001", qty_released: String(input.released ?? 10), qty_held: "0", qty_consumed: String(input.consumed ?? 0), unite: input.controlUnit ?? "PCS", pending: input.pending ?? false,trigger_type:input.receiptLineId?"RECEPTION":"RECHECK",reception_ligne_id:input.receiptLineId??null }],
      };
    }
    if (sql.includes("FROM public.stock_movements opening")) {
      return { rows: input.historicalOpening ? [{ movement_id: LOT_ID, ...input.historicalOpening }] : [] };
    }
    if (sql.includes("FROM public.consumable_receipt_admissions")) return { rows: [] };
    if (sql.includes('AS active_unconsumed')) return { rows: [{ active_unconsumed: String(input.activeUnconsumed ?? 0) }] };
    if (sql.includes("FROM public.stock_reservations")) return input.committed ? { rows: [{ qty: String(input.committed) }] } : { rows: [] };
    if (sql.includes("FROM public.non_conformity nc")) return { rows: [{ total: input.openNc ?? 0 }] };
    if (sql.includes("FROM public.quality_release_decision")) {
      return { rows: input.concession ? [{ decision_id: "00000000-0000-4000-8000-000000000002", derogation_id: "00000000-0000-4000-8000-000000000003" }] : [] };
    }
    if (sql.includes("FROM public.quality_derogation")) return { rows: input.concession ? [input.concession] : [] };
    throw new Error(`Unexpected query: ${sql}`);
  });
  return { query };
}

describe("conditionnement des quantités déjà réservées", () => {
  const lock = (input: Parameters<typeof queryClient>[0]) =>
    lockFinishedPackagingQuality(queryClient(input) as never, LOT_ID);

  it("emballe la pièce réservée à la livraison sans libérer une seconde pièce", async () => {
    const input = { released: 1, committed: 1, activeUnconsumed: 1 };
    const check = await lock(input);
    expect(() => check(1)).not.toThrow();
    expect(() => check(2)).toThrow();
    await expect(assertOperationalLotQualityEligibility({
      client: queryClient(input) as never, lotId: LOT_ID, qty: 1, purpose: "RESERVE",
    })).rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE" });
  });

  it("ne crédite ni une réservation déjà consommée ni une sortie directe", async () => {
    const check = await lock({ released: 10, consumed: 2, committed: 6, activeUnconsumed: 3 });
    expect(() => check(5)).not.toThrow();
    expect(() => check(6)).toThrow();
    const spent = await lock({ released: 1, committed: 1 });
    expect(() => spent(1)).toThrow();
  });

  it.each([{ status: "QUARANTAINE" as const }, { status: "BLOQUE" as const }, { pending: true },
    { openNc: 1 }, { expiryAt: "2001-01-01" }, { withoutControl: true }])(
    "conserve les blocages de qualité %o", async (input) => {
      await expect(lock({ ...input, committed: 1, activeUnconsumed: 1 })).rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE" });
    });
});

describe("operational Quality 360 gate", () => {
  it("plafonne le retour de 4 à ses 2 libérées, même après un second contrôle ou une sortie partielle", async () => {
    const snapshot = { quantity: 4, released: 2, spent: 1 };
    for (const committed of [0,1]) {
      const client = queryClient({ customerReturn: snapshot, released: 4, committed });
      const reserve = (qty: number) => assertOperationalLotQualityEligibility({ client: client as never, lotId: LOT_ID, qty, unit: "PCS", purpose: "RESERVE" });
      await expect(reserve(2-committed)).rejects.toMatchObject({ status:409 });
      await expect(reserve(1-committed)).resolves.toMatchObject({ target: { qty_released: 2, qty_consumed: 1 } });
    }
  });
  it("refuse de rendre commercialisable une pièce de retour sans décision RECHECK", async () => {
    const client = queryClient({ customerReturn:{quantity:4,released:0,spent:0}, released:4 });
    await expect(assertOperationalLotQualityEligibility({client: client as never, lotId: LOT_ID, qty:1, unit:"PCS", purpose:"RESERVE"})).rejects.toMatchObject({status:409});
  });
  it("refuses use of an expired released lot even after its reservation was made", async () => {
    const client = queryClient({ expiryAt: "2000-01-01", committed: 5 });
    await expect(assertOperationalLotQualityEligibility({ client: client as never, lotId: LOT_ID, qty: 0, purpose: "RESERVE" }))
      .rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE", details: { blocks: expect.arrayContaining([expect.objectContaining({ code: "LOT_EXPIRED" })]) } });
    const preview = await readOperationalLotQualityEligibility({ client: client as never, lotId: LOT_ID, qty: 1, purpose: "RESERVE" });
    expect(preview.available).toBe(0);
  });
  it("vérifie la réservation du composant historique sans créer de nouvelle libération",async()=>{
    const options={historicalComponent:true,withoutControl:true,committed:8,historicalOpening:{physical:10,reserved:8}};
    const check = {client:queryClient(options) as never, lotId: LOT_ID, purpose:"RESERVE" as const,qty:0};
    const decision=await assertOperationalLotQualityEligibility(check);
    expect(decision.evidence.historical_opening_movement_id).toBe(LOT_ID);
    for(const override of [{historicalComponent:false},{openNc:1},{historicalOpening:undefined},
      {historicalOpening:{physical:7,reserved:8}},{withoutControl:false,released:0}]){
      await expect(assertOperationalLotQualityEligibility({...check,client:queryClient({...options,...override}) as never}))
        .rejects.toMatchObject({code:"QUALITY_NOT_ELIGIBLE"});
    }
    await expect(assertOperationalLotQualityEligibility({...check,qty:1})).rejects.toMatchObject({code:"QUALITY_NOT_ELIGIBLE"});
  });

  it("uses the posted OLD opening and the current physical balance without double-counting prior consumption", async () => {
    const client = queryClient({
      historicalMaterial: true,
      withoutControl: true,
      historicalOpening: { physical: 100, reserved: 25 },
      committed: 65,
    });
    const check = { client: client as never, lotId: LOT_ID, purpose: "RESERVE" as const };
    const preview = await readOperationalLotQualityEligibility({ ...check, qty: 100 });
    expect(preview.available).toBe(75);
    expect(preview.evidence.historical_opening_movement_id).toBe(LOT_ID);
    const decision = await assertOperationalLotQualityEligibility({ ...check, qty: 75 });
    expect(decision.already_committed_qty).toBe(25);
    await expect(recordDirectLotQualityConsumption({ client: check.client, decision, qty: 75 })).resolves.toBeUndefined();
    await expect(assertOperationalLotQualityEligibility({ ...check, qty: 76 })).rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE" });
  });

  it.each([
    { status: "EN_ATTENTE" as const },
    { openNc: 1 },
    { expiryAt: "2000-01-01" },
    { historicalMaterial: false },
    { historicalOpening: undefined },
    { withoutControl: false, released: 0 },
  ])("conserves the quality gate for %o", async override => {
    const client = queryClient({
      historicalMaterial: true,
      withoutControl: true,
      historicalOpening: { physical: 100, reserved: 0 },
      ...override,
    });
    const check = { client: client as never, lotId: LOT_ID, qty: 1, purpose: "RESERVE" as const };
    await expect(assertOperationalLotQualityEligibility(check)).rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE" });
  });
  it("uses the receipt release once, without counting reservations of earlier entries a second time",async()=>{
    const client=queryClient({receiptLineId:"line",released:60,committed:40,consumed:5});
    await expect(assertReceiptLotQualityEligibility({client:client as never,lotId:LOT_ID,receiptLineId:"line",qty:60,unit:"PCS"})).resolves.toMatchObject({already_committed_qty:0});
    await expect(assertReceiptLotQualityEligibility({client:client as never,lotId:LOT_ID,receiptLineId:"line",qty:61,unit:"PCS"})).rejects.toMatchObject({code:"QUALITY_NOT_ELIGIBLE"});
  });
  it("cannot use a stock recheck or another incoming line to authorize new stock",async()=>{
    for(const receiptLineId of [undefined,"other"]){
      await expect(assertReceiptLotQualityEligibility({client:queryClient({receiptLineId}) as never,lotId:LOT_ID,receiptLineId:"line",qty:1,unit:"PCS"})).rejects.toMatchObject({code:"QUALITY_RECEIPT_CONTROL_REQUIRED"});
    }
  });
  it("previews the remaining released quantity without taking write locks or granting a write", async () => {
    const client = queryClient({ released: 80, consumed: 5, committed: 15 });
    const preview = await readOperationalLotQualityEligibility({client: client as never, lotId: LOT_ID, qty: 100, purpose: "RESERVE"});
    expect(preview.available).toBe(60);
    expect(preview.eligibility.blocks).toContainEqual(expect.objectContaining({code: "QTY_NOT_RELEASED"}));
    expect(client.query.mock.calls.every(([sql]) => !/FOR UPDATE|FOR SHARE/.test(sql))).toBe(true);
    await expect(assertOperationalLotQualityEligibility({client: client as never, lotId: LOT_ID, qty: 61, purpose: "RESERVE"})).rejects.toMatchObject({code: "QUALITY_NOT_ELIGIBLE"});
    await expect(assertOperationalLotQualityEligibility({client: client as never, lotId: LOT_ID, qty: 60, purpose: "RESERVE"})).resolves.toBeDefined();
  });
  it("allows a released, controlled lot and retains immutable evidence ids", async () => {
    const client = queryClient({ released: 10 });
    const decision = await assertOperationalLotQualityEligibility({
      client: client as never,
      lotId: LOT_ID,
      qty: 5,
      purpose: "RESERVE",
    });
    expect(decision.target.qty_released).toBe(10);
    expect(decision.evidence.control_ids).toHaveLength(1);
    expect(decision.evidence.release_decision_ids).toEqual([]);
    const sql = client.query.mock.calls.map(([statement]) => String(statement));
    expect(sql.find((statement) => statement.includes("FROM public.lots"))).toContain("FOR UPDATE");
    const controlSql = sql.find((statement) => statement.includes("FROM public.quality_control qc"));
    expect(controlSql).toContain("LIMIT 1");
    expect(controlSql).toContain("qc.delivery_allocation_id IS NOT NULL");
    expect(controlSql).toContain("qc.qty_released = qc.qty_population");
    expect(controlSql).toContain("whole.delivery_allocation_id IS NULL");
    expect(controlSql).toContain("AND qc.status::text <> 'CANCELLED'");
    expect(controlSql).toContain("FOR UPDATE");
  });

  it("keeps an approved, in-scope concession auditable without weakening the release ledger", async () => {
    const decision = await assertOperationalLotQualityEligibility({
      client: queryClient({ concession: { status: "APPROVED", valid_to: "2999-01-01T00:00:00.000Z" } }) as never,
      lotId: LOT_ID, qty: 5, purpose: "RESERVE",
    });
    expect(decision.evidence.derogation_ids).toEqual(["00000000-0000-4000-8000-000000000003"]);
  });

  it.each([
    [{ status: "QUARANTAINE" as const }, "LOT_QUARANTINE"],
    [{ status: "BLOQUE" as const }, "LOT_NOT_RELEASED"],
    [{ pending: true }, "MANDATORY_CONTROL_PENDING"],
    [{ openNc: 1 }, "OPEN_NON_CONFORMITY"],
    [{ released: 2 }, "QTY_NOT_RELEASED"],
  ])("fails closed for %o", async (input, expectedCode) => {
    await expect(assertOperationalLotQualityEligibility({
      client: queryClient(input) as never, lotId: LOT_ID, qty: 5, purpose: "RESERVE",
    })).rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE", details: { blocks: expect.arrayContaining([expect.objectContaining({ code: expectedCode })]) } });
  });

  it("fails an expired concession even when the quantity is released", async () => {
    await expect(assertOperationalLotQualityEligibility({
      client: queryClient({ concession: { status: "APPROVED", valid_to: "2000-01-01T00:00:00.000Z" } }) as never,
      lotId: LOT_ID, qty: 5, purpose: "RESERVE",
    })).rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE", details: { blocks: expect.arrayContaining([expect.objectContaining({ code: "DEROGATION_EXPIRED" })]) } });
  });

  it("treats active and already-consumed reservations as finite release commitments", async () => {
    await expect(assertOperationalLotQualityEligibility({
      client: queryClient({ released: 10, committed: 7 }) as never,
      lotId: LOT_ID, qty: 5, purpose: "RESERVE",
    })).rejects.toMatchObject({
      code: "QUALITY_NOT_ELIGIBLE",
      details: { blocks: expect.arrayContaining([expect.objectContaining({ code: "QTY_NOT_RELEASED" })]) },
    });
  });

  it("rejects a stock write whose unit is incompatible with the lot article", async () => {
    await expect(assertOperationalLotQualityEligibility({
      client: queryClient({ articleUnit: "KG" }) as never,
      lotId: LOT_ID, qty: 1, unit: "PCS", purpose: "RESERVE",
    })).rejects.toMatchObject({ code: "QUALITY_UNIT_MISMATCH" });
  });

  it("persists a direct OUT against the locked current control so later unreserved OUTs cannot reuse capacity", async () => {
    const query = vi.fn(async () => ({ rows: [{ id: "00000000-0000-4000-8000-000000000001" }] }));
    const decision = {
      purpose: "RESERVE" as const,
      target: { object_type: "LOT" as const, object_id: LOT_ID, label: "LOT-616", qty_requested: 4, lot_status: "LIBERE" as const, qty_released: 10, qty_held: 0, qty_consumed: 0, open_nc_without_disposition: 0, pending_mandatory_controls: 0, derogation: null },
      already_committed_qty: 0,
      evaluated_at: "2026-08-23T00:00:00.000Z",
      evidence: { control_ids: ["00000000-0000-4000-8000-000000000001"], release_decision_ids: [], derogation_ids: [] },
    };
    await recordDirectLotQualityConsumption({ client: { query } as never, decision, qty: 4 });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SET qty_consumed = qty_consumed + $2"), ["00000000-0000-4000-8000-000000000001", 4]);
  });

  it("fails closed rather than recording direct consumption without an evaluated control", async () => {
    await expect(recordDirectLotQualityConsumption({
      client: { query: vi.fn() } as never,
      decision: {
        purpose: "RESERVE", target: { object_type: "LOT", object_id: LOT_ID, label: "LOT-616", qty_requested: 1, lot_status: "LIBERE", qty_released: 1, qty_held: 0, qty_consumed: 0, open_nc_without_disposition: 0, pending_mandatory_controls: 0, derogation: null },
        already_committed_qty: 0, evaluated_at: "2026-08-23T00:00:00.000Z",
        evidence: { control_ids: [], release_decision_ids: [], derogation_ids: [] },
      },
      qty: 1,
    })).rejects.toMatchObject({ code: "QUALITY_CONTROL_MISSING" });
  });
});
