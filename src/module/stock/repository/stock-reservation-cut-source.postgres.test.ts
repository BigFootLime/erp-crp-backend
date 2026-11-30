import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import pool from "../../../config/database";
import { seedWorkbenchStock } from "../../../__tests__/fixtures/production-workbench.fixture";
import { readMaterialBarInventoryTx, writeMaterialBarInventoryTx } from "./material-bar-inventory.repository";
import { repoCreateStockReservation } from "./stock-reservation.repository";
import type { AuditContext } from "./stock.repository";
import type { CreateStockReservationBodyDTO } from "../validators/stock-reservation.validators";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";

const config = new URL(process.env.DATABASE_URL || "postgres://127.0.0.1/off");
const isolated = process.env.CERP_CUT_RESERVATION_POSTGRES_TEST === "1" &&
  process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  config.hostname === "127.0.0.1" &&
  config.port === (process.env.CERP_E2E_DB_PORT ?? "55432") && config.pathname === "/cerp_test";

describe.skipIf(!isolated)("Réservations de coupe avant gel sur PostgreSQL jetable", () => {
  afterAll(() => pool.end());

  it("cumule une barre sur une même source et distingue deux besoins du même lot", async () => {
    const { rows: [identity] } = await pool.query<{ database: string; port: number }>(
      "SELECT current_database() AS database,inet_server_port() AS port",
    );
    expect(identity).toEqual({ database: "cerp_test", port: Number(config.port) });
    const suffix = randomUUID().slice(0, 8);
    const code = `CUT-TEST-${suffix}`;
    const piece = randomUUID(), version = randomUUID(), firstSource = randomUUID(), secondSource = randomUUID();
    const [actor, material, client] = await Promise.all([
      pool.query<{ id: number }>("SELECT id::int FROM public.users WHERE status='Active' ORDER BY id LIMIT 1"),
      pool.query<{ id: string }>(`SELECT a.id::text FROM public.articles a JOIN public.articles_matiere m ON m.article_id=a.id
        WHERE a.unite='mm' AND a.stock_managed AND a.is_active ORDER BY a.id LIMIT 1`),
      pool.query<{ id: string }>("SELECT client_id::text AS id FROM public.ordres_fabrication WHERE client_id IS NOT NULL ORDER BY id LIMIT 1"),
    ]);
    const audit: AuditContext = {
      user_id: actor.rows[0].id, ip: null, user_agent: null, device_type: null, os: null, browser: null,
      path: null, page_key: null, client_session_id: null,
    };
    const article = material.rows[0].id;
    const clientId = client.rows[0].id;
    await pool.query(`INSERT INTO public.pieces_techniques(id,client_id,name_piece,code_piece,designation,statut,en_fabrication,root_piece_technique_id,version_number,piece_critique)
      VALUES($1::uuid,$2,$3,$3,'Pièce de recette coupe','ACTIVE',true,$1::uuid,1,false)`, [piece, clientId, code]);
    await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,
        date_revision,version_interne,code_metier,code_metier_normalise)
      VALUES($1::uuid,$2::uuid,'A',$3,'BROUILLON',true,now(),1,$3,$3)`, [version, piece, code]);
    await pool.query(`INSERT INTO public.pieces_techniques_achats(id,piece_technique_id,piece_technique_version_id,phase,nom,designation,type_achat,article_id,quantite,unite_prix)
      SELECT source,$2::uuid,$3::uuid,10,'Brut recette','Brut recette','MATIERE',$4::uuid,1,'mm'
      FROM unnest($1::uuid[]) source`, [[firstSource, secondSource], piece, version, article]);
    const { rows: [of] } = await pool.query<{ id: number }>(`
      INSERT INTO public.ordres_fabrication(numero,client_id,piece_technique_id,technical_preparation,created_by,updated_by)
      VALUES($1,$2,$3::uuid,jsonb_build_object('selected_version_id',$4::uuid),$5,$5) RETURNING id::int`,
    [code, clientId, piece, version, audit.user_id]);

    vi.stubEnv("CERP_DEMAND_POSTGRES_TEST", "1");
    const stock = await seedWorkbenchStock({ code, piece, version, article, audit }, 2000, "LIBERE",
      { stockUnit: "mm", warehouseCode: "NEW-MP", technicalVersionId: null }).finally(() => vi.unstubAllEnvs());
    const barcode = randomUUID();
    await withRealtimeOutboxTransaction(await pool.connect(), async tx => {
      const current = await readMaterialBarInventoryTx(tx, stock.batch);
      const countKey = randomUUID();
      await writeMaterialBarInventoryTx(tx, current, {
        expectedVersion: current.version,
        idempotencyKey: countKey,
        reason: "Mesure synthétique avant coupe",
        bars: [{ id: barcode, lengthMm: 2000, allocations: [] }],
      }, audit.user_id, countKey);
    });
    const { rows: [emplacement] } = await pool.query<{ id: number; magasin_id: string }>(
      "SELECT id::int,magasin_id::text FROM public.emplacements WHERE location_id=$1::uuid", [stock.location],
    );
    const firstIdentity = { sourceRef: firstSource, technicalVersion: version };
    const secondIdentity = { sourceRef: secondSource, technicalVersion: version };
    async function input(length: number): Promise<CreateStockReservationBodyDTO> {
      const current = await readMaterialBarInventoryTx(pool, stock.batch);
      return {
        article_id: article, emplacement_id: emplacement.id, magasin_id: emplacement.magasin_id, lot_id: stock.lot,
        source: { source_type: "OF", of_id: of.id }, qty: length, reason: "Plan de coupe synthétique",
        barAllocations: [{ barId: barcode, quantityMm: length, expectedVersion: current.bars[0].version }],
      };
    }
    const first = await repoCreateStockReservation(await input(100), audit, randomUUID(), undefined, undefined, firstIdentity);
    const extension = await input(120);
    const replayKey = randomUUID();
    const extended = await repoCreateStockReservation(extension, audit, replayKey, undefined, undefined, firstIdentity);
    const replay = await repoCreateStockReservation(extension, audit, replayKey, undefined, undefined, firstIdentity);
    expect(extended.reservation.id).toBe(first.reservation.id);
    expect(replay.reservation.id).toBe(first.reservation.id);
    await expect(repoCreateStockReservation(extension, audit, replayKey, undefined, undefined, secondIdentity))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    await expect(repoCreateStockReservation(await input(50), audit, randomUUID(), undefined, undefined,
      { sourceRef: randomUUID(), technicalVersion: version })).rejects.toMatchObject({ code: "OF_CUT_SOURCE_CHANGED" });
    const distinct = await repoCreateStockReservation(await input(150), audit, randomUUID(), undefined, undefined, secondIdentity);
    expect(distinct.reservation.id).not.toBe(first.reservation.id);

    const inventory = await readMaterialBarInventoryTx(pool, stock.batch);
    expect(inventory.status).toBe("CONFIRMED");
    expect(inventory.batch.reservedMm).toBe(370);
    expect(inventory.holds).toEqual(expect.arrayContaining([
      { barId: barcode, reservationId: first.reservation.id, remainingMm: 220 },
      { barId: barcode, reservationId: distinct.reservation.id, remainingMm: 150 },
    ]));
    expect((await pool.query(`SELECT cut_source_ref::text AS source,cut_version_id::text AS version,qty_reserved::float8 AS quantity
      FROM public.stock_reservations WHERE of_id=$1 ORDER BY qty_reserved DESC`, [of.id])).rows)
      .toEqual([{ source: firstSource, version, quantity: 220 }, { source: secondSource, version, quantity: 150 }]);
  }, 30_000);
});
